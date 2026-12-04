// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * tools/lib/rest.js — GitHub REST 通道（App 侧）。
 *
 * ## 形状
 *
 * 本模块是「调用 REST」的唯一入口，与 exec.js 之于 git 子进程同构。它负责：
 *   · 定位并 spawn REST worker（entries/rest.worker.mjs，随包进 bin/）；
 *   · **显式补 `--allow-net`**（见下）；
 *   · 把一批请求交给 worker、把结果归一成 { ok, status, json, text, error }；
 *   · 统一超时与基础设施错误的可读文案。
 *
 * 语义都在调用方（tools/actions/*.js、lib/oauth.js、lib/gpg-publish.js）：本模块不认识
 * GitHub 的路径与字段，只负责把请求发出去、把响应拿回来。
 *
 * ## 为什么 spawn 时要补 --allow-net
 *
 * AppHost 子进程开了 Node Permission Model（宿主按清单能力给 `--permission` 与
 * `--allow-child-process`），而 Node 26 的 `--permission` 会经 **NODE_OPTIONS 传染给子进程**：
 * 我们 spawn 的 worker 一启动就带着权限模型，进程内 fetch 的 DNS 解析被拒（实测
 * `getaddrinfo ERR_ACCESS_DENIED api.github.com`）。清掉 NODE_OPTIONS 无效——父进程里
 * `--permission` 已生效，旗标随环境传下去是运行时行为。
 *
 * 外部二进制不在 Node 权限模型的账本上，所以能直接联网；我们自己的 node 脚本则必须在
 * spawn 参数里显式开 `--allow-net`。这不是新增清单能力（清单仍只有 `app/process.spawn`），
 * 是运行时层面的旗标。
 *
 * 收窄出站主机在 worker 内做（`--allow-net=<host>` 的语法在 v26.8.1 不生效，实测
 * `--allow-net=api.github.com` 下请求 example.com 仍成功），见 rest.worker.mjs。
 *
 * **`--allow-net` 是有条件的**：它是权限模型下的放行项，单独给会报 `ERR_MISSING_OPTION`
 * （实测：普通 node 进程加 `--allow-net` 直接启动失败）。所以只在 `process.permission` 存在时
 * 才带上它——那个对象只在 `--permission` 生效时才有，正是「本进程在权限模型下」的现成判据。
 * 源码树里跑（无权限模型）不加，装机后跑（AppHost）才加。
 *
 * ## 二进制通道要读本地文件 / 写本地文件，放行项按请求现算
 *
 * worker 是我们 spawn 的，所以宿主的许可根不约束它——但那不等于它能自由读写：权限模型下没放行的
 * 路径一样读不到。所以 spawn 之前扫一遍本批请求里点名的路径（`file` 是读、`toFile` 是写），
 * 按**目录**补 `--allow-fs-read=<dir>` / `--allow-fs-write=<dir>`。
 *
 * 放行粒度是目录而不是文件：node 的这两个旗标只收目录（给文件路径不生效）。于是「传 / 收哪个
 * 文件」这件事只有调用方说了算，我们只是把它指名的那个目录开一道门——不猜、不扩大（不会去放行
 * 盘根）。同一批里要读写的路径各自成项，重复目录只补一次。
 *
 * 这两个旗标与 `--allow-net` 一样，**只在权限模型下合法**（单独给报 `ERR_MISSING_OPTION`），
 * 所以与它同进同退，不由本次请求是否含路径决定。
 *
 * 令牌不经这条路径：worker 的 stdin 里有 token，而 argv 里只有本地目录（可能出现在进程列表里，
 * 但那不是秘密——它是调用方自己给的文件路径）。
 *
 * ## 批内默认串行，只有调用方点名才并发
 *
 * 一批请求在 worker 里是顺序执行的。默认不并发不是懒：同一批里常有顺序依赖（先评论再改状态
 * 那类组合），并行会让它们同时抵达，副作用顺序就不再是调用方写下的那个。所以并发是
 * **调用方的显式声明**：`callRest(requests, { concurrency: 4 })`，只给确实互不依赖的批
 * （典型是「读 ref + 上传 N 个互不相干的 blob」）。不给就是 1，行为与以前一致。
 *
 * 为什么要这个旋钮：批内串行意味着 N 个文件就是 N 次串行往返（本机 1.1–1.3 秒/跳），
 * 十个文件的提交光上传 blob 就要十来秒。给 4 并发之后，十个文件约 3 轮就能传完。
 *
 * ## 常驻 worker（纯 JSON 批）与按批 spawn（带文件批）
 *
 * worker 是无状态 HTTP 执行体，但它守着一条到 GitHub 的 TLS 连接。一次工具调用往往含好几跳
 * 请求（API 提交：ref → blob → tree → commit → 移 ref → 读回验证），而每跳一次 spawn 就重做
 * 一次握手：本机实测冷启动 2.5–7.2 秒/跳，常驻后同一主机 1.1–1.3 秒/跳。这些跳叠起来正好
 * 把宿主给一次工具回调的 30 秒撞穿，所以**纯 JSON 的批走一个常驻进程**（惰性起、空闲 2 分钟收、
 * 崩溃即弃）。
 *
 * 带 `file` / `toFile` 的批仍按批 spawn：本地目录放行是 spawn 时按批算的，进程起来后不再变。
 * 这类批是发布资产上传/下载这种低频动作，不是一次调用里的多跳链，多一次握手可以接受。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { entryCandidates } from "./entry-paths.js";
import { trackChildProcess } from "./exec.js";
import { getToolSecretToken } from "./context.js";

/** worker 单次调用的缺省超时（秒）：一次工具调用可能含多个请求，留出余量。 */
export const DEFAULT_REST_TIMEOUT_SEC = 60;

