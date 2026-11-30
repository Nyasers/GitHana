// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * ui/src/settings.tsx — GitHana 设置页（React + TypeScript，复用宿主组件）。
 *
 * 用 @hana/app-sdk/components 里的宿主组件搭页面，而不是手抄样式：
 *   AppUiProvider（主题 / reduced-motion）+ SettingsPage / SettingsSection / SettingRow /
 *   Button / Collapse / SettingsStack，与宿主设置页同一套原语。
 *   注意：**报到（hana.ready()）不在这套组件里**，得本页自己发，见文件末尾。
 *
 * 数据仍然走 App 自己的已认证路由（页面拿不到 ctx.config）：
 *   GET  /api/apps/githana/routes/settings/state   → 账号摘要 + 环境状态 + Client ID
 *   POST /api/apps/githana/routes/settings/legacy-pat/clear → 清除已停用的旧 PAT 记录
 *   POST /api/apps/githana/routes/actions/oauth/start|revoke → device flow 登录
 *   GET  /api/apps/githana/routes/actions/oauth/poll → 轮询登录结果（页面按 interval 自轮询）
 *   GET  /api/apps/githana/routes/actions/*        → 账号信息 / 公钥 / 密钥 / 发布
 *
 * 凭据**不在页面出现**：OAuth 令牌只由服务端 device flow 拿到，页面只展示 user_code 与
 * 账号摘要；页面没有任何「粘贴令牌」的入口（PAT 通道已删除）。Client ID 与署名身份也不收集：
 * 前者是本 App 注册的常量，后者由已登录账号推导。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  AppUiProvider,
  Busy,
  Button,
  Collapse,
  ErrorState,
  Inline,
  SaveButton,
  type SaveButtonStatus,
  Select,
  SettingRow,
  SettingsPage,
  SettingsSection,
  SettingsStack,
  Tooltip,
  Toggle,
} from "@hana/app-sdk/components";
import "@hana/app-sdk/components.css";
import { hana } from "@hana/app-sdk/ui";
import "./settings.css";

/** 带 HTTP 语义的错误：页面靠 `code` / `status` 分辨「流程已不在服务端」与「网络抖动」。 */
type HttpError = Error & { code?: string; status?: number };

// ───────────────────────── 页面读到的服务端形状 ─────────────────────────
//
// 每个类型都标了它来自哪个端点、由后端的哪个函数产出。只列本页真正读到的字段，
// 同一端点回传的其它字段（如 status.host / status.resolution）不在这里声明。
// 第 3 层会把这些类型搬进 ui/src/types/，并在读取边界加响应校验。

/** 署名身份：提交 / 评论 / PR 三处各自二选一（lib/prefs.js 的 IDENTITIES）。 */
type Identity = "user" | "app";
/** 共同作者：比 Identity 多一个 agent。agent 没有 GitHub 身份，只能出现在 coa 里。 */
type Credit = Identity | "agent";
/** 署名偏好的三个单选题（lib/prefs.js 的 CHOICES）。 */
type AuthorChoice = "commit" | "comment" | "pr";

/** GET /settings/prefs、POST /settings/prefs → lib/prefs.js 的 readAuthorPrefs / saveAuthorPrefs。 */
type Author = {
  commit: Identity;
  coa: Credit[];
  comment: Identity;
  pr: Identity;
};

/** GET /settings/state 的 secret 字段 → lib/secret.js secretInfo()。 */
type SecretInfo = {
  configured: boolean;
  protection: string | null;
  backendAvailable: boolean;
  readable: boolean;
  login: string | null;
  refreshExpiresAt: string | null;
  needsReauth: boolean;
  legacyPatPresent: boolean;
};

/** status.pubkey.publishedInfo → lib/gpg-publish.js publishedInfo()。 */
type PublishedInfo = {
  published: boolean;
  id: number | null;
  uploadedAt: string | null;
  login: string | null;
  pending: number;
};

/** GET /settings/state 的 status 字段 → lib/routes/status.js collectStatus()。 */
type AppStatus = {
  dataDir: string | null;
  tools: { git?: { version: string | null } };
  signing: {
    shimPresent: boolean;
    openpgpLibPresent: boolean;
    shimPath: string | null;
    backend: string;
  };
  rest: {
    workerPresent: boolean;
    workerPath: string | null;
    runtimeVersion: string;
    allowedHosts: string[];
  };
  pubkey: {
    present: boolean;
    fpr: string | null;
    uid: string | null;
    publishedInfo: PublishedInfo | null;
  };
};

/** GET /settings/state 的响应体（注册在 lib/routes/settings.js）。 */
type SettingsState = {
  tokenConfigured: boolean;
  secret: SecretInfo;
  status: AppStatus;
};

/** GET /actions/identity 的两种形态（lib/routes/actions.js）。 */
type IdentityOk = {
  ok: true;
  authenticated: true;
  id: number | null;
  login: string;
  name: string;
  loginName: string;
  publicEmail: string | null;
  commitEmail: string | null;
};
type IdentityDenied = { ok: false; authenticated: false; text: string };
type IdentityResponse = IdentityOk | IdentityDenied;

/** POST /actions/oauth/start → lib/oauth.js startDeviceFlow()。 */
type OAuthStartResponse = {
  flowId: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
};

/** GET /actions/oauth/poll → lib/oauth.js pollDeviceFlow()。 */
type OAuthPollResponse = {
  status: "pending" | "ready" | "error" | "not_found";
  interval?: number;
  code?: string;
  message?: string;
};

/** GET /actions/pubkey → lib/routes/pubkey.js collectPubkeyData()（本页只读 pubkey 正文）。 */
type PubkeyResponse = { pubkey?: string };

/** GET /actions/token-issuer → lib/app-auth.js 的 ISSUER_URL。 */
type IssuerResponse = { url?: string | null };

/** 只读文本回执：/actions/keygen、/actions/gpg/publish、/actions/gpg/unpublish。 */
type TextResponse = { ok?: boolean; text?: string };

/** POST /settings/legacy-pat/clear 的回执（lib/routes/settings.js）。 */
type ClearLegacyResponse = { ok?: boolean; cleared?: boolean; reason?: string };

/** POST /settings/prefs 的回执。 */
type AuthorResponse = { ok?: boolean; author?: Author };

/** device flow 的页面状态（纯本地，不来自网络）。 */
type OAuthState = {
  flowId: string | null;
  userCode: string | null;
  verificationUri: string | null;
  interval: number;
  expiresAt: number | null;
  status: "idle" | "starting" | "waiting" | "ready" | "error";
  error: string | null;
  errorCode: string | null;
};

/** 自动开浏览器 / 写剪贴板的结果：两件各自独立成败，所以各自一段。 */
type VerifyChannel = { ok: boolean; text: string };
type Handoff = { clipboard: VerifyChannel; browser: VerifyChannel };

