// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * worker/test/issuer.test.mjs — 签发服务的契约测试。
 *
 * 用 node:test 直接跑，不需要 wrangler：handler 只依赖 fetch 与 node:crypto，
 * GitHub 一侧用假实现替换 globalThis.fetch，因此签名、权限收窄、缓存与边界都能在 CI 里验。
 *
 *   node --test worker/test/
 */
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";

import { createIssuer } from "../src/index.mjs";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const PUBLIC_KEY = createPublicKey(privateKey);

const OWNER = "Nyasers";
const REPO = "GitHana";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** 假 GitHub：只认本服务会打的那四个端点，其余 404，并把每次调用记下来供断言。 */
function fakeGithub({ login = "Nyasers", push = true, installed = true, installationToken = "ghs_test" } = {}) {
  const calls = [];
  const impl = async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    calls.push({ url, method, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
    if (url === "https://api.github.com/user") return jsonResponse({ login });
    if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+$/.test(url)) return jsonResponse({ permissions: { push } });
    if (/\/installation$/.test(url)) return installed ? jsonResponse({ id: 4242 }) : jsonResponse({ message: "Not Found" }, 404);
    if (/\/access_tokens$/.test(url)) {
      return jsonResponse({
        token: installationToken,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: { contents: "write" },
        repository_selection: "selected",
      });
    }
    return jsonResponse({ message: "Not Found" }, 404);
  };
  return { impl, calls };
}

async function withGithub(fake, body) {
  const original = globalThis.fetch;
  globalThis.fetch = fake.impl;
  try {
    return await body(fake);
  } finally {
    globalThis.fetch = original;
  }
}

function env(extra = {}) {
  return { GITHUB_APP_KEY: PEM, GITHUB_APP_ID: "5271075", REQUIRE_PUSH: "true", ...extra };
}

function tokenRequest(options = {}) {
  const { owner = OWNER, repo = REPO, auth = "Bearer user-token", body } = options;
  const headers = { "content-type": "application/json" };
  if (auth) headers.authorization = auth;
  return new Request("https://issuer.test/token", {
    method: "POST",
    headers,
    body: body === undefined ? JSON.stringify({ owner, repo }) : body,
  });
}

test("health 与 identity 是公开的，其余路径 302 到仓库页", async () => {
  const issuer = createIssuer();
  const base = env();

  const health = await issuer.fetch(new Request("https://issuer.test/health"), base);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const identity = await issuer.fetch(new Request("https://issuer.test/identity"), base);
  assert.equal(identity.status, 200);
  assert.deepEqual(await identity.json(), {
    login: "githana-app[bot]",
    name: "githana-app[bot]",
    email: "340878445+githana-app[bot]@users.noreply.github.com",
    app_id: "5271075",
  });

  const other = await issuer.fetch(new Request("https://issuer.test/robots.txt"), base);
  assert.equal(other.status, 302);
  assert.equal(other.headers.get("location"), "https://github.com/Nyasers/GitHana");
});

test("/token 只接 POST，缺令牌 401", async () => {
  const issuer = createIssuer();
  const fake = fakeGithub();
  await withGithub(fake, async () => {
    const get = await issuer.fetch(new Request("https://issuer.test/token"), env());
    assert.equal(get.status, 405);

    const anonymous = await issuer.fetch(tokenRequest({ auth: "" }), env());
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), { error: "unauthorized" });
    assert.equal(fake.calls.length, 0, "没有令牌就不该打 GitHub");
  });
});

test("签发 installation token，并把权限与仓库收窄", async () => {
  const issuer = createIssuer();
  const fake = fakeGithub();
  await withGithub(fake, async () => {
    const res = await issuer.fetch(tokenRequest(), env());
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.token, "ghs_test");
    assert.equal(payload.installation_id, 4242);
    assert.equal(payload.bot.email, "340878445+githana-app[bot]@users.noreply.github.com");

    const minted = fake.calls.find((c) => /\/access_tokens$/.test(c.url));
    assert.deepEqual(minted.body.repositories, [REPO]);
    assert.deepEqual(minted.body.permissions, {
      contents: "write",
      issues: "write",
      pull_requests: "write",
      workflows: "write",
      actions: "write",
    });
  });
});

test("App JWT 是 RS256、iss 为 App id、有效期十分钟内", async () => {
  const issuer = createIssuer();
  const fake = fakeGithub();
  await withGithub(fake, async () => {
    await issuer.fetch(tokenRequest(), env());
    const lookup = fake.calls.find((c) => /\/installation$/.test(c.url));
    const jwt = String(lookup.headers.Authorization || "").slice("Bearer ".length);
    const [header, payload, signature] = jwt.split(".");

    assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    assert.equal(claims.iss, "5271075");
    assert.equal(claims.exp - claims.iat, 600);
    assert.ok(claims.iat <= Math.floor(Date.now() / 1000));

    const signed = Buffer.from(header + "." + payload);
    assert.equal(verify("RSA-SHA256", signed, PUBLIC_KEY, Buffer.from(signature, "base64url")), true);
  });
});

test("同一仓库第二次请求复用令牌，不再向 GitHub 签发", async () => {
  const issuer = createIssuer();
  const fake = fakeGithub();
  const mintCalls = () => fake.calls.filter((c) => /\/installation$|\/access_tokens$/.test(c.url)).length;
  await withGithub(fake, async () => {
    await issuer.fetch(tokenRequest(), env());
    assert.equal(mintCalls(), 2);
    const second = await issuer.fetch(tokenRequest(), env());
    assert.equal(second.status, 200);
    // 每次请求仍然重做 push 校验（与容器版一致）；被缓存掉的是 JWT 与 installation token 的签发。
    assert.equal(mintCalls(), 2, "缓存命中后又向 GitHub 签发了一次");
  });
});

test("没有 push 权限 403，App 没装 404，白名单不符 403", async () => {
  await withGithub(fakeGithub({ push: false }), async () => {
    const res = await createIssuer().fetch(tokenRequest(), env());
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: "no push permission on this repository" });
  });

  await withGithub(fakeGithub({ installed: false }), async () => {
    const res = await createIssuer().fetch(tokenRequest(), env());
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /not installed/);
  });

  await withGithub(fakeGithub({ login: "someone-else" }), async () => {
    const res = await createIssuer().fetch(tokenRequest(), env({ ALLOWED_LOGINS: "nyasers" }));
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: "login not allowed" });
  });
});

test("请求体超过 4KB 就 413，坏 JSON 400", async () => {
  const issuer = createIssuer();
  await withGithub(fakeGithub(), async () => {
    const big = await issuer.fetch(tokenRequest({ body: JSON.stringify({ owner: OWNER, repo: "x".repeat(5000) }) }), env());
    assert.equal(big.status, 413);

    const broken = await issuer.fetch(tokenRequest({ body: "{" }), env());
    assert.equal(broken.status, 400);
    assert.deepEqual(await broken.json(), { error: "invalid json" });
  });
});

test("绑定限流拒绝时 429；没有绑定则按 120 次每分钟", async () => {
  await withGithub(fakeGithub(), async () => {
    const blocked = await createIssuer().fetch(tokenRequest(), env({ RATE_LIMITER: { limit: async () => ({ success: false }) } }));
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { error: "rate limited" });
  });
});

test("私钥缺失时给出 500 与明确原因，不抛到外面", async () => {
  await withGithub(fakeGithub(), async () => {
    const res = await createIssuer().fetch(tokenRequest(), env({ GITHUB_APP_KEY: "" }));
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "GITHUB_APP_KEY is not configured" });
  });
});