/**
 * 给 OAuth 端点的固定占位令牌。
 *
 * `github.com/login/*` 两个端点不校验 Authorization，但对空值的响应形态不一致；给一个非空
 * 常量让请求走通。它是常量、不是凭据，所以「真令牌送到非 API 端点」这个风险仍然被挡住。
 */
export const INERT_REST_TOKEN = "hana-githana-rest-placeholder";

/** worker 的候选位置：交付树（bin/）优先，源码树（entries/）兜底。 */
function workerCandidates() {
  return entryCandidates("rest.worker.mjs");
}

/** 定位 worker 文件；找不到返回 null（调用方给可读错误，不抛裸异常）。 */
export function resolveRestWorker() {
  for (const p of workerCandidates()) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* 许可根外或路径不可读：试下一个候选 */
    }
  }
  return null;
}

/** 归一化超时（秒）：非法/缺省回落 DEFAULT_REST_TIMEOUT_SEC，下限 1 秒。 */
function normalizeTimeoutSec(timeoutSec) {
  if (timeoutSec === undefined || timeoutSec === null || timeoutSec === "") return DEFAULT_REST_TIMEOUT_SEC;
  const n = Number(timeoutSec);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_REST_TIMEOUT_SEC;
  return Math.max(1, Math.floor(n));
}

/**
 * 批内并发度：缺省 1（顺序执行），上限 8。
 *
 * 串行是默认值，因为同一批里常有顺序依赖（见文件头注）；并发必须由调用方点名。
 * 上限 8 是防打爆 GitHub 的二级限流：再多也就多几个并发连接，收益反而变小。
 */
function normalizeConcurrency(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 1) return 1;
  return Math.min(Math.floor(n), 8);
}

/** 单条结果的缺省形状（worker 的字段缺失时补空）。 */
function normalizeResult(r, index) {
  const o = r && typeof r === "object" ? r : {};
  return {
    id: o.id === undefined ? index : o.id,
    ok: o.ok === true,
    status: typeof o.status === "number" ? o.status : null,
    json: o.json === undefined ? null : o.json,
    text: typeof o.text === "string" ? o.text : "",
    truncated: o.truncated === true,
    pages: typeof o.pages === "number" ? o.pages : undefined,
    link: o.link || null,
    error: typeof o.error === "string" ? o.error : null,
    // 二进制通道的两组字段：`bytes` 是写盘写进去的字节数（下载侧），`code`/`size` 是失败时的
    // 可判据（file_unreadable / file_too_large / target_exists / target_unwritable…），
    // 调用方据它拼可读文案而不是去解析英文错误串；`sha256` 是上传时顺带算的本地摘要。
    bytes: typeof o.bytes === "number" ? o.bytes : null,
    code: typeof o.code === "string" ? o.code : null,
    size: typeof o.size === "number" ? o.size : null,
    sha256: typeof o.sha256 === "string" ? o.sha256 : null,
  };
}