/** GitHub 身份读取的三态。 */
type IdentityRead = { loading: boolean; data: IdentityOk | null; text: string | null };
/** 署名偏好读取的三态。 */
type AuthorRead = { loading: boolean; data: Author | null; error: string | null };
/** 签发服务地址读取的三态。 */
type IssuerRead = { loading: boolean; data: IssuerResponse | null; error: string | null };

/** 共同作者的固定顺序与展示名（与 tools/actions/git/commit.js 的 CREDIT_KEYS 一致）。 */
const IDENTITY_KEYS: Credit[] = ["user", "app", "agent"];
const IDENTITY_LABELS: Record<Credit, string> = { user: "用户", app: "App", agent: "Agent" };

/** 后端基址：本 App 的路由根（/api/apps/<appId>/routes/）。 */
function apiBase(): string | null {
  const m = /^(\/api\/apps\/[^/]+\/)ui(?:\/|$)/.exec(window.location.pathname || "");
  return m ? `${m[1]}routes/` : null;
}

/**
 * 本页的 surface 凭证：页面挂在租约路径下（/api/apps/<id>/ui/_surface/<token>/…），
 * 页面对自己后端路由的请求不会自动带凭证（没有 cookie）——凭证就在路径里那段。
 * 查询串形态优先（appSurfaceSession）。两种携带方式宿主都认，这里用 header。
 */
function surfaceCredential(): string | null {
  const fromQuery = new URLSearchParams(window.location.search).get("appSurfaceSession");
  if (fromQuery) return fromQuery;
  const m = /\/ui\/_surface\/([^/]+)\//.exec(window.location.pathname || "");
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const cred = surfaceCredential();
  return cred ? { ...(extra || {}), "X-Hana-App-Surface-Session": cred } : { ...(extra || {}) };
}

function baseOrThrow() {
  const base = apiBase();
  if (!base) throw new Error("本页不在 App 资源路径下，无法定位后端端点");
  return base;
}

