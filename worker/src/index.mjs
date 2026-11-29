// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * worker/src/index.mjs — GitHub App installation token 签发服务，Cloudflare Workers 形态。
 *
 * 契约由客户端（lib/app-auth.js）与 test/issuer.test.mjs 固定：
 *   · POST /token 带用户 GitHub 令牌，换 1 小时有效的 installation token；
 *   · GET /identity 取 bot 身份（公开信息）；GET /health 给探针；其余路径 302 到仓库页；
 *   · 安全边界：私钥不出服务，每次签发都用用户令牌验明身份并校对目标仓库的 push 权限。
 *
 * 宿主相关的取舍：
 *   · 私钥来自 Worker 变量（GITHUB_APP_KEY），不是文件；
 *   · 只有 fetch 入口，没有监听地址、端口与信号处理；
 *   · 令牌缓存与登录缓存是 isolate 内的，冷启动或多节点各自重建——只影响向 GitHub 签发的次数，
 *     不影响正确性（未命中就重签）；
 *   · 限流优先用 RATE_LIMITER 绑定（按 Cloudflare 节点分别计数），未绑定时回落到 isolate 内固定窗口。
 *
 * 环境变量：GITHUB_APP_KEY（私钥 PEM，必须）、GITHUB_APP_ID、ALLOWED_LOGINS、ALLOWED_OWNERS、
 * REQUIRE_PUSH、REDIRECT_URL、BOT_LOGIN、BOT_NAME、BOT_EMAIL。
 */
import { createHash, createPrivateKey, sign } from "node:crypto";

const DEFAULT_APP_ID = "5271075";
const DEFAULT_REDIRECT_URL = "https://github.com/Nyasers/GitHana";
const DEFAULT_BOT_LOGIN = "githana-app[bot]";
const DEFAULT_BOT_EMAIL = "340878445+githana-app[bot]@users.noreply.github.com";

/** 请求体上限：这条路径只收 { owner, repo }。 */
const BODY_LIMIT = 4096;
/** 未绑定 RATE_LIMITER 时的回落：全局固定窗口。 */
const RATE_LIMIT = 120;
const RATE_WINDOW_MS = 60_000;
const LOGIN_CACHE_MS = 5 * 60_000;
const GITHUB_TIMEOUT_MS = 15_000;