/**
 * 从一批请求里收集要放行的本地目录。
 *
 * `file` 是**读**（上传时 worker 要读它）、`toFile` 是**写**（下载时 worker 要写它）。
 * 两条都只取所在**目录**：node 的 `--allow-fs-read/write` 只收目录，给文件路径不生效。
 *
 * @param {Array<object>} list 请求数组
 * @returns {{ read: string[], write: string[] }}
 */
function collectFsGrants(list) {
  const read = new Set();
  const write = new Set();
  for (const req of list) {
    if (!req || typeof req !== "object") continue;
    if (typeof req.file === "string" && req.file !== "") {
      const dir = path.dirname(path.resolve(req.file));
      if (dir) read.add(dir);
    }
    if (typeof req.toFile === "string" && req.toFile !== "") {
      const dir = path.dirname(path.resolve(req.toFile));
      if (dir) write.add(dir);
    }
  }
  return { read: [...read], write: [...write] };
}

/**
 * 常驻 worker：只跑纯 JSON 请求的批（没有 file / toFile）。
 *
 * 为什么要有它：一次 API 提交是「ref → blob → tree → commit → 移 ref → 读回验证」好几跳，
 * 而每跳都是一次 callRest。若每次都新起一个进程，每跳就要重做一次 TCP + TLS 握手（本机实测
 * 冷启动 2.5–7.2 秒，常驻后同一主机 1.1–1.3 秒）；五、六跳叠起来就是 30 秒上下，正好把宿主
 * 给一次工具回调的窗口撞穿。常驻进程让这些请求共用一条连接，跳数不再是时间的主导项。
 *
 * 为什么不是所有请求都走它：二进制通道（file / toFile）的本地目录放行是**spawn 时**按批算的
 * （见 collectFsGrants），而一个进程的放行集在启动后不再变。那类批仍按批 spawn 一次，
 * 代价可以接受：它们是发布资产上传/下载这种低频动作，不是一次工具调用里的多跳链。
 *
 * 生命周期：惰性起、空闲 2 分钟收、崩溃即弃（下一次调用重新起）。所有子进程都登记在 exec.js
 * 的子进程表里，App 卸载/重载时随其它子进程一起收掉。
 */
const STICKY_IDLE_MS = 120_000;
let sticky = null;

/** 一批请求里是否点名了本地文件（有就得按批 spawn，不能进常驻进程）。 */
function needsFsGrants(list) {
  return list.some(
    (req) => req && typeof req === "object" && (
      (typeof req.file === "string" && req.file !== "") ||
      (typeof req.toFile === "string" && req.toFile !== "")
    ),
  );
}

/** spawn 的 node 旗标（放行项）。`--serve` 不在这里：它必须在脚本路径之后，否则 node 把它当自己的选项。 */
function workerArgs({ grants }) {
  const args = [];
  // `--allow-net` 是本模块存在的理由（见文件头注）：不补它，worker 里的 fetch 会被
  // Node 权限模型拒在 DNS 那一步。但它只在权限模型下合法，所以按 process.permission 判。
  if (process.permission) {
    args.push("--allow-net");
    // 二进制通道的读写放行：按本批请求点名的路径补对应目录（见 collectFsGrants 与文件头注）。
    // 与 --allow-net 同门槛——这三个都是权限模型下的放行项，无权限模型时给了会启动失败。
    const read = grants ? grants.read : [];
    const write = grants ? grants.write : [];
    for (const dir of read) args.push("--allow-fs-read=" + dir);
    for (const dir of write) args.push("--allow-fs-write=" + dir);
  }
  return args;
}