async function getJson<T>(path: string): Promise<T> {
  const base = baseOrThrow();
  const res = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}ts=${Date.now()}`, {
    cache: "no-store",
    credentials: "same-origin",
    headers: authHeaders({ Accept: "application/json" }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: HttpError = new Error(data.text || data.error || data.message || `HTTP ${res.status}`);
    // status / code 必须在这里就带上：调用方靠它们分辨「流程已不在服务端（404，重试无意义）」
    // 与「网络或服务端抖动（可重试）」。不带走的话 `e.status === 404` 永远为假。
    err.code = data.code || (res.status === 504 ? "timeout" : "http_" + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function postJson<T>(path: string, body?: unknown, { signal }: { signal?: AbortSignal } = {}): Promise<T> {
  const base = baseOrThrow();
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body || {}),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: HttpError = new Error(data.text || data.error || data.message || `HTTP ${res.status}`);
    // 错误码要活到 catch 之外：页面据此决定给「重试」还是「去改设置」，
    // 而不是把所有失败都摊成同一行红字。
    err.code = data.code || (res.status === 504 ? "timeout" : "http_" + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** 加密后端的人类可读名。 */
function protectionLabel(protection: string | null | undefined): string {
  switch (protection) {
    case "dpapi-current-user":
      return "DPAPI（当前用户）";
    case "keychain":
      return "macOS 钥匙串";
    case "libsecret":
      return "Linux 密钥环";
    case "plaintext(legacy)":
      return "明文（旧版遗留，重新保存即迁移）";
    default:
      return protection || "—";
  }
}

/** 时间戳 → 本地可读（到分钟，不带秒；解析失败原样返回）。 */
function formatTime(value: string | null | undefined): string {
  const s = String(value || "").trim();
  if (!s) return "—";
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return s;
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

/** 剩余秒数 → mm:ss。 */
function formatCountdown(seconds: number): string {
  const n = Math.max(0, Math.floor(Number(seconds) || 0));
  const m = Math.floor(n / 60);
  const s = n % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** 状态短语：已配置 / 未配置。 */
function StatusText({ ok, on, off }: { ok: boolean; on: ReactNode; off: ReactNode }) {
  return <span className={ok ? "gh-val gh-ok" : "gh-val gh-off"}>{ok ? on : off}</span>;
}

/** 两选一的身份下拉：提交 / 评论 / PR 共用。
 *
 * 入参按 Identity 收：`Select` 的 onChange 只保证 string，若把 `"user" | "app"` 的
 * 处理函数直接传进去，那一层宽化会把错值（例如 "comment"）漏进选项里。归一放在这里。
 */
function IdentitySelect({
  ariaLabel,
  value,
  onChange,
}: {
  ariaLabel: string;
  value: Identity;
  onChange: (value: Identity) => void;
}) {
  return (
    <Select
      ariaLabel={ariaLabel}
      value={value}
      options={[
        { value: "user", label: IDENTITY_LABELS.user },
        { value: "app", label: IDENTITY_LABELS.app },
      ]}
      onChange={(next) => onChange(next === "app" ? "app" : "user")}
    />
  );
}

/** 等宽的值文本（版本号、路径、密钥 ID）。 */
function MonoText({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span className="gh-val gh-mono" title={title || undefined}>
      {children}
    </span>
  );
}

/**
 * 把用户送到 GitHub 的验证页，并尽量把验证码送进剪贴板。
 *
 * 两条实测约束决定了这个形态：
 *   1. GitHub 的 device/code 响应只有 `verification_uri`，**不返回** RFC 8628 的
 *      `verification_uri_complete`，所以没有「码已嵌好」的 URL 可用；
 *   2. `/login/device` 不接受 `?user_code=` 预填入参，码必须由用户手动粘/敲。
 *      gh 官方（cli/oauth + cli/cli 的 authflow）也是这么做的。
 *
 * 两件事各自独立成败，所以各自回报：合成一句话会让「浏览器没开」和「剪贴板没写成」
 * 混成一团，而这两件对用户的下一步不一样（前者要手动点链接，后者要手动输码）。
 * 两件都不阻断授权：页面上的链接与验证码始终可手动使用。
 */
async function sendToVerification(verificationUri: string, userCode: string): Promise<Handoff> {
  const out: Handoff = { clipboard: { ok: false, text: "" }, browser: { ok: false, text: "" } };

  try {
    const r = await hana.clipboard.writeText({ text: userCode });
    out.clipboard = r && r.written
      ? { ok: true, text: "验证码已复制" }
      : { ok: false, text: "验证码未能复制，请手动输入" };
  } catch {
    try {
      await navigator.clipboard.writeText(userCode);
      out.clipboard = { ok: true, text: "验证码已复制" };
    } catch {
      out.clipboard = { ok: false, text: "验证码未能复制，请手动输入" };
    }
  }

  try {
    const r = await hana.external.open({ url: verificationUri });
    out.browser = r && r.opened
      ? { ok: true, text: "已在浏览器打开验证页" }
      : { ok: false, text: "没能自动打开浏览器，请点「重新打开」" };
  } catch {
    out.browser = { ok: false, text: "没能自动打开浏览器，请点「重新打开」" };
  }

  return out;
}

/**
 * 再开一次验证页（等待期间用户可能提前关了那个标签页）。
 * @returns {Promise<string>} 给用户看的一句话
 */
async function reopenVerification(verificationUri: string): Promise<string> {
  try {
    const r = await hana.external.open({ url: verificationUri });
    return r && r.opened ? "已再次打开验证页" : "没能自动打开，请复制链接手动访问";
  } catch {
    return "没能自动打开，请复制链接手动访问";
  }
}

/** 轮询遇到传输层故障时最多重试几次（之后再判失败）。 */
const POLL_TRANSIENT_RETRIES = 3;

/** 需要去 GitHub App 设置页才能解决的问题，直接给出地址而不是叫用户自己找。 */
const APP_SETTINGS_HINT = "https://github.com/apps/githana-app";

/** 把验证页地址送进剪贴板（自动开浏览器失败时的手动退路）。 */
async function copyLink(url: string): Promise<string> {
  try {
    await navigator.clipboard.writeText(url);
    return "链接已复制";
  } catch {
    try {
      const r = await hana.clipboard.writeText({ text: url });
      return r && r.written ? "链接已复制" : "复制失败，请手动选中地址";
    } catch {
      return "复制失败，请手动选中地址";
    }
  }
}

/**
 * 发起失败 → 一段能直接决定下一步的话。
 *
 * 网络类失败是暂时的（重试）；配置类失败重试没用（要去改 GitHub App 设置）。
 * 把这两类写成同一行英文报错等于把判断推给用户，所以在这里分流。
 */
function startFailureText(code: string, message: string): string {
  switch (code) {
    case "timeout":
      return (
        "连不上 github.com（请求超时），授权流程没有开始。网络好了再点一次「登录」即可。" +
        "\n（原始信息：" +
        message +
        "）"
      );
    case "transport_error":
      return "与 github.com 的连接中断，授权流程没有开始。稍后重试。\n（原始信息：" + message + "）";
    case "device_flow_disabled":
      return "这个 GitHub App 没有启用 Device Flow，点多少次都没用：到 App 设置里打开它再回来。\n（原始信息：" + message + "）";
    case "incorrect_client_credentials":
      return "Client ID 不被 GitHub 认可，重试无效。\n（原始信息：" + message + "）";
    default:
      return message;
  }
}

/** device flow 的初始态。 */
const OAUTH_IDLE: OAuthState = {
  flowId: null,
  userCode: null,
  verificationUri: null,
  interval: 5,
  expiresAt: null,
  status: "idle", // idle | starting | waiting | ready | error
  error: null,
  errorCode: null,
};

function GitHanaSettings() {
  const [state, setState] = useState<SettingsState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // device flow 授权
  const [oauth, setOauth] = useState<OAuthState>(OAUTH_IDLE);
  const [remaining, setRemaining] = useState(0);
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const [reopenMsg, setReopenMsg] = useState<string | null>(null);
  const intervalRef = useRef(5);
  // 发起请求的 AbortController：网络卡住时用户要能停下来，不必等它自己超时。
  const startAbortRef = useRef<AbortController | null>(null);

  // 面向用户的一条状态消息（退出授权的结果等）
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  // GitHub 身份（REST /user）：显式读取，不隐式轮询
  const [identity, setIdentity] = useState<IdentityRead>({ loading: false, data: null, text: null });
  const [identityTried, setIdentityTried] = useState(false);

  // GPG 手动档
  const [kgBusy, setKgBusy] = useState(false);
  const [kgConfirm, setKgConfirm] = useState(false);
  const [kgText, setKgText] = useState<string | null>(null);
  const [keyText, setKeyText] = useState<string | null>(null);
  const [copyMsg, setCopyMsg] = useState<string | null>(null);
  const [pubBusy, setPubBusy] = useState(false);
  const [pubText, setPubText] = useState<string | null>(null);
  const [unpubConfirm, setUnpubConfirm] = useState(false);

  // 旧 PAT 记录清除
  const [legacyBusy, setLegacyBusy] = useState(false);
  const [legacyMsg, setLegacyMsg] = useState<string | null>(null);

  // 令牌签发服务（私钥只在服务器上）
  const [issuer, setIssuer] = useState<IssuerRead>({ loading: true, data: null, error: null });

  // 高级与诊断区：默认折叠，只展示用户要操心的两条主线。
  const [accountDetailOpen, setAccountDetailOpen] = useState(false);
  const [keyDetailOpen, setKeyDetailOpen] = useState(false);
  const [envOpen, setEnvOpen] = useState(false);

  const botReady = Boolean(issuer.data && issuer.data.url);

  const refresh = useCallback(async () => {
    try {
      const data = await getJson<SettingsState>("settings/state");
      setState(data);
      setLoadError(null);
    } catch (e) {
      setLoadError(String((e && e.message) || e));
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const loadIssuer = useCallback(async () => {
    try {
      const data = await getJson<IssuerResponse>("actions/token-issuer");
      setIssuer({ loading: false, data, error: null });
    } catch (e) {
      setIssuer({ loading: false, data: null, error: String((e && e.message) || e) });
    }
  }, []);

  useEffect(() => {
    loadIssuer();
  }, [loadIssuer]);

  // 署名偏好（非机密）：author 下按用途铺开；页面改草稿，点保存才落库。
  const [prefs, setPrefs] = useState<AuthorRead>({ loading: true, data: null, error: null });
  const [prefsMsg, setPrefsMsg] = useState<string | null>(null);
  const [draft, setDraft] = useState<Author | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveButtonStatus>("idle");

  const loadPrefs = useCallback(async () => {
    try {
      const data = await getJson<AuthorResponse>("settings/prefs");
      const author = (data && data.author) || null;
      setPrefs({ loading: false, data: author, error: null });
      if (author) setDraft(author);
    } catch (e) {
      setPrefs({ loading: false, data: null, error: String((e && e.message) || e) });
    }
  }, []);

  useEffect(() => {
    loadPrefs();
  }, [loadPrefs]);

  // 与 lib/prefs.js 的内置默认保持一致。
  const FALLBACK_AUTHOR: Author = {
    commit: "user",
    coa: ["user", "agent"],
    comment: "app",
    pr: "user",
  };
  const shown = draft || prefs.data || FALLBACK_AUTHOR;

  /** 改一个二选一的用途（commit / comment / pr）。 */
  const setChoice = useCallback(
    (key: AuthorChoice, value: Identity) => {
      setDraft((cur) => ({ ...(cur || prefs.data || FALLBACK_AUTHOR), [key]: value }));
      setSaveStatus("idle");
    },
    [prefs.data],
  );

  /** 切换一个共同作者。 */
  const toggleCoa = useCallback(
    (who: Credit) => {
      setDraft((cur) => {
        const base = cur || prefs.data || FALLBACK_AUTHOR;
        const list = Array.isArray(base.coa) ? base.coa : [];
        const next = list.includes(who) ? list.filter((k) => k !== who) : [...list, who];
        return { ...base, coa: next };
      });
      setSaveStatus("idle");
    },
    [prefs.data],
  );

  const saveAuthor = useCallback(async () => {
    const submitted = shown;
    setSaveStatus("saving");
    setPrefsMsg(null);
    try {
      const r = await postJson<AuthorResponse>("settings/prefs", { author: submitted });
      const saved = (r && r.author) || submitted;
      setPrefs({ loading: false, data: saved, error: null });
      // 草稿没在等待期间被改过就跟随服务端（服务端会归一化顺序与非法值）。
      setDraft((cur) => (JSON.stringify(cur) === JSON.stringify(submitted) ? saved : cur));
      setSaveStatus("idle");
    } catch (e) {
      setPrefsMsg(String((e && e.message) || e));
      setSaveStatus("idle");
    }
  }, [shown]);

  // 首次拿到状态后不再需要预填：身份一律由账号推导，页面没有可编辑的身份字段。

  // ── device flow：发起 → 页面按 interval 自轮询 ──

  const startLogin = useCallback(async () => {
    // 上一次没收尾的发起请求先中止：连点两次不该有两个 flow 在飞。
    try {
      startAbortRef.current && startAbortRef.current.abort();
    } catch {
      /* 已结束 */
    }
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    startAbortRef.current = ctl;

    setOauth({ ...OAUTH_IDLE, status: "starting" });
    setNoticeMsg(null);
    setHandoff(null);
    setReopenMsg(null);
    try {
      const res = await postJson<OAuthStartResponse>("actions/oauth/start", {}, { signal: ctl ? ctl.signal : undefined });
      intervalRef.current = Number(res.interval) > 0 ? Number(res.interval) : 5;
      setOauth({
        flowId: res.flowId,
        userCode: res.userCode,
        verificationUri: res.verificationUri,
        interval: intervalRef.current,
        expiresAt: Date.now() + (Number(res.expiresIn) || 900) * 1000,
        status: "waiting",
        error: null,
        errorCode: null,
      });
      // 先把浏览器与剪贴板推给用户，再做别的：验证码有 15 分钟寿命，越早到手越好。
      setHandoff(await sendToVerification(res.verificationUri, res.userCode));
      await refresh();
    } catch (e) {
      // 只有「本次调用仍然拥有这个槽」才能改状态。连点的第二下会把 startAbortRef 换成新
      // controller，旧请求的 catch 随后才跑到，此时它不该把新请求的 starting 摸回 idle，
      // 也不该用旧错误盖住新流程。
      if (startAbortRef.current !== ctl) return;
      if (e && e.name === "AbortError") {
        // 被 abort 的两种来源（cancelLogin / 新的 startLogin）都已经自己安排好状态。
        setOauth(OAUTH_IDLE);
        return;
      }
      const code = String((e && e.code) || "start_failed");
      setOauth({
        ...OAUTH_IDLE,
        status: "error",
        errorCode: code,
        error: startFailureText(code, String((e && e.message) || e)),
      });
    } finally {
      if (startAbortRef.current === ctl) startAbortRef.current = null;
    }
  }, [refresh]);

  const cancelLogin = useCallback(() => {
    try {
      startAbortRef.current && startAbortRef.current.abort();
    } catch {
      /* 已结束 */
    }
    startAbortRef.current = null;
    setOauth(OAUTH_IDLE);
    setHandoff(null);
    setReopenMsg(null);
  }, []);

  const reopenPage = useCallback(async () => {
    if (!oauth.verificationUri) return;
    setReopenMsg(await reopenVerification(oauth.verificationUri));
  }, [oauth.verificationUri]);

  const copyVerifyLink = useCallback(async () => {
    setReopenMsg(await copyLink(oauth.verificationUri || ""));
  }, [oauth.verificationUri]);

  // 退出登录 / 重新发起都要把上一轮请求收干净，否则一个迟到的响会盖掉新状态。
  const revokeLogin = useCallback(async () => {
    try {
      startAbortRef.current && startAbortRef.current.abort();
    } catch {
      /* 已结束 */
    }
    startAbortRef.current = null;
    setOauth(OAUTH_IDLE);
    setHandoff(null);
    setReopenMsg(null);
    setNoticeMsg(null);
    try {
      await postJson<{ ok?: boolean }>("actions/oauth/revoke", {});
      setIdentity({ loading: false, data: null, text: null });
      setIdentityTried(false);
      await refresh();
      setNoticeMsg("已退出授权");
    } catch (e) {
      setNoticeMsg(`退出授权失败：${String((e && e.message) || e)}`);
    }
  }, [refresh]);

  // 轮询：拿到 ready / 终态 error 即停；每次间隔按服务端回的 interval（slow_down 会加长）。
  //
  // 「可重试」有两个来源，两道门都要过：
  //   · 浏览器到 App 服务端失败：fetch 拓了，没有 status（网络层）；
  //   · GitHub 到 App 服务端失败：`pollDeviceFlow` 回 `status: "error"` 且 `code: "transport_error"`，
  //     此时 flow 仍在服务端活着，下一跳完全可能成功。
  // 其余错误码（expired_token / access_denied / device_flow_disabled …）是终态。
  useEffect(() => {
    const flowId = oauth.flowId;
    if (!flowId || oauth.status !== "waiting") return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let transient = 0;

    /** 服务端侧的可重试失败：flow 还在，只是这一跳没成。 */
    const retry = () => {
      transient += 1;
      if (transient <= POLL_TRANSIENT_RETRIES) {
        timer = setTimeout(tick, Math.max(2, intervalRef.current) * 1000);
        return true;
      }
      return false;
    };

    const giveUp = (errorCode: string, error: string | null) => {
      setOauth({ ...OAUTH_IDLE, status: "error", errorCode, error });
    };

    const tick = async () => {
      if (cancelled) return;
      try {
        const res = await getJson<OAuthPollResponse>(`actions/oauth/poll?id=${encodeURIComponent(flowId)}`);
        if (cancelled) return;
        if (res.status === "pending") {
          transient = 0;
          if (Number(res.interval) > 0) intervalRef.current = Number(res.interval);
          timer = setTimeout(tick, intervalRef.current * 1000);
          return;
        }
        if (res.status === "ready") {
          setOauth({ ...OAUTH_IDLE, status: "ready" });
          setIdentityTried(false);
          await refresh();
          return;
        }
        // 服务端明确说「只是这次没查成」：按可重试处理，不当终态。
        if (res.status === "error" && res.code === "transport_error" && retry()) return;
        giveUp(res.code || "poll_error", res.message || "授权失败");
      } catch (e) {
        if (cancelled) return;
        // 4xx 是客户端的错，重试也不会变（404 = flow 已不在服务端；401/403 = surface 会话失效）。
        // 只有没有 status 的网络失败与 5xx 才值得重试。
        const status = e && e.status;
        const retryable = status === undefined || status >= 500;
        if (retryable && retry()) return;
        if (status === 404) {
          giveUp("not_found", String((e && e.message) || "授权流程已失效，请重新点「登录」。"));
          return;
        }
        if (status !== undefined && status < 500) {
          giveUp("http_" + status, String((e && e.message) || `HTTP ${status}`));
          return;
        }
        giveUp(
          // 轮询中断与发起失败分开命名：两者给用户看的标题不同（一个已经拿到验证码，
          // 一个还没开始），套同一个 code 会让标题说错话。
          "poll_transport_error",
          "查询授权结果时连续失败 " +
            transient +
            " 次，已停止查询。验证码仍然有效：网络恢复后重新点「登录」即可，旧流程不影响新流程。" +
            "\n（最后一次错误：" +
            String((e && e.message) || e) +
            "）",
        );
      }
    };
    timer = setTimeout(tick, intervalRef.current * 1000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [oauth.flowId, oauth.status, refresh]);

  // 剩余时间倒计时（只在等待授权时跑）。
  useEffect(() => {
    const expiresAt = oauth.expiresAt;
    if (oauth.status !== "waiting" || !expiresAt) {
      setRemaining(0);
      return undefined;
    }
    const update = () => setRemaining(Math.max(0, Math.round((expiresAt - Date.now()) / 1000)));
    update();
    const t = setInterval(update, 1000);
    return () => clearInterval(t);
  }, [oauth.status, oauth.expiresAt]);

  const loadIdentity = useCallback(async () => {
    setIdentity((prev) => ({ ...prev, loading: true, text: null }));
    try {
      const data = await getJson<IdentityResponse>("actions/identity");
      if (data && data.authenticated) {
        setIdentity({ loading: false, data, text: null });
      } else {
        setIdentity({ loading: false, data: null, text: (data && data.text) || "未取得身份" });
      }
    } catch (e) {
      setIdentity({ loading: false, data: null, text: String((e && e.message) || e) });
    }
  }, []);

  const runKeygen = useCallback(async () => {
    setKgBusy(true);
    setKgText(null);
    setPubText(null);
    setCopyMsg(null);
    try {
      const res = await postJson<TextResponse>("actions/keygen", {});
      setKgText(res.text || "完成");
      setKgConfirm(false);
      await refresh();
      // 旧公钥已经作废，缓存的正文不能再留着；面板保持展开，
      // 让 effect 自己去拉新的那把。
      setKeyText(null);
    } catch (e) {
      setKgText(`执行失败：${String((e && e.message) || e)}`);
    } finally {
      setKgBusy(false);
    }
  }, [refresh]);

  const publishPubkey = useCallback(async () => {
    setPubBusy(true);
    setPubText(null);
    try {
      const res = await postJson<TextResponse>("actions/gpg/publish", {});
      setPubText(res.text || "完成");
      await refresh();
    } catch (e) {
      setPubText(`上传失败：${String((e && e.message) || e)}`);
    } finally {
      setPubBusy(false);
    }
  }, [refresh]);

  const unpublishPubkey = useCallback(async () => {
    setPubBusy(true);
    setUnpubConfirm(false);
    setCopyMsg(null);
    try {
      const res = await postJson<TextResponse>("actions/gpg/unpublish", {});
      setCopyMsg(res.text || "完成");
      await refresh();
      // 密钥已被移除，展开的公钥视图没有内容可看了。
      setKeyText(null);
    } catch (e) {
      setCopyMsg(`移除失败：${String((e && e.message) || e)}`);
    } finally {
      setPubBusy(false);
    }
  }, [refresh]);

  const clearLegacyPat = useCallback(async () => {
    setLegacyBusy(true);
    setLegacyMsg(null);
    try {
      const res = await postJson<ClearLegacyResponse>("settings/legacy-pat/clear", {});
      setLegacyMsg(res.cleared ? "旧 PAT 记录已清除" : res.reason || "本地没有旧 PAT 记录");
      await refresh();
    } catch (e) {
      setLegacyMsg(`清除失败：${String((e && e.message) || e)}`);
    } finally {
      setLegacyBusy(false);
    }
  }, [refresh]);

  /**
   * 展开/收起密钥明细。公钥正文跟着一起开关——它是给别人复制的材料，
   * 不是拿来读的，默认不该占页面。
   *
   * 拉正文不在这里做：轮换或移除之后 setKeyText(null) 会把面板留在展开态，
   * 而此时已经没有人再调用了。改成用 effect 跟着 keyDetailOpen 走，
   * 只要面板开着、密钥在、正文空，就自己去拉。
   */
  const toggleKeyDetail = useCallback(() => setKeyDetailOpen((v) => !v), []);

  const copyPubkey = useCallback(async () => {
    setCopyMsg(null);
    try {
      const data = await getJson<PubkeyResponse>("actions/pubkey");
      if (!data || !data.pubkey) {
        setCopyMsg("尚未生成公钥");
        return;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(data.pubkey);
        setCopyMsg("已复制到剪贴板");
      } else {
        throw new Error("当前环境不支持剪贴板 API");
      }
    } catch (e) {
      setCopyMsg(`复制失败：${String((e && e.message) || e)}`);
    }
  }, []);

  // 已授权且还没读过身份时，自动读一次（失败不重试，用户可手动点）。
  useEffect(() => {
    const configured = !!(state && state.tokenConfigured);
    if (configured && !identityTried) {
      setIdentityTried(true);
      loadIdentity();
    }
  }, [state, identityTried, loadIdentity]);

  /**
   * 面板开着、密钥在、正文还空着时，自己去拉正文。
   *
   * 拉取失败不写进 keyText：那里存的是公钥正文，写了错误文案就会被“非空”
   * 挡住，下一次展开不再重试。错误归 copyMsg。
   * 也不缓存「（未取到公钥）」这种占位串，同样会把重试路径堵死。
   */
  useEffect(() => {
    const hasKey = !!(
      state &&
      state.status &&
      state.status.pubkey &&
      state.status.pubkey.present
    );
    if (!keyDetailOpen || !hasKey || keyText) return undefined;
    let cancelled = false;
    getJson<PubkeyResponse>("actions/pubkey")
      .then((data) => {
        if (cancelled) return;
        const text = data && data.pubkey;
        if (text) setKeyText(text);
        else setCopyMsg("未取到公钥，可稍后重试");
      })
      .catch((e) => {
        if (!cancelled) setCopyMsg(`读取公钥失败：${String((e && e.message) || e)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [keyDetailOpen, keyText, state]);

  if (loadError) {
    return (
      <SettingsPage>
        <SettingsSection title="GitHana" description="读取设置页数据失败。">
          <SettingRow label="错误" hint="App 可能尚未加载完成，稍后重新打开本页。" control={<MonoText>{loadError}</MonoText>} />
        </SettingsSection>
      </SettingsPage>
    );
  }

  if (!state) {
    return (
      <SettingsPage>
        <SettingsSection title="GitHana" description="正在读取状态…">
          <SettingRow label="状态" control={<MonoText>读取中</MonoText>} />
        </SettingsSection>
      </SettingsPage>
    );
  }

  const status = state.status;
  const secret = state.secret;
  const tools = status.tools;
  const rest = status.rest;
  const signing = status.signing;
  const pk = status.pubkey;
  // publishedInfo 在「没有数据目录 / 没读过发布记录」时是 null；Partial 让空记录与
  // 完整记录共用一套读取代码（与原来的 `|| {}` 等价）。
  const published: Partial<PublishedInfo> = pk.publishedInfo || {};
  const authorized = !!state.tokenConfigured;
  const needsReauth = !!secret.needsReauth;
  const waiting = oauth.status === "waiting";
  const starting = oauth.status === "starting";
  // 过期后不再自称「等待浏览器」：验证码已经作废，继续等只是让用户白等 15 分钟。
  //
  // 以 `expiresAt` 为凭据而不是 `remaining`：后者是另一个 effect 在首次渲染**之后**才写的，
  // 刚进 waiting 的那一帧它还是 0，用它判断会让「已过期」和「重新登录」闪一下。
  const expiresAt = oauth.expiresAt;
  const expired = waiting && expiresAt !== null && Date.now() >= expiresAt;

  return (
    <SettingsPage>
      <SettingsSection
        title="GitHub 账号"
        description="提交用你的账号署名，公钥也发布到账号。"
        context={
          <Button variant="secondary" onClick={() => setAccountDetailOpen((v) => !v)}>
            {accountDetailOpen ? "收起明细" : "明细"}
          </Button>
        }
      >
        <SettingRow
          label="账号"
          control={
            <Inline gap="sm" align="center" wrap>
              {needsReauth ? (
                <StatusText ok={false} on="已连接" off="登录已过期" />
              ) : (
                <StatusText ok={authorized} on="已连接" off="未连接" />
              )}
              {authorized && secret.login ? <MonoText>@{secret.login}</MonoText> : null}
              <Button
                variant={authorized ? "secondary" : "primary"}
                disabled={starting || (waiting && !expired)}
                onClick={startLogin}
              >
                {starting
                  ? "正在连接 GitHub…"
                  : waiting
                    ? expired
                      ? "重新登录"
                      : "等待浏览器…"
                    : oauth.status === "error"
                      ? "重试登录"
                      : authorized
                        ? "重新登录"
                        : "登录"}
              </Button>
              {starting || waiting ? (
                <Button variant="secondary" onClick={cancelLogin}>
                  取消
                </Button>
              ) : null}
              {authorized && !waiting && !starting ? (
                <Button variant="ghost" onClick={revokeLogin}>
                  退出登录
                </Button>
              ) : null}
            </Inline>
          }
          hint={
            starting
              ? "正在向 GitHub 要一个验证码；连不上会在这里直接说原因，也可以点「取消」。"
              : authorized
                ? secret.refreshExpiresAt
                  ? "有效期至 " + formatTime(secret.refreshExpiresAt)
                  : "令牌在后台自动续期；续期凭证的到期时间尚未记录。"
                : "登录后才能生成签名密钥。"
          }
        />
        {needsReauth ? (
          <SettingRow
            label="登录已过期"
            hintVariant="warn"
            hint="刷新凭证已失效（超期或授权被撤销），不会再用于任何请求。"
            control={<MonoText>需重新登录</MonoText>}
          />
        ) : null}
        {secret.backendAvailable === false ? (
          <SettingRow
            label="凭据无法保存"
            hintVariant="warn"
            hint="本机暂不支持加密存储，登录信息无法落盘（不会以明文保存）。macOS / Linux 待接。"
            control={<MonoText>不可用</MonoText>}
          />
        ) : null}
        {secret.readable === false && secret.configured ? (
          <SettingRow
            label="登录信息不可读"
            hintVariant="warn"
            hint="本机读不出已保存的登录信息（可能来自别的平台）。"
            control={<MonoText>需重新登录</MonoText>}
          />
        ) : null}
        {secret.legacyPatPresent ? (
          <SettingRow
            label="旧版令牌记录"
            hintVariant="warn"
            hint="它已停用，不会被用于任何请求，可以清除。"
            control={
              <Inline gap="sm" align="center" wrap>
                <Button variant="secondary" disabled={legacyBusy} onClick={clearLegacyPat}>
                  {legacyBusy ? "清除中…" : "清除"}
                </Button>
                {legacyMsg ? <span className="gh-msg">{legacyMsg}</span> : null}
              </Inline>
            }
          />
        ) : null}
        {starting ? (
          <SettingRow
            label="正在连接"
            control={<Busy label="向 GitHub 要验证码…" />}
          />
        ) : null}
        {noticeMsg ? <SettingRow label="状态" control={<span className="gh-msg">{noticeMsg}</span>} /> : null}
        {waiting ? (
          <>
            <SettingRow
              label="验证码"
              layout="stacked"
              hint={
                handoff && handoff.clipboard.ok
                  ? "已复制到剪贴板，到浏览器页面粘贴并批准即可。"
                  : "没能自动复制，选中这串字自己复制到验证页。"
              }
              control={<span className="gh-usercode">{oauth.userCode}</span>}
            />
            <SettingRow
              label="验证页"
              truncateText
              control={
                <Inline gap="sm" align="center" wrap>
                  <MonoText title={oauth.verificationUri || ""}>{oauth.verificationUri || "—"}</MonoText>
                  <Tooltip content="在系统默认浏览器里打开验证页" placement="bottom">
                    <Button variant="secondary" onClick={reopenPage}>
                      重新打开
                    </Button>
                  </Tooltip>
                  <Tooltip content="复制地址，自己粘到任意浏览器" placement="bottom">
                    <Button variant="ghost" onClick={copyVerifyLink}>
                      复制地址
                    </Button>
                  </Tooltip>
                </Inline>
              }
              hint={
                handoff
                  ? handoff.browser.text + (reopenMsg ? "；" + reopenMsg : "")
                  : "浏览器没弹出来时，复制这个地址到浏览器里访问。"
              }
            />
            <SettingRow
              label="剩余时间"
              control={<MonoText>{formatCountdown(remaining)}</MonoText>}
              hint={
                expired
                  ? "验证码已过期，点「重新登录」。"
                  : `每 ${oauth.interval} 秒查询一次。`
              }
            />
          </>
        ) : null}
        {/*
          登录成功后不再单起一行「登录成功」：账号那行已经写着「已连接 @login」，
          而那一行跟着凭据持久存在，这句只是一次性回显。多一行不增加信息量。
        */}
        {oauth.status === "error" && oauth.error ? (
          <ErrorState
            title={oauth.errorCode === "poll_transport_error" ? "查询中断" : "登录未完成"}
            message={<span className="gh-wrap">{oauth.error}</span>}
            action={
              <Inline gap="sm" align="center" wrap>
                <Button variant="secondary" onClick={startLogin}>
                  {oauth.errorCode === "not_found" || oauth.errorCode === "expired_token" ? "重新登录" : "重试"}
                </Button>
                {oauth.errorCode === "device_flow_disabled" || oauth.errorCode === "incorrect_client_credentials" ? (
                  <MonoText>{APP_SETTINGS_HINT}</MonoText>
                ) : null}
              </Inline>
            }
          />
        ) : null}

        {/* 账号明细：整组展开在账号区块里，不另起「高级」区。
            不用 SDK 的 dependent：它在给分隔线的同时把内容右挤 2rem、上下各加 0.5rem
            padding 和半混底色。这里只要那条线，所以自己包一层 .gh-detail。 */}
        <Collapse open={accountDetailOpen}>
          <div className="gh-detail">
            <SettingsStack gap="sm">
            <SettingRow
              label="账号信息"
              control={
                <Inline gap="sm" align="center" wrap>
                  <Button variant="secondary" disabled={identity.loading} onClick={loadIdentity}>
                    {identity.loading ? "读取中…" : identity.data ? "刷新" : "读取"}
                  </Button>
                  {identity.data ? <MonoText>@{identity.data.login}</MonoText> : null}
                </Inline>
              }
            />
            {identity.data ? (
              <SettingRow label="提交者名字" control={<MonoText>{identity.data.name || "—"}</MonoText>} />
            ) : null}
            {identity.data ? (
              <SettingRow
                label="提交邮箱"
                truncateText
                control={<MonoText title={identity.data.commitEmail || ""}>{identity.data.commitEmail || "—"}</MonoText>}
              />
            ) : null}
            {identity.data && identity.data.publicEmail ? (
              <SettingRow label="公开邮箱" control={<MonoText>{identity.data.publicEmail}</MonoText>} />
            ) : null}
            {identity.data ? (
              <SettingRow
                label="账号 ID"
                control={<MonoText>{identity.data.id === null ? "—" : String(identity.data.id)}</MonoText>}
              />
            ) : null}
            {identity.text ? <pre className="gh-out">{identity.text}</pre> : null}

            <SettingRow
              label="凭据保护方式"
              control={<MonoText>{protectionLabel(secret.protection)}</MonoText>}
            />
            </SettingsStack>
          </div>
        </Collapse>
      </SettingsSection>

      <SettingsSection
        title="身份"
        description="每件事由谁来做。"
      >
        <SettingRow
          label="提交"
          control={
            <IdentitySelect
              ariaLabel="提交身份"
              value={shown.commit === "app" ? "app" : "user"}
              onChange={(value) => setChoice("commit", value)}
            />
          }
          hint={
            shown.commit === "app"
              ? botReady
                ? "GitHub 代签；需把 App 装到目标仓库。"
                : "签发服务不可用：" + ((issuer.data && issuer.data.url) || "未配置") + "，bot 提交会失败。"
              : "由你签名（OpenPGP）。"
          }
        />
        <SettingRow
          label="共同作者"
          control={
            <Inline gap="sm" align="center" wrap>
              {IDENTITY_KEYS.map((who) => (
                <Inline key={who} gap="sm" align="center">
                  <Toggle
                    ariaLabel={IDENTITY_LABELS[who]}
                    checked={(shown.coa || []).includes(who)}
                    onChange={() => toggleCoa(who)}
                  />
                  <span className="gh-val">{IDENTITY_LABELS[who]}</span>
                </Inline>
              ))}
            </Inline>
          }
        />
        <SettingRow
          label="评论"
          control={
            <IdentitySelect
              ariaLabel="评论身份"
              value={shown.comment === "app" ? "app" : "user"}
              onChange={(value) => setChoice("comment", value)}
            />
          }
          hint="评论、回复与 resolve 用这个身份。"
        />
        <SettingRow
          label="拉取请求"
          control={
            <IdentitySelect
              ariaLabel="PR 身份"
              value={shown.pr === "app" ? "app" : "user"}
              onChange={(value) => setChoice("pr", value)}
            />
          }
          hint={shown.pr === "app" ? "用 App 令牌创建，作者显示为 bot。" : "用你的账号创建。"}
        />
        <SettingRow
          label="保存"
          control={
            <SaveButton
              status={saveStatus}
              disabled={saveStatus === "saving"}
              labels={{ idle: "保存", saving: "保存中…", saved: "已保存" }}
              onSavedFeedbackEnd={() => setSaveStatus("idle")}
              onClick={saveAuthor}
            />
          }
        />
        {prefs.error ? <pre className="gh-out">{"读取身份设置失败：" + prefs.error}</pre> : null}
        {prefsMsg ? <pre className="gh-out">{prefsMsg}</pre> : null}
      </SettingsSection>

      {/* 签名密钥只在本地提交时用到：App bot 由 GitHub 代签，本机密钥不参与。 */}
      {shown.commit === "app" ? null : (
      <SettingsSection
        title="签名密钥"
        description="密钥只存在 GitHana 目录，不动系统上的 GPG。"
        context={
          <Button variant="secondary" onClick={toggleKeyDetail}>
            {keyDetailOpen ? "收起明细" : "明细"}
          </Button>
        }
      >
        <SettingRow
          label="状态"
          control={
            <Inline gap="sm" align="center" wrap>
              {pk.present ? (
                <StatusText ok={Boolean(published.published)} on="已发布到 GitHub" off="未发布" />
              ) : (
                <span className="gh-val">未生成</span>
              )}
              {kgConfirm ? (
                <>
                  <Button variant="danger" disabled={kgBusy} onClick={runKeygen}>
                    {kgBusy ? "执行中…" : "确认轮换（旧密钥作废）"}
                  </Button>
                  <Button variant="ghost" disabled={kgBusy} onClick={() => setKgConfirm(false)}>
                    取消
                  </Button>
                </>
              ) : (
                <Button
                  variant={pk.present ? "secondary" : "primary"}
                  disabled={kgBusy || !authorized}
                  onClick={() => (pk.present ? setKgConfirm(true) : runKeygen())}
                >
                  {kgBusy ? "执行中…" : pk.present ? "轮换密钥" : "生成签名密钥"}
                </Button>
              )}
            </Inline>
          }
          hint={
            !authorized
              ? "先登录 GitHub 账号。"
              : pk.present
                ? null
                : "生成后会直接发布到账号。"
          }
        />
        {pk.present && pk.uid ? (
          <SettingRow label="签名身份" control={<MonoText title={pk.uid}>{pk.uid}</MonoText>} truncateText />
        ) : null}
        {kgText ? <pre className="gh-out">{kgText}</pre> : null}

        {/* 密钥本体与明细：两者都是“从属信息”，收进同一组。

            以前公钥正文、复制/移除两个按钮、「签名身份」都铺在主区，主行只剩两行字，
            下面却排了长长一截——层级是反的。公钥正文是给别人复制的材料，不是拿来读的，
            只在摊开看时才占位；两个操作按钮跟着它走。 */}
        <Collapse open={keyDetailOpen}>
          <div className="gh-detail">
            <SettingsStack gap="sm">
            {/* 密钥标识只列两项，不把同一个值说两遍。

                本地「密钥 ID」= 指纹末 16 位（见 lib/routes/pubkey.js 的 keyId）。
                GitHub 侧的 `gpgKeyId` 也是指纹末 16 位（lib/gpg-publish.js 的
                `key.key_id || fpr.slice(-16)`）——两者是同一个值。
                而 GitHub 的 `keyId` 是它自己的数字 id（删除时才用到），跟指纹无关。

                所以：指纹列全量，末 16 位不单列（它就在指纹末尾）；
                GitHub 数字 id 标清楚它是“账号内编号”，避免与 keyId 混。 */}
            {pk.fpr ? (
              <SettingRow
                label="指纹"
                truncateText
                control={
            <MonoText title={pk.fpr}>
              {String(pk.fpr).slice(0, -16)}
              <strong className="gh-fpr-tail">{String(pk.fpr).slice(-16)}</strong>
            </MonoText>
          }
                hint="末 16 位即 key ID"
              />
            ) : null}
            {published.id ? (
              <SettingRow label="账号内编号" control={<MonoText>{published.id}</MonoText>} />
            ) : null}
            {published.uploadedAt ? (
              <SettingRow label="上传时间" control={<MonoText>{formatTime(published.uploadedAt)}</MonoText>} />
            ) : null}
            {published.login ? (
              <SettingRow label="发布账号" control={<MonoText>@{published.login}</MonoText>} />
            ) : null}
            {published.pending ? (
              <SettingRow
                label="待清理的旧公钥"
                hintVariant="warn"
                hint="下次上传或移除时自动重试。"
                control={<MonoText>{published.pending} 把</MonoText>}
              />
            ) : null}
            {!published.published && pk.present ? (
              <SettingRow
                label="公钥未在账号上"
                control={
                  <Button variant="secondary" disabled={pubBusy} onClick={publishPubkey}>
                    {pubBusy ? "处理中…" : "上传公钥"}
                  </Button>
                }
              />
            ) : null}

            {/* 完整公钥放最后：它是长文本（几十行 armored base64），
                放在元数据前面会把下面所有行都顶下去。

                “完整公钥”做成一行、按钮放右侧，与上面“密钥 ID / 指纹 / key_id”
                共用同一套 label-右值节奏。之前两个按钮是独立一行浮在公钥框下沿，
                看着像两行无框文字，跟卡片里其他行不是一套语言。 */}
            {keyDetailOpen && pk.present ? (
              <>
                <SettingRow
                  label="完整公钥"
                  control={
                    <Inline gap="sm" align="center" wrap>
                      <Button variant="secondary" onClick={copyPubkey}>
                        复制
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={pubBusy || !published.published}
                        onClick={() => (unpubConfirm ? unpublishPubkey() : setUnpubConfirm(true))}
                      >
                        {pubBusy ? "处理中…" : unpubConfirm ? "确认移除（本机密钥一并删除）" : "从 GitHub 移除"}
                      </Button>
                      {unpubConfirm ? (
                        <Button variant="ghost" disabled={pubBusy} onClick={() => setUnpubConfirm(false)}>
                          取消
                        </Button>
                      ) : null}
                    </Inline>
                  }
                />
                {/* 公钥正文：不放在 SettingRow 里（没有 label），也不加左边距，
                    与这一组其他行的左边线对齐。 */}
                <pre className="gh-pubkey">{keyText || "读取中…"}</pre>
              </>
            ) : null}
            {/* 提示放在展开块之外：移除公钥成功后面板里的内容没了，
                若把提示留在里面，“已从 GitHub 移除”这句话就永远看不到。 */}
            {copyMsg ? <span className="gh-msg">{copyMsg}</span> : null}
            {pubText ? <pre className="gh-out">{pubText}</pre> : null}
            </SettingsStack>
          </div>
        </Collapse>
      </SettingsSection>
      )}

      {/* 运行环境：保留一个可收起的区，因为它只在排查安装问题时才需要看。 */}
      <SettingsSection
        title="运行环境"
        description="安装是否完整、签名与连网是否就绪。出问题时供排查，平时不用看。"
        surface={envOpen ? "card" : "plain"}
        context={
          <Button variant="secondary" onClick={() => setEnvOpen((v) => !v)}>
            {envOpen ? "收起" : "展开"}
          </Button>
        }
      >
        <Collapse open={envOpen}>
          <div className="gh-flush-tail">
            <SettingsStack gap="md">
              <SettingRow
                label="git"
                truncateText
                control={<StatusText ok={Boolean(tools.git && tools.git.version)} on="可用" off="缺失" />}
                hint={<MonoText title={(tools.git && tools.git.version) || ""}>{(tools.git && tools.git.version) || "缺失"}</MonoText>}
              />
              <SettingRow
                label="签名组件"
                truncateText
                control={<StatusText ok={Boolean(signing && signing.shimPresent && signing.openpgpLibPresent)} on="就绪" off="缺失" />}
                hint={
                  signing && signing.shimPresent && signing.openpgpLibPresent ? (
                    <MonoText title={signing.shimPath || ""}>{signing.backend || "openpgp.js"}</MonoText>
                  ) : (
                    <span className="gh-msg">
                      安装不完整：缺少 {signing && !signing.shimPresent ? "bin/gpg.shim.mjs" : "bin/openpgp.min.mjs"}，请重装 GitHana。
                    </span>
                  )
                }
              />
              <SettingRow
                label="GitHub 通道"
                truncateText
                control={<StatusText ok={Boolean(rest.workerPresent)} on="就绪" off="缺失" />}
                hint={
                  rest.workerPresent ? (
                    <MonoText title={rest.workerPath || ""}>{"node " + (rest.runtimeVersion || "?")}</MonoText>
                  ) : (
                    <span className="gh-msg">安装不完整：缺少 bin/rest.worker.mjs，请重装 GitHana。</span>
                  )
                }
              />
              <SettingRow label="允许访问的域名" control={<MonoText>{(rest.allowedHosts || []).join(" · ") || "—"}</MonoText>} />
              <SettingRow label="数据目录" truncateText control={<MonoText title={status.dataDir || ""}>{status.dataDir || "—"}</MonoText>} />
            </SettingsStack>
          </div>
        </Collapse>
      </SettingsSection>
    </SettingsPage>
  );
}

function Root() {
  // AppUiProvider 跟随宿主主题与 reduced-motion；不提供页边距，页边距由宿主设置容器负责。
  return (
    <AppUiProvider className="gh-root">
      <GitHanaSettings />
    </AppUiProvider>
  );
}

// 页面报到：宿主靠这条消息把 iframe 从「加载中」切到「就绪」。设置页这类表面用的是
// readyOnTimeout=false —— 5 秒内没收到就判失败，界面上就是一句「应用加载失败」。
// @hana/app-sdk/components 的 AppUiProvider 只管主题与 reduced-motion，不负责这次报到，
// 所以必须本页自己喊（与官方脚手架 ui/assets/panel.js 里的 hana.ready() 同理）。
// 不在 App iframe 里（比如直接开文件）时 SDK 会拒绝，忽略即可，不影响页面其余逻辑。
try {
  Promise.resolve(hana.ready()).catch(() => {});
} catch {
  /* 非 App 路由：跳过报到 */
}

const rootElement = document.getElementById("root");
if (rootElement) createRoot(rootElement).render(<Root />);