/** 签发时申请的权限：只列服务真正用到的，避免 GitHub 把 App 被授予的全部权限塞进这张 token。 */
const TOKEN_PERMISSIONS = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  workflows: "write",
  actions: "write",
};

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function b64url(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function settings(env) {
  const login = env.BOT_LOGIN || DEFAULT_BOT_LOGIN;
  return {
    appId: env.GITHUB_APP_ID || DEFAULT_APP_ID,
    redirectUrl: env.REDIRECT_URL || DEFAULT_REDIRECT_URL,
    allowedLogins: splitList(env.ALLOWED_LOGINS),
    allowedOwners: splitList(env.ALLOWED_OWNERS),
    requirePush: env.REQUIRE_PUSH !== "false",
    bot: {
      login,
      name: env.BOT_NAME || login,
      email: env.BOT_EMAIL || DEFAULT_BOT_EMAIL,
    },
  };
}

/**
 * 每个 issuer 实例一份状态：令牌缓存、登录缓存、回落限流计数、解析后的私钥。
 * 实例在 isolate 内长期存在，等价于容器版的进程级变量。
 */
export function createIssuer() {
  /** 仓库小写名 → 令牌记录（含 expiresAt 秒）。 */
  const tokenCache = new Map();
  /** sha256(用户令牌) → { login, expiresAt }。 */
  const loginCache = new Map();
  let windowStart = 0;
  let windowCount = 0;
  let keyPem = null;
  let privateKey = null;

  function key(env) {
    const pem = String(env.GITHUB_APP_KEY || "");
    if (!pem) throw new RequestError(500, "GITHUB_APP_KEY is not configured");
    if (privateKey && keyPem === pem) return privateKey;
    const parsed = createPrivateKey(pem);
    if (parsed.asymmetricKeyType !== "rsa") throw new RequestError(500, "the App private key must be an RSA key");
    keyPem = pem;
    privateKey = parsed;
    return parsed;
  }

  function createJwt(env, cfg) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: cfg.appId }));
    const data = header + "." + payload;
    return data + "." + b64url(sign("RSA-SHA256", Buffer.from(data), key(env)));
  }

  async function github(path, { method = "GET", token, json: payload } = {}) {
    const res = await fetch("https://api.github.com" + path, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + token,
        "User-Agent": "githana-token-issuer",
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { ok: res.ok, status: res.status, body };
  }

  /** 用 GitHub 验明用户令牌，结果缓存 5 分钟：同一个令牌换 token 不必每次打 /user。 */
  async function verifyUserToken(userToken) {
    const now = Date.now();
    for (const [k, v] of loginCache) if (v.expiresAt <= now) loginCache.delete(k);
    const digest = createHash("sha256").update(userToken).digest("hex");
    const hit = loginCache.get(digest);
    if (hit && hit.expiresAt > now) return hit.login;
    const res = await github("/user", { token: userToken });
    if (!res.ok || !res.body || !res.body.login) return null;
    const login = String(res.body.login).toLowerCase();
    loginCache.set(digest, { login, expiresAt: Date.now() + LOGIN_CACHE_MS });
    return login;
  }

  async function issueToken(env, cfg, owner, repo) {
    const cacheKey = (owner + "/" + repo).toLowerCase();
    const now = Math.floor(Date.now() / 1000);
    const hit = tokenCache.get(cacheKey);
    if (hit && hit.expiresAt - 300 > now) return hit;

    const jwt = createJwt(env, cfg);
    const inst = await github("/repos/" + owner + "/" + repo + "/installation", { token: jwt });
    if (!inst.ok) {
      const detail = String((inst.body && inst.body.message) || inst.body || "");
      throw new RequestError(
        inst.status === 404 ? 404 : 502,
        inst.status === 404 ? "the App is not installed on " + owner + "/" + repo : "installation lookup failed (HTTP " + inst.status + "): " + detail,
      );
    }
    const installationId = inst.body && inst.body.id;
    if (!installationId) throw new RequestError(502, "GitHub returned no installation id");

    // 把 token 范围收窄到目标仓库：即使 App 装在账号的 all repositories 上，这张 token 也只能动这一个仓库。
    const tok = await github("/app/installations/" + installationId + "/access_tokens", {
      method: "POST",
      token: jwt,
      json: { repositories: [repo], permissions: TOKEN_PERMISSIONS },
    });
    if (!tok.ok || !tok.body || !tok.body.token) {
      throw new RequestError(502, "creating an installation token failed (HTTP " + tok.status + "): " + String((tok.body && tok.body.message) || ""));
    }

    const expiresAt = tok.body.expires_at ? Math.floor(Date.parse(tok.body.expires_at) / 1000) || now + 3300 : now + 3300;
    const record = {
      token: String(tok.body.token),
      expires_at: tok.body.expires_at || null,
      installation_id: installationId,
      permissions: tok.body.permissions || null,
      repository_selection: tok.body.repository_selection || null,
      expiresAt,
    };
    tokenCache.set(cacheKey, record);
    return record;
  }

  /**
   * 限流：绑定存在就交给平台的按节点计数，不存在就退回 isolate 内固定窗口。
   * 两者都是近似限流，真正的边界是下面的 push 校验与 App 安装范围。
   */
  async function rateLimited(env) {
    const limiter = env.RATE_LIMITER;
    if (limiter && typeof limiter.limit === "function") {
      const { success } = await limiter.limit({ key: "token" });
      return !success;
    }
    const now = Date.now();
    if (now - windowStart > RATE_WINDOW_MS) {
      windowStart = now;
      windowCount = 0;
    }
    windowCount += 1;
    return windowCount > RATE_LIMIT;
  }

  /** 读请求体并卡在 BODY_LIMIT 内：Workers 自身允许最大 100MB，不能先整段读进 128MB 的 isolate。 */
  async function readBody(request) {
    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > BODY_LIMIT) throw new RequestError(413, "body too large");
    if (!request.body) return "";
    const reader = request.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        try {
          await reader.cancel();
        } catch {
          /* 已断开 */
        }
        throw new RequestError(413, "body too large");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  }

  async function handleToken(request, env, cfg) {
    const auth = String(request.headers.get("authorization") || "");
    if (!auth.startsWith("Bearer ")) return json(401, { error: "unauthorized" });
    const userToken = auth.slice(7).trim();

    let login = null;
    try {
      login = await verifyUserToken(userToken);
    } catch {
      login = null;
    }
    if (!login) return json(401, { error: "unauthorized" });
    if (cfg.allowedLogins.length && !cfg.allowedLogins.includes(login)) return json(403, { error: "login not allowed" });
    if (await rateLimited(env)) return json(429, { error: "rate limited" });

    let body;
    try {
      body = JSON.parse((await readBody(request)) || "{}");
    } catch (e) {
      if (e instanceof RequestError) return json(e.status, { error: e.message });
      return json(400, { error: "invalid json" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(400, { error: "owner and repo are required" });

    const owner = String(body.owner || "").trim();
    const repo = String(body.repo || "").trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
      return json(400, { error: "owner and repo are required" });
    }
    if (cfg.allowedOwners.length && !cfg.allowedOwners.includes(owner.toLowerCase())) return json(403, { error: "owner not allowed" });

    // 用同一张用户令牌核他对目标仓库有 push 权限：installation token 的范围比单个仓库大，这一步是必要的收口。
    if (cfg.requirePush) {
      const perm = await github("/repos/" + owner + "/" + repo, { token: userToken });
      if (!perm.ok) return json(perm.status === 404 ? 404 : 403, { error: "cannot access repository" });
      if (!(perm.body && perm.body.permissions && perm.body.permissions.push === true)) {
        return json(403, { error: "no push permission on this repository" });
      }
    }

    try {
      const record = await issueToken(env, cfg, owner, repo);
      return json(200, {
        token: record.token,
        expires_at: record.expires_at,
        installation_id: record.installation_id,
        permissions: record.permissions,
        repository_selection: record.repository_selection,
        bot: cfg.bot,
      });
    } catch (e) {
      if (e instanceof RequestError) return json(e.status, { error: e.message });
      return json(502, { error: String((e && e.message) || e) });
    }
  }

  async function handle(request, env) {
    const cfg = settings(env);
    const { pathname } = new URL(request.url);

    if (request.method === "GET" && (pathname === "/health" || pathname === "/healthz")) return json(200, { ok: true });
    // bot 身份是公开信息（不等于凭据），客户端本地提交写 CoA 时需要。
    if (request.method === "GET" && pathname === "/identity") {
      return json(200, { login: cfg.bot.login, name: cfg.bot.name, email: cfg.bot.email, app_id: cfg.appId });
    }
    // 其余路径不暴露服务形状：直接 302 到仓库页，公网扫路径时看到的就是个项目地址。
    if (pathname !== "/token") {
      return new Response(null, {
        status: 302,
        headers: { Location: cfg.redirectUrl, "Cache-Control": "public, max-age=300" },
      });
    }
    if (request.method !== "POST") return json(405, { error: "method not allowed" });
    return handleToken(request, env, cfg);
  }

  return {
    async fetch(request, env) {
      try {
        return await handle(request, env);
      } catch (e) {
        // 签发服务挂了，所有客户端的 bot 提交跟着挂：漏网异常必须收成 500，而不是让异常冒出去。
        console.error("token issuer: unhandled request failure: " + String((e && e.message) || e));
        return json(500, { error: "internal error" });
      }
    },
  };
}

export default createIssuer();