/** 起一个 worker 进程（调用方负责登记子进程表与接流）。 */
function spawnWorker({ serve, grants, worker }) {
  // `--serve` 放在脚本路径**之后**：放在前面 node 会把它当成自己的选项（实测 `bad option: --serve`）。
  const args = workerArgs({ grants });
  args.push(worker);
  if (serve) args.push("--serve");
  return spawn(process.execPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // NODE_NO_WARNINGS：抑制子进程的 PERM0002 / ExperimentalWarning 噪声
    // （worker 的 stdout 只走协议，stderr 只作诊断，噪声不参与解析，但没必要留）。
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
}

/**
 * 把一条 worker 回执行归一成 callRest 的形状。
 * 行不是 JSON 或带 fatal 时返回 ok=false 的基础设施错误。
 */
function parseWorkerLine(text) {
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* 走下方非法输出分支 */
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, results: [], message: "REST worker output is not JSON: " + text.slice(0, 400) };
  }
  if (parsed.fatal) {
    return { ok: false, results: [], message: "REST worker failed: " + String(parsed.fatal) };
  }
  const results = Array.isArray(parsed.results) ? parsed.results.map(normalizeResult) : [];
  return { ok: true, results, message: null };
}

/**
 * 回执里是否有「连接层失败」（没有 HTTP 状态）：有就说明这条 worker 的连接可能脏了。
 *
 * 为什么必须换掉：常驻进程会一直用同一个池。一旦池里是坏连接，**后续每一次调用都会继续失败**
 * （实测连累四次），而 spawn-per-call 时下一条就自动新鲜了。不能把退步留在那里。
 */
function hasTransportFailure(res) {
  return Boolean(res && Array.isArray(res.results) && res.results.some((r) => !r.ok && r.status === null));
}

/** 把一条 worker 标记为要换：手上还有请求就等它排空再换，不把它们当牺牲品。 */
function recycleSticky(entry) {
  if (entry.pending.length > 0) {
    entry.recycleWhenIdle = true;
    return;
  }
  if (sticky === entry) sticky = null;
  if (entry.timer) clearTimeout(entry.timer);
  try {
    entry.child.kill();
  } catch {
    /* 已退出 */
  }
  try {
    entry.untrack();
  } catch {
    /* 已注销 */
  }
}

/** 把一个常驻 worker 判死：拒绝所有在途请求、清掉登记、杀掉进程。 */
function failSticky(entry, message) {
  if (sticky === entry) sticky = null;
  if (entry.timer) clearTimeout(entry.timer);
  const waiting = entry.pending.splice(0, entry.pending.length);
  for (const item of waiting) {
    if (item.timer) clearTimeout(item.timer);
    item.resolve({ ok: false, results: [], message });
  }
  try {
    entry.child.kill();
  } catch {
    /* 已退出 */
  }
  try {
    entry.untrack();
  } catch {
    /* 已注销 */
  }
}

/** 空闲回收：每次都从“最后一次用完”重新计时，而不是从 spawn 起算（否则一次长活就永不回收）。 */
function scheduleIdle(entry) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    if (sticky !== entry) return;
    // 还有在途请求，或者刚用过：重新计时，别把正忙的 worker 拍死。
    if (entry.pending.length > 0 || Date.now() - (entry.lastUsed || 0) < STICKY_IDLE_MS) {
      scheduleIdle(entry);
      return;
    }
    sticky = null;
    try {
      entry.child.kill();
    } catch {
      /* 已退出 */
    }
    try {
      entry.untrack();
    } catch {
      /* 已注销 */
    }
  }, STICKY_IDLE_MS);
  entry.timer.unref?.();
}

/** 惰性起常驻 worker（已在就复用）。起不来返回 null，调用方回可读错误。 */
function ensureSticky() {
  if (sticky) return sticky;
  const worker = resolveRestWorker();
  if (!worker) return null;
  let child = null;
  try {
    child = spawnWorker({ serve: true, grants: null, worker });
  } catch {
    return null;
  }
  const entry = { child, pending: [], buf: "", timer: null, untrack: null, lastUsed: Date.now() };
  sticky = entry;
  entry.untrack = trackChildProcess(child);

  child.stdout.on("data", (d) => {
    entry.buf += d.toString("utf8");
    for (;;) {
      const nl = entry.buf.indexOf("\n");
      if (nl < 0) break;
      const line = entry.buf.slice(0, nl).trim();
      entry.buf = entry.buf.slice(nl + 1);
      if (!line) continue;
      const item = entry.pending.shift();
      if (!item) continue;
      entry.lastUsed = Date.now();
      if (item.timer) clearTimeout(item.timer);
      const res = parseWorkerLine(line);
      item.resolve(res);
      // 连接层失败 → 这条 worker 的连接不可信，交回结果后换掉。
      // 排空了才换：手上还排着的请求不该因为前一条的失败一起牺牲。
      if (hasTransportFailure(res) || (entry.recycleWhenIdle && entry.pending.length === 0)) {
        recycleSticky(entry);
      }
    }
  });
  // stderr 只作诊断：留最后几行，出基础设施错误时拼进文案。
  child.stderr.on("data", (d) => {
    entry.stderr = (entry.stderr || "") + d.toString("utf8");
    if (entry.stderr.length > 64 * 1024) entry.stderr = entry.stderr.slice(-64 * 1024);
  });
  child.on("error", (e) => {
    failSticky(entry, "failed to start the REST worker: " + String((e && e.message) || e));
  });
  child.on("close", () => {
    if (sticky !== entry) return;
    const diag = String(entry.stderr || "").trim().split("\n").slice(-3).join("\n");
    failSticky(
      entry,
      "the REST worker exited before answering (exit " + String(child.exitCode) + ")" + (diag ? ":\n" + diag : "."),
    );
  });
  // stdin 关掉时 worker 自己退；进程异常退出由 close 兜。
  child.stdin.on("error", () => {
    /* 进程已死：close 会统一收尾 */
  });
  // 空闲回收：不留一个永远挂着的子进程（它没有要保的状态，只是省握手）。
  scheduleIdle(entry);
  return entry;
}

/** 在常驻 worker 上跑一批请求（一条 NDJSON 一行回执，按发送顺序配对）。 */
async function callRestSticky(payload, sec) {
  const entry = ensureSticky();
  if (!entry) {
    return {
      ok: false,
      results: [],
      message:
        "REST worker could not be started (bin/rest.worker.mjs missing, or the spawn failed): the installation is incomplete or its layout is not what was expected — reinstall this App.",
    };
  }
  return new Promise((resolve) => {
    const item = { resolve, timer: null };
    item.timer = setTimeout(() => {
      const at = entry.pending.indexOf(item);
      if (at >= 0) entry.pending.splice(at, 1);
      // 卡住的 worker 不能再用：它可能正挂在那条请求上，后面排队的一起作废，下次调用重起。
      failSticky(
        entry,
        "GitHub REST call timed out (" + sec + "s): aborted. If this is a legitimately long task, raise timeoutSec and retry.",
      );
      resolve({
        ok: false,
        results: [],
        message: "GitHub REST call timed out (" + sec + "s): aborted. If this is a legitimately long task, raise timeoutSec and retry.",
      });
    }, sec * 1000);
    item.timer.unref?.();
    entry.lastUsed = Date.now();
    entry.pending.push(item);
    try {
      entry.child.stdin.write(payload + "\n");
    } catch (e) {
      const message = "failed to send the request to the REST worker: " + String((e && e.message) || e);
      failSticky(entry, message);
      resolve({ ok: false, results: [], message });
    }
  });
}

/**
 * 执行一批 REST 请求。
 *
 * @param {Array<{ id?: string|number, method?: string, url: string, headers?: object,
 *   json?: any, form?: object, body?: string, file?: string, contentType?: string,
 *   maxFileBytes?: number, toFile?: string, overwrite?: boolean,
 *   auth?: boolean, timeoutMs?: number, paginate?: boolean, maxPages?: number }>} requests
 *   `file` 是**二进制请求体**（本地绝对路径，worker 流式读它、原样发出去，带显式
 *   Content-Length）；`toFile` 是**二进制响应体**（本地绝对路径，worker 流式写它，不按 UTF-8
 *   解码）。两者与 json / form / body 互斥，且会触发对相应目录的 spawn 放行（见 collectFsGrants）。
 * @param {{ token?: string, timeoutSec?: number, concurrency?: number }} [options]
 *   token 缺省取进程内缓存（钥匙环信封解密结果）；显式传 "" 表示不带凭据（OAuth 端点的占位值
 *   由调用方传固定常量，不走这里）。
 *   `concurrency` 是**批内**并发度（缺省 1 = 顺序执行，最多 8）。只给确实互不依赖的批用：
 *   同一批里若有「先做 A 再做 B」的顺序依赖，并行会打乱副作用顺序（见文件头注）。
 * @returns {Promise<{ ok: boolean, results: Array<object>, message: string|null }>}
 *   ok=false 时 message 是可读的基础设施错误（worker 缺失/启动失败/超时/输出非法）；
 *   单条请求的失败体现在 results[i].ok / .status / .error，不影响 ok。
 */
export async function callRest(requests, opts = {}) {
  const first = await callRestOnce(requests, opts);
  const list = Array.isArray(requests) ? requests : [];
  const failed = [];
  if (first && Array.isArray(first.results)) {
    first.results.forEach((r, i) => {
      if (r && r.status === 401) failed.push(i);
    });
  }
  // 401 且用的是本进程的用户令牌：先强制刷新一次再重放。本地过期判定可能因为时钟偏差/
  // 服务端撤销而不准，以服务端为准才是准的。显式传 token（例如 installation token）不重试。
  if (opts.token !== undefined || opts.authRetried || failed.length === 0) return first;
  try {
    const { ensureFresh } = await import("../../lib/oauth.js");
    const r = await ensureFresh({ force: true });
    if (!r || r.refreshed !== true) return first;
  } catch {
    return first;
  }
  // 只重放 401 的那几条：批量里已经成功的请求再发一遍会造成重复副作用
  // （典型是 issue close 这种先评论、再改状态的组合）。
  const retry = await callRestOnce(
    failed.map((i) => list[i]),
    { ...opts, authRetried: true },
  );
  if (!retry || !Array.isArray(retry.results)) return first;
  const merged = first.results.slice();
  failed.forEach((idx, k) => {
    const got = retry.results[k];
    if (!got) return;
    // 重试批里的 id 是批次内位置，这里要还原成调用方那条请求的 id，调用方才能对上号。
    const wanted = list[idx] && list[idx].id !== undefined ? list[idx].id : idx;
    merged[idx] = { ...got, id: wanted };
  });
  return { ok: first.ok && retry.ok !== false, results: merged, message: first.message || retry.message || null };
}

async function callRestOnce(requests, { token, timeoutSec, concurrency } = {}) {
  const list = Array.isArray(requests) ? requests : [];
  if (list.length === 0) return { ok: true, results: [], message: null };

  const effToken = token === undefined ? String(getToolSecretToken() || "") : String(token || "");
  const sec = normalizeTimeoutSec(timeoutSec);
  const payload = JSON.stringify({ token: effToken, requests: list, concurrency: normalizeConcurrency(concurrency) });

  // 纯 JSON 的批走常驻 worker（省掉每跳一次 TLS 握手，见文件头注）；
  // 带 file / toFile 的批必须按批 spawn（放行集在 spawn 时定下）。
  if (!needsFsGrants(list)) return callRestSticky(payload, sec);

  const worker = resolveRestWorker();
  if (!worker) {
    return {
      ok: false,
      results: [],
      message:
        "REST worker missing (bin/rest.worker.mjs not found): the installation is incomplete or its layout is not what was expected — reinstall this App.",
    };
  }

  return new Promise((resolve) => {
    let child = null;
    let settled = false;
    let out = "";
    let err = "";
    let timedOut = false;
    const OUT_LIMIT = 4 * 1024 * 1024;
    const ERR_LIMIT = 64 * 1024;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    let timer = setTimeout(() => {
      timedOut = true;
      try {
        child && child.kill();
      } catch {
        /* 已退出 */
      }
    }, sec * 1000);
    timer.unref?.();

    try {
      child = spawnWorker({ serve: false, grants: collectFsGrants(list), worker });
    } catch (e) {
      finish({
        ok: false,
        results: [],
        message: "failed to start the REST worker: " + String((e && e.message) || e),
      });
      return;
    }
    // 登记到 exec.js 的子进程表：App 卸载 / 重载时随其它子进程一起收掉，
    // 不让 worker 成了孤儿还在往磁盘里写（与 clone 同一个理由）。
    const untrack = trackChildProcess(child);

    child.stdout.on("data", (d) => {
      if (out.length < OUT_LIMIT) out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (err.length < ERR_LIMIT) err += d.toString("utf8");
    });

    child.on("error", (e) => {
      untrack();
      finish({
        ok: false,
        results: [],
        message: "failed to start the REST worker: " + String((e && e.message) || e),
      });
    });

    child.on("close", (code) => {
      untrack();
      if (timedOut) {
        finish({
          ok: false,
          results: [],
          message:
            "GitHub REST call timed out (" + sec + "s): aborted. If this is a legitimately long task, raise timeoutSec and retry.",
        });
        return;
      }
      const text = out.trim();
      if (!text) {
        const diag = err.trim().split("\n").slice(-4).join("\n");
        finish({
          ok: false,
          results: [],
          message:
            "REST worker produced no output (exit " + code + ")" + (diag ? ":\n" + diag : "."),
        });
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* 走下方非法输出分支 */
      }
      if (!parsed || typeof parsed !== "object") {
        finish({
          ok: false,
          results: [],
          message: "REST worker output is not JSON: " + text.slice(0, 400),
        });
        return;
      }
      if (parsed.fatal) {
        finish({ ok: false, results: [], message: "REST worker failed: " + String(parsed.fatal) });
        return;
      }
      const results = Array.isArray(parsed.results) ? parsed.results.map(normalizeResult) : [];
      finish({ ok: true, results, message: null });
    });

    try {
      child.stdin.end(payload);
    } catch {
      /* stdin 已关闭（进程快速退出），忽略 */
    }
  });
}

// ───────────────────────────── 便捷封装 ─────────────────────────────

/**
 * 由 repo（owner/repo）与路径片段拼 REST 地址。
 *
 * 空 path 拼的是**仓库本体** `/repos/o/r`（末尾不带斜杠）：`/repos/o/r/` 在 GitHub 上
 * 是 404，而“取仓库本体”在多个动词里都是第一步。
 */
export function apiUrl(repo, pathAndQuery) {
  const p = String(pathAndQuery || "");
  if (!p) return "https://api.github.com/repos/" + repo;
  const suffix = p.startsWith("/") ? p : "/" + p;
  return "https://api.github.com/repos/" + repo + suffix;
}

/** 由路径片段拼 api.github.com 地址（账号级端点，如 /user/gpg_keys）。 */
export function apiRoot(pathAndQuery) {
  const p = String(pathAndQuery || "");
  return "https://api.github.com" + (p.startsWith("/") ? p : "/" + p);
}

/** github.com 的 OAuth 端点地址（device flow 用，不是 api.github.com）。 */
export function webUrl(pathAndQuery) {
  const p = String(pathAndQuery || "");
  return "https://github.com" + (p.startsWith("/") ? p : "/" + p);
}

/**
 * uploads.github.com 的地址（发布资产上传端点）。
 *
 * GitHub 把资产上传单独摆在 uploads 域上，与 api.github.com 同凭据但不同主机——所以它既是一条
 * 独立的 URL 拼法，也是 worker 出站白名单里单独的一格。
 */
export function uploadsUrl(pathAndQuery) {
  const p = String(pathAndQuery || "");
  return "https://uploads.github.com" + (p.startsWith("/") ? p : "/" + p);
}

/** 单请求的便捷入口：返回归一化结果（失败时 ok=false 且带 error/status）。 */
export async function request(one, options) {
  const r = await callRest([one], options);
  // 基础设施失败的形状与 normalizeResult 对齐（含二进制通道的 bytes / code / size），
  // 这样调用方不必为「失败来自 worker 还是来自 GitHub」写两套取值。
  if (!r.ok) {
    return { ok: false, status: null, json: null, text: "", error: r.message, bytes: null, code: null, size: null };
  }
  return r.results[0] || { ok: false, status: null, json: null, text: "", error: "no result", bytes: null, code: null, size: null };
}

/**
 * 从 REST 结果里取可读错误原文。
 * GitHub 的 4xx 响应体是 `{ message, errors: [...] }`，优先取它；否则取文本首行。
 */
export function errorDetail(result) {
  const data = result && result.json;
  if (data && typeof data === "object" && data.message) {
    const errs = Array.isArray(data.errors) ? data.errors : [];
    const extra = errs
      .map((e) =>
        e && typeof e === "object"
          ? [e.resource, e.field, e.code, e.message].filter(Boolean).join(" ")
          : String(e || ""),
      )
      .filter(Boolean)
      .join("; ");
    return extra ? String(data.message) + " (" + extra + ")" : String(data.message);
  }
  const first = String((result && result.text) || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)[0];
  return first || (result && result.error) || "unknown error";
}
