// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * tools/actions/git/api-commit.js — 通过 GitHub API 创建提交（bot 身份，GitHub 代签）。
 *
 * 为什么要有这条路：本地 `git commit` 的作者是 gitconfig 里的人，bot 账号没有可上传的
 * 签名公钥；只有「请求认证为 GitHub App / bot」且不带自定义 author/committer/签名的提交，
 * GitHub 才会用 web-flow 密钥代签并标成 Verified（官方文档 Signature verification for bots）。
 * 所以 bot 提交必须走 Git Data API，由 GitHub 生成提交对象。
 *
 * 与本地提交的分工：
 *   - 内容仍然取自本地工作树（或 index）：本模块把变更文件上传成 blob，再拼 tree / commit；
 *   - 本地分支必须与远端 tip 一致（否则拒绝，避免把远端历史覆盖成分叉）；
 *   - 提交成功后把本地分支快进到新提交（fetch + merge --ff-only），工作树内容不变。
 *
 * 不传 author / committer：这是 bot 获得自动签名的前提。用户只以 Co-authored-by trailer
 * 的形式出现在 message 里。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { runCli, runCliToFile, MAX_OUTPUT_BYTES as MAX_CAPTURE_BYTES } from "../../lib/exec.js";
import { callRest } from "../../lib/rest.js";
import { getInstallationToken } from "../../../lib/app-auth.js";

/** 单文件上限（字节）：GitHub blob API 的请求体上限留出 base64 膨胀余量。 */
const MAX_FILE_BYTES = 40 * 1024 * 1024;

/**
 * 收尾两个子任务的硬截止（毫秒，从本次调用开始算）。
 *
 * 宿主只给 30 秒，而且它自己的调度与 RPC 还要吃掉几秒（实测：App 这边算出的 26.0s 已经会
 * 被宿主判超时）。所以“回执能不能发回去”优先于“收尾做没做完”：
 *   - 本地快进允许后补（分支已经在远端了，journal 还在，下一次提交会对账并追平）；
 *   - 读回验证只影响“Verified 这行字”，给略宽一点的截止。
 * 两者都不涉“提交成没成”，所以到点就先回执，把未完成的那步在正文里说清楚。
 */
const SYNC_DEADLINE_MS = 18_000;
const VERIFY_DEADLINE_MS = 22_000;

/**
 * 建提交对象前的闸门（毫秒）：到这里已经花掉这么多，就不建了。
 * 建了提交对象才有“已提交但回执丢了”这种说不清的状态；没建就是干净的“什么都没提交”。
 */
const PRE_COMMIT_GUARD_MS = 20_000;

/** 从 callRest 回执取第一条；失败抛出带 HTTP 状态的可读错误。 */
function firstResult(reply, what) {
  if (!reply.ok) throw new Error(what + " failed: " + (reply.message || "the GitHub request could not be sent"));
  const r = reply.results && reply.results[0];
  if (!r) throw new Error(what + " failed: GitHub returned no result");
  if (!r.ok) {
    const detail =
      r.json && (r.json.message || r.json.error)
        ? String(r.json.message || r.json.error)
        : String(r.text || "").slice(0, 400);
    const err = new Error(what + " failed (HTTP " + r.status + "): " + (detail || "no response body"));
    err.status = r.status;
    throw err;
  }
  return r;
}

/** 仓库名的一段：不能是 . / .. 或纯点。 */
function isRepoNameSegment(part) {
  return Boolean(part) && part !== "." && part !== ".." && !/^\.+$/.test(part);
}

/** `owner/name`、`git@github.com:owner/name.git` 或 GitHub URL → { owner, repo }。导出供自检脚本验证。 */
export function parseRepo(value) {
  const s = String(value || "").trim();
  if (!s) throw new Error("the repository is empty.");
  // scp 形式（origin 最常见）先拆，URL 解析吃不下它。
  const scp = /^(?:[^@/\s]+@)?github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(s);
  if (scp && isRepoNameSegment(scp[1]) && isRepoNameSegment(scp[2])) {
    return { owner: scp[1], repo: scp[2].replace(/\.git$/i, "") };
  }
  try {
    const u = new URL(s.includes("://") ? s : "https://" + s);
    if (/^(www\.)?github\.com$/i.test(u.hostname)) {
      const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/");
      if (parts.length >= 2 && isRepoNameSegment(parts[0]) && isRepoNameSegment(parts[1])) {
        return { owner: parts[0], repo: parts[1].replace(/\.git$/i, "") };
      }
    }
  } catch {
    /* 不是 URL：落到下面的 slug 分支 */
  }
  // 无协议的 `github.com/owner` 不能当 owner/repo：它少了一段，直接点名要怎么写。
  if (/^github\.com\//i.test(s)) {
    throw new Error('the repository "' + s + '" is missing the owner or the protocol: pass owner/name or https://github.com/owner/name.');
  }
  const slug = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(s);
  if (slug && isRepoNameSegment(slug[1]) && isRepoNameSegment(slug[2])) {
    return { owner: slug[1], repo: slug[2].replace(/\.git$/i, "") };
  }
  throw new Error('cannot parse the repository from "' + s + '": pass owner/name or a github.com URL.');
}

/** 从 origin 解析仓库；显式 repo 参数优先。 */
async function resolveRepo(cwd, explicit) {
  if (explicit) return parseRepo(explicit);
  const r = await runCli("git", ["remote", "get-url", "origin"], { cwd });
  if (!r.ok) {
    throw new Error(
      "the repository has no origin remote, so the GitHub API target cannot be determined: " +
        "add one, or pass repo=\"owner/name\" explicitly.",
    );
  }
  return parseRepo(r.stdout);
}

/** 解析 `git diff --name-status -z` 的输出。 */
function parseNameStatus(raw) {
  const parts = String(raw || "").split("\0");
  const out = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i];
    if (!status) {
      i += 1;
      continue;
    }
    const code = status.charAt(0).toUpperCase();
    if (code === "R" || code === "C") {
      const from = parts[i + 1];
      const to = parts[i + 2];
      i += 3;
      // 只有 rename 会让源文件消失；copy 两边都在，多推一个 D 会把源文件删掉。
      if (from && code === "R") out.push({ status: "D", path: from });
      if (to) out.push({ status: to === from ? "M" : "A", path: to });
      continue;
    }
    const file = parts[i + 1];
    i += 2;
    if (file) out.push({ status: code, path: file });
  }
  return out;
}

/** 小并发池：按给定顺序回填结果（用于「开工多个互不依赖的子进程」）。 */
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const at = next;
        next += 1;
        if (at >= items.length) return;
        out[at] = await fn(items[at], at);
      }
    }),
  );
  return out;
}

/**
 * 从 index 批量取内容与 mode（一次 ls-files + 并发 cat-file）。
 *
 * 为什么不读文件系统：App 运行在宿主的权限模型下，只能读 App 自己的目录，用户仓库
 * 不一定在里面（实测读仓库文件会 EACCES）。git 子进程不受这个限制，所以内容一律从
 * index 取——调用前先 `git add` 过 paths，index 就是待提交的内容。
 * 符号链接在 index 里是 mode 120000，blob 内容就是链接目标，不会跟随到仓库外。
 *
 * 为什么一次拿全表：以前逐文件跑 `ls-files -s`，N 个文件就是 2N 个 git 子进程（Windows 上
 * 每个几十到上百毫秒）。八个文件光这一步就要三四秒，而这整条链只有 30 秒。
 */
/** pathspec 按字面量解释（相对 cwd）：用户传进来的路径与 git add 用这个。 */
function literalPath(p) {
  return ":(literal)" + p;
}

/** git 输出的路径总是相对仓库根：读 index、比对工作区用这个。 */
function rootPath(p) {
  return ":(top,literal)" + p;
}

/**
 * 一次读出多个路径在 index 里的 { mode, sha }。
 * `git ls-files -s -z` 每条是 `<mode> <sha> <stage>\t<path>\0`（路径相对仓库根）。
 * @returns {Promise<Map<string, { mode: string, sha: string }>>}
 */
async function readIndexEntries(cwd, rels) {
  const out = new Map();
  if (rels.length === 0) return out;
  const ls = await runCli("git", ["ls-files", "-s", "-z", "--", ...rels.map(rootPath)], { cwd });
  if (!ls.ok) throw new Error("reading the index failed: " + (ls.message || ""));
  for (const rec of String(ls.stdout || "").split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [mode, sha] = rec.slice(0, tab).split(" ");
    const rel = rec.slice(tab + 1);
    if (!mode || !sha || !rel) continue;
    out.set(rel, { mode, sha });
  }
  return out;
}

/**
 * 读一个 blob 的字节（先落临时文件：blob 可能远超捕获上限，直接读进内存既不安全也可能读不全）。
 * 用已有的 .runtime-tmp（与 gpg shim、remote helper 同一落点），不另开目录。
 */
async function readBlobBytes(cwd, sha, dataDir, rel) {
  const tmpDir = path.join(dataDir || cwd, ".runtime-tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpFile = path.join(tmpDir, "blob-" + Date.now() + "-" + Math.random().toString(16).slice(2) + ".bin");
  try {
    const blob = await runCliToFile("git", ["cat-file", "blob", sha], { cwd, file: tmpFile });
    if (!blob.ok) {
      throw new Error(
        "reading blob " + sha.slice(0, 7) + " for " + rel + " failed: " + (blob.message || blob.stderr || ""),
      );
    }
    if (blob.bytes > MAX_FILE_BYTES) {
      throw new Error(
        "file too large for an API commit: " + rel + " (" + blob.bytes + " bytes; limit " + MAX_FILE_BYTES + ").",
      );
    }
    return fs.readFileSync(tmpFile);
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      /* 已经不在了 */
    }
  }
}

/** 单文件入口（保留：外部探针与单文件场景直接用它）。读不到返回 null。 */
export async function readStagedFile(cwd, rel, dataDir) {
  const entries = await readIndexEntries(cwd, [rel]);
  const entry = entries.get(rel);
  if (!entry) return null;
  if (entry.mode === "160000") {
    throw new Error(
      "cannot upload " + rel + " through the API: submodule/gitlink changes are not supported by an API commit.",
    );
  }
  if (/^0+$/.test(entry.sha)) return null; // intent-to-add：内容还没进 index
  return { content: await readBlobBytes(cwd, entry.sha, dataDir, rel), mode: entry.mode };
}

/** 变更集：paths 给定则按工作区相对 HEAD，否则按 index（已暂存）。 */
async function collectChanges(cwd, paths) {
  const args = paths.length
    ? ["diff", "HEAD", "--name-status", "-z", "--", ...paths.map(literalPath)]
    : ["diff", "--cached", "--name-status", "-z"];
  const r = await runCli("git", args, { cwd });
  if (!r.ok) throw new Error("reading local changes failed (git " + args.join(" ") + "):\n" + (r.message || ""));
  // 捕获有上限：截断的输出只是前缀，拿它当变更集会漏文件、甚至报出半个路径。
  if (r.stdoutTruncated) {
    throw new Error(
      "the change list is too large to read safely (git " +
        args.join(" ") +
        " output exceeded the " +
        Math.round(MAX_CAPTURE_BYTES / 1024) +
        " KB capture limit); commit in smaller batches.",
    );
  }

  const changes = parseNameStatus(r.stdout);

  if (paths.length) {
    // paths 模式允许未跟踪文件（git commit <path> 也会收它们），diff HEAD 看不到。
    const u = await runCli("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths.map(literalPath)], { cwd });
    if (!u.ok) throw new Error("reading untracked files failed: " + (u.message || ""));
    if (u.stdoutTruncated) throw new Error("too many untracked files to read safely; commit in smaller batches.");
    for (const p of String(u.stdout || "").split("\0")) {
      if (p && !changes.some((c) => c.path === p)) changes.push({ status: "A", path: p });
    }
  }

  // 去重（同一路径只保留最后一条）
  const seen = new Map();
  for (const c of changes) seen.set(c.path, c);
  return [...seen.values()];
}

/**
 * 分步计时：宿主对一次工具回调只给 30 秒（超过就回 timeout，App 这边还在跑），
 * 所以「这条链花在哪一步」必须能从回执里读出来，而不是靠猜。
 * 只记毫秒数，键是阶段名；失败的调用也带上已走过的阶段。
 */
function makeTimer() {
  const timings = {};
  const t0 = Date.now();
  return {
    timings,
    /** 记一个时长（步与步之间各自量）。 */
    mark(name, ms) {
      timings[name] = ms;
    },
    total() {
      return Date.now() - t0;
    },
  };
}

/** 一行可读的耗时摘要（按耗时降序，只列 >= 200ms 的步）。 */
function timingLine(timings, total) {
  const parts = Object.entries(timings || {})
    .filter(([, ms]) => typeof ms === "number" && ms >= 200)
    .sort((a, b) => b[1] - a[1])
    .map(([k, ms]) => k + " " + (ms / 1000).toFixed(1) + "s");
  const head = "timing: " + (total / 1000).toFixed(1) + "s total";
  return parts.length ? head + " (" + parts.join(" · ") + ")" : head;
}

/**
 * ── 提交日志（commit journal）──
 *
 * 为什么需要：宿主对一次工具回调只给 30 秒。超过就回 `callback.tools.execute timed out`，
 * 而 **App 这边并没有停**：它可能继续把提交对象建完、把分支移过去。于是调用方看到的是
 * “不知道成没成”，而真相只能从远端读回来。
 *
 * 光在失败分支里探一次不够——宿主超时时根本走不到我们的失败分支（回调已结束）。所以把
 * “我建了这个提交、它该把分支从 parent 移到 new”落成一条盘上记录：下一次调用看到分支
 * 不在本地 HEAD 上时，先拿它对账，就能把“已提交但回执丢了”与“什么都没提交”区分开。
 *
 * 只记坐标（repo / branch / parent / new），不记内容、不记令牌。写入时机是提交对象建完、
 * 移分支之前；分支移成功就删掉。残留的记录是“上次没走完”的证据，不是垃圾。
 */
const JOURNAL_DIR = "commit-journal";

/** 一条日志的文件路径（repo+branch 的稳定指纹）；dataDir 不可用时返回 null（不落盘）。 */
export function journalFile(dataDir, repoLabel, branch) {
  if (!dataDir) return null;
  const key = createHash("sha1").update(repoLabel + "@" + branch).digest("hex").slice(0, 16);
  return path.join(dataDir, JOURNAL_DIR, key + ".json");
}

/** 写一条日志（失败不影响提交：它只是对账用的旁证）。 */
function writeJournal(dataDir, entry) {
  const file = journalFile(dataDir, entry.repo, entry.branch);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(entry, null, 2) + "\n", "utf8");
  } catch {
    /* 落不下盘就不落：对账退化成“只能当场探一次” */
  }
}

/** 读一条日志；没有或读不动返回 null。 */
function readJournal(dataDir, repoLabel, branch) {
  const file = journalFile(dataDir, repoLabel, branch);
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

/** 删掉日志（分支已移成功，或记录已过时）。 */
function clearJournal(dataDir, repoLabel, branch) {
  const file = journalFile(dataDir, repoLabel, branch);
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch {
    /* 已经不在了 */
  }
}

/**
 * 对账：上一次（或本次）建的提交到底落到分支上没有？
 *
 * @returns {Promise<{ landed: boolean|null, hash: string|null, note: string|null }>}
 *   landed=true  → 分支 tip 就是那条提交；hash 是它的 sha。
 *   landed=false → 分支 tip 还在 parent（提交对象可能建了，但分支没动）。
 *   landed=null  → 分支已被别的提交推动，对不上号。
 */
export async function reconcile(dataDir, { repoLabel, branch, parentSha, remoteSha, apiBase, token }) {
  const journal = readJournal(dataDir, repoLabel, branch);
  if (!journal) {
    return {
      landed: false,
      hash: null,
      note:
        "nothing was recorded for this branch: either the commit never got as far as creating a commit object, " +
        "or it went through the local channel.",
    };
  }
  if (journal.parentSha && parentSha && journal.parentSha !== parentSha) {
    // 记录不是基于当前 HEAD 的（上一轮早已过去）：它对不上本次，也说明不了本次。
    clearJournal(dataDir, repoLabel, branch);
    return { landed: null, hash: null, note: "a stale record from an earlier commit was discarded; it did not match this HEAD." };
  }
  if (journal.newSha && remoteSha && journal.newSha === remoteSha) {
    clearJournal(dataDir, repoLabel, branch);
    return {
      landed: true,
      hash: journal.newSha,
      note:
        "the branch tip is exactly the commit that was created" +
        (journal.subject ? " (\"" + journal.subject + "\")" : "") +
        ", so that commit did land — only the receipt was lost.",
    };
  }
  // GraphQL 快路径：建提交与移分支是**同一笔**，所以调用前还不知 oid。
  // 这时只能从远端反推：把 tip 提交的父链读回来，看它是不是挂在我们的 parent 上。
  if (!journal.newSha && remoteSha && journal.parentSha && remoteSha !== journal.parentSha) {
    const parents = await readCommitParents(apiBase, remoteSha, token);
    if (parents && parents.includes(journal.parentSha)) {
      return {
        landed: true,
        hash: remoteSha,
        note:
          "the branch tip (" + String(remoteSha).slice(0, 7) + ") is a child of the commit this HEAD was on" +
          (journal.subject ? " (\"" + journal.subject + "\")" : "") +
          ", so that commit did land — only the receipt was lost.",
      };
    }
    return {
      landed: null,
      hash: null,
      note:
        "the branch has moved to " + String(remoteSha).slice(0, 7) + " but it does not descend from this HEAD: the outcome cannot be decided from here.",
    };
  }
  if (journal.parentSha && remoteSha && journal.parentSha === remoteSha) {
    return {
      landed: false,
      hash: null,
      note:
        "the branch tip is still the parent commit (" + String(journal.parentSha).slice(0, 7) + "): the commit object exists but the branch was not moved, so nothing was committed.",
    };
  }
  return {
    landed: null,
    hash: null,
    note: "the branch has moved to " + String(remoteSha || "?").slice(0, 7) + ", which is neither the parent nor the recorded commit: the outcome cannot be decided from here.",
  };
}

/** 读一个提交的父 sha 列表；读不到返回 null（对账用，不抛）。 */
async function readCommitParents(apiBase, sha, token) {
  if (!apiBase || !sha) return null;
  const r = await callRest([{ method: "GET", url: apiBase + "/git/commits/" + encodeURIComponent(sha) }], { token });
  const first = r.ok ? r.results[0] : null;
  if (!first || !first.ok || !first.json || !Array.isArray(first.json.parents)) return null;
  return first.json.parents.map((p) => String(p && p.sha ? p.sha : p));
}

/** 读远端分支 tip；读不到返回 { sha: null, error }（不抛，调用方拼文案）。 */
async function readRemoteTip(apiBase, branchPath, token) {
  const r = await callRest([{ method: "GET", url: apiBase + "/git/ref/heads/" + branchPath }], { token });
  if (!r.ok) return { sha: null, error: r.message || "the REST call failed" };
  const first = r.results[0];
  if (!first || !first.ok) {
    const detail = first && first.json && first.json.message ? String(first.json.message) : String((first && first.text) || "").slice(0, 200);
    return { sha: null, error: "HTTP " + (first ? first.status : "?") + ": " + (detail || "no response body") };
  }
  const sha = first.json && first.json.object && first.json.object.sha ? String(first.json.object.sha) : null;
  return { sha, error: sha ? null : "GitHub returned no ref sha" };
}

/**
 * 本地快进到远端新提交（fetch + merge --ff-only）。
 * 与「读回验证状态」互不依赖，调用方把它们并发跑。
 */
async function syncLocal(cwd, targetBranch, sameAsOrigin, repoLabel) {
  if (!sameAsOrigin) {
    return {
      synced: false,
      syncNote:
        "the commit went to " +
        repoLabel +
        ", which is not this clone's origin, so the local branch was not fast-forwarded.",
      timings: {},
    };
  }
  const tFetch = Date.now();
  const fetchR = await runCli("git", ["fetch", "origin", targetBranch], { cwd, timeoutSec: 120 });
  const timings = { localFetch: Date.now() - tFetch };
  if (!fetchR.ok) {
    return {
      synced: false,
      syncNote:
        "git fetch origin " + targetBranch + " failed: " + String(fetchR.stderr || fetchR.message || "").split("\n")[0],
      timings,
    };
  }
  // 快进只能移动「当前 checkout 的分支」；在 main 上提交到 feature 时 merge 会把 main 带走。
  const cur = await runCli("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
  const onTarget = cur.ok && String(cur.stdout || "").trim() === targetBranch;
  if (!onTarget) {
    return {
      synced: false,
      syncNote:
        "the commit is on " +
        repoLabel +
        "@" +
        targetBranch +
        ", but the checked-out branch is " +
        (cur.ok ? String(cur.stdout || "").trim() : "unknown") +
        "; fetched without moving any local branch.",
      timings,
    };
  }
  const tMerge = Date.now();
  const mergeR = await runCli("git", ["merge", "--ff-only", "FETCH_HEAD"], { cwd });
  timings.localMerge = Date.now() - tMerge;
  if (mergeR.ok) return { synced: true, syncNote: null, timings };

  // 快进失败但确实是同一条历史（HEAD 是新的祖先）：典型场景是「提交内容还在工作区里」——
  // 上一次调用超时后分支已经在远端了，而本地那个文件还带着刚提交的修改，merge 会拒掉。
  // 这时用 `reset --soft` 只把分支指针移过去：索引与工作区一概不碰，未提交的改动原样保留，
  // 而本次提交涉及的那些路径本来就等于新提交的内容。
  const ancestor = await runCli("git", ["merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD"], { cwd });
  if (ancestor.ok) {
    const soft = await runCli("git", ["reset", "--soft", "FETCH_HEAD"], { cwd });
    if (soft.ok) {
      return {
        synced: true,
        syncNote:
          "the local branch was moved to the new commit without touching the working tree " +
          "(the fast-forward merge was refused because the committed files are still modified locally; your uncommitted changes are intact)",
        timings,
      };
    }
  }

  return {
    synced: false,
    syncNote: "fetched, but the local fast-forward failed: " + String(mergeR.stderr || mergeR.message || "").split("\n")[0],
    timings,
  };
}

/**
 * 单请求超时（毫秒）：底 15 秒，大文件按体积放宽（每 MB 再给 3 秒）。
 *
 * 为什么要单给：worker 的缺省是 30 秒。实测有过一批 6 个 blob 卡了 26–31 秒的时侯
 * （同一个 worker 闲几分钟后再用就卡，换一条新连接就回到 2 秒）——一个卡住的请求能把
 * 整条链拖过了窗口。给它一个比窗口短得多的上限，卡住时宁可早死也不把 30 秒耗光。
 */
const BLOB_TIMEOUT_FLOOR_MS = 15_000;

/**
 * GraphQL 快路径允许的内联内容总量（字节）。
 *
 * `createCommitOnBranch` 把文件内容放在 mutation 里（base64），所以受 GraphQL 请求体大小限制。
 * 超过这个体量就回落到 Git Data API（blob 单独上传，不受同一个上限约束）。
 * 500KB 已经比绝大多数提交大得多，而它换来的是四个阶段合成一跳。
 */
const GRAPHQL_MAX_BYTES = 500 * 1024;

/** 单请求超时的体积换算。导出供自检脚本验证。 */
export function blobTimeoutMs(bytes) {
  const mb = Math.ceil(Number(bytes || 0) / (1024 * 1024));
  return Math.max(BLOB_TIMEOUT_FLOOR_MS, mb * 3000);
}

/**
 * 能不能走 GraphQL 快路径：内容能内联（体积上限），且文件模式能表达。
 *
 * `FileAddition` 只带 path + contents——没有 mode。只要有一个非 100644（可执行位 100755、
 * 符号链接 120000），就不能走它：否则模式会被默默降成普通文件。导出供自检脚本验证。
 */
export function canUseGraphqlCommit(uploadable) {
  const bytes = uploadable.reduce((n, f) => n + f.content.length, 0);
  if (!uploadable.every((f) => f.mode === "100644")) return false;
  return bytes === 0 || bytes <= GRAPHQL_MAX_BYTES;
}

/**
 * 用 API 创建一次提交。
 *
 * @param {object} args
 * @param {string} args.cwd
 * @param {string} args.message 已组装好的 message（含 Co-authored-by trailer）
 * @param {string[]} args.paths 相对 cwd 的路径；空数组 = 已暂存内容
 * @param {string} [args.repo] owner/name；缺省从 origin 解析
 * @param {string} [args.branch] 目标分支；缺省当前分支
 * @param {string} args.dataDir App 数据目录（读签发服务地址与 secret）
 * @param {(line: string) => void} [args.log] App 日志出口（宿主超时时回执到不了调用方，日志是唯一现场）
 * @returns {Promise<{
 *   outcome: "committed" | "previous-commit-landed",
 *   hash: string, branch: string, owner: string, repo: string, files: string[],
 *   verified: boolean|null, synced: boolean, syncNote: string|null,
 *   timings: object, elapsedMs: number, timingLine: string
 * }>}
 *   `outcome` 是“到底提交了没有”的结论：`committed` = 本次建的提交已在分支上；
 *   `previous-commit-landed` = 本次没建新提交，因为上一次（回执丢了的那次）其实已经落了。
 */
export async function runApiCommit({ cwd, message, paths, repo, branch, dataDir, log }) {
  const timer = makeTimer();
  /** 慢提交的耗时只在这里留一份：宿主超时时回执根本到不了调用方，日志是唯一的现场。 */
  const note = (line) => {
    try {
      if (typeof log === "function") log(line);
    } catch {
      /* 日志失败无所谓 */
    }
  };
  const { owner, repo: name } = await resolveRepo(cwd, repo);
  const repoLabel = owner + "/" + name;

  // 本地快进只能快进到本 clone 的 origin：显式指定了另一个仓库（例如 fork）时，
  // fetch origin 取到的是上游，跟这次提交无关。只有能明确解析出 origin 且与目标不同
  // 才判定为「另一个仓库」；解析不出（自定义 remote helper）就照常尝试。
  let sameAsOrigin = true;
  try {
    const o = await resolveRepo(cwd, undefined);
    if (o && o.owner && o.name) {
      sameAsOrigin = String(o.owner + "/" + o.name).toLowerCase() === repoLabel.toLowerCase();
    }
  } catch {
    sameAsOrigin = true;
  }

  const headR = await runCli("git", ["rev-parse", "HEAD"], { cwd });
  if (!headR.ok) {
    throw new Error("an API commit needs an existing HEAD commit (the repository has no commits yet): create the first commit locally and push it.");
  }
  const headSha = headR.stdout.trim();

  let targetBranch = String(branch || "").trim();
  if (!targetBranch) {
    const b = await runCli("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
    targetBranch = b.ok ? b.stdout.trim() : "";
  }
  if (!targetBranch || targetBranch === "HEAD") {
    throw new Error("the current checkout is detached; pass branch explicitly for an API commit.");
  }

  const apiBase = "https://api.github.com/repos/" + owner + "/" + name;
  const branchPath = targetBranch.split("/").map(encodeURIComponent).join("/");

  // 换 installation token 与「把本地变更集读出来」互不依赖，同时开跑：
  // 前者是一次外部往返（签发服务），后者是几个 git 子进程。串着跑白白多花一两秒，
  // 而这个窗口本来就只有 30 秒。
  const tToken = Date.now();
  let tokenMs = 0;
  const tokenPromise = getInstallationToken({ dataDir, owner, repo: name }).then((info) => {
    tokenMs = Date.now() - tToken;
    return info;
  });
  // 本地那一段提前报错时这张 promise 可能没人接：别让它变成未处理的拒绝。
  tokenPromise.catch(() => {});

  // paths 模式先入 index：内容从 index 取（见 readStagedFile），不读文件系统。
  if (paths.length) {
    const addR = await runCli("git", ["add", "--", ...paths.map(literalPath)], { cwd });
    if (!addR.ok) {
      throw new Error("staging the given paths failed (git add):\n" + ((addR.stderr || "") + "\n" + (addR.stdout || "")).trim());
    }
  }

  const changes = await collectChanges(cwd, paths);
  if (changes.length === 0) {
    throw new Error("nothing to commit: no staged files and no changes under the given paths.");
  }

  // staged 模式要求 index 与工作树一致：本模块读的是工作区内容，部分暂存会让提交内容和 index 不同。
  // 一次 `git diff --name-only` 拿全部（以前逐文件跑，N 个文件就是 N 个 git 子进程）。
  if (paths.length === 0) {
    const files = changes.filter((c) => c.status !== "D").map((c) => c.path);
    if (files.length > 0) {
      const dirty = await runCli("git", ["diff", "--name-only", "-z", "--", ...files.map(rootPath)], { cwd });
      const first = dirty.ok ? String(dirty.stdout || "").split("\0").find((x) => x) : "";
      if (first) {
        throw new Error(
          "the staged content of " + first + " differs from the working tree. " +
            "Run git add on it (or commit locally) so the API commit can take the exact content you reviewed.",
        );
      }
    }
  }

  // 读 index 里的内容（删除项不需要内容）：一次拿全表的 mode/sha，再并发读 blob。
  // 每个 blob 都要开一个 git 子进程（Windows 上几十到上百毫秒），串行读十个文件就是两三秒；
  // 它们互不依赖，并发开就行。
  const uploadable = [];
  {
    const contentPaths = changes.filter((c) => c.status !== "D").map((c) => c.path);
    const entries = await readIndexEntries(cwd, contentPaths);
    const files = await mapPool(contentPaths, 6, async (rel) => {
      const entry = entries.get(rel);
      if (!entry) throw new Error("cannot read " + rel + " from the index (deleted after the change set was computed?).");
      if (entry.mode === "160000") {
        throw new Error(
          "cannot upload " + rel + " through the API: submodule/gitlink changes are not supported by an API commit.",
        );
      }
      if (/^0+$/.test(entry.sha)) throw new Error("cannot read " + rel + " from the index (intent-to-add only).");
      return { path: rel, mode: entry.mode, content: await readBlobBytes(cwd, entry.sha, dataDir, rel) };
    });
    uploadable.push(...files);
  }

  // 1) 一批发出去：远端 tip + 全部 blob。
  //    两者互不依赖（blob 只认内容），并成一批就是少一次进程往返。
  //    tip 不对时这批 blob 会白传（悬空对象，GitHub 自己回收），代价远小于多一跳。
  const tokenInfo = await tokenPromise;
  timer.mark("token", tokenMs);
  const token = tokenInfo.token;

  timer.mark("prep", Date.now() - tToken);
  note("API commit " + repoLabel + "@" + targetBranch + ": local prep " + timer.timings.prep + "ms");

  // —— 快路径：一次 GraphQL createCommitOnBranch，建提交与移分支在同一笔里 ——
  // 三个前提：内容能内联（体积上限）、文件模式能表达（FileAddition 只带 path + contents）、
  // 以及提交与分支更新不必分两步（GitHub 的 expectedHeadOid 会原子地校验父提交）。
  // 不满足就回落到 Git Data API：那条路能带 mode（可执行位 / 符号链接），但要多四跳。
  const graphqlEligible = canUseGraphqlCommit(uploadable);
  if (graphqlEligible) {
    return await finish(await commitViaGraphql());
  }

  const tRemote = Date.now();
  const batch = [
    { id: "ref", method: "GET", url: apiBase + "/git/ref/heads/" + branchPath, timeoutMs: BLOB_TIMEOUT_FLOOR_MS },
  ];
  uploadable.forEach((f, i) => {
    batch.push({
      id: "blob:" + i,
      method: "POST",
      url: apiBase + "/git/blobs",
      json: { content: f.content.toString("base64"), encoding: "base64" },
      timeoutMs: blobTimeoutMs(f.content.length),
    });
  });
  // 并发 4：这一批里 ref 读与各 blob 上传互不依赖（blob 只认内容）。
  // 串行的话 N 个文件就是 N 次往返，十个文件光上传就十几秒——而整条链只有 30 秒窗口。
  const batchReply = await callRest(batch, { token, concurrency: 4 });
  timer.mark("remoteRefAndBlobs", Date.now() - tRemote);
  note(
    "API commit " + repoLabel + "@" + targetBranch + ": ref+blobs " + (Date.now() - tRemote) + "ms for " + uploadable.length + " blob(s)",
  );
  if (!batchReply.ok) throw new Error("reading the remote branch and uploading blobs failed: " + (batchReply.message || ""));
  const byId = new Map();
  for (const r of batchReply.results) byId.set(String(r.id), r);

  const ref = byId.get("ref");
  if (!ref) throw new Error("the REST worker did not return the remote branch lookup (internal error).");
  if (!ref.ok) {
    const detail = ref.json && ref.json.message ? String(ref.json.message) : String(ref.text || "").slice(0, 300);
    if (ref.status === 404) {
      throw new Error(
        "branch " + targetBranch + " does not exist on " + repoLabel + ": push the local branch first, then retry the API commit.",
      );
    }
    throw new Error("reading the remote branch failed (HTTP " + ref.status + "): " + (detail || "no response body"));
  }
  const remoteSha = ref.json && ref.json.object && ref.json.object.sha ? String(ref.json.object.sha) : "";
  if (remoteSha !== headSha) {
    // 先对账：上一次调用是不是已经落了（典型：宿主回了 timeout，而这条链其实跑完了）。
    const verdict = await reconcile(dataDir, {
      repoLabel,
      branch: targetBranch,
      parentSha: headSha,
      remoteSha,
      apiBase,
      token,
    });
    if (verdict.landed === true) {
      const sync = await syncLocal(cwd, targetBranch, sameAsOrigin, repoLabel);
      return {
        outcome: "previous-commit-landed",
        hash: verdict.hash,
        branch: targetBranch,
        owner,
        repo: name,
        files: [],
        verified: null,
        synced: sync.synced,
        syncNote: sync.syncNote,
        reconcileNote: verdict.note,
        timings: timer.timings,
        elapsedMs: timer.total(),
        timingLine: timingLine(timer.timings, timer.total()),
      };
    }
    throw new Error(
      "local HEAD (" + headSha.slice(0, 7) + ") is not at the remote tip of " + targetBranch + " (" + (remoteSha || "?") + "): " +
        "push or pull first. An API commit is built on the remote tip, so a mismatch would fork the branch." +
        (verdict.note ? "\n" + verdict.note : ""),
    );
  }

  const blobShas = new Map();
  for (let i = 0; i < uploadable.length; i += 1) {
    const r = byId.get("blob:" + i);
    if (!r) throw new Error("the REST worker did not return the upload result for " + uploadable[i].path + " (internal error).");
    if (!r.ok) {
      const detail = r.json && r.json.message ? String(r.json.message) : String(r.text || "").slice(0, 300);
      throw new Error("uploading blob for " + uploadable[i].path + " failed (HTTP " + r.status + "): " + detail);
    }
    blobShas.set(uploadable[i].path, r.json.sha);
  }

  // 2) 父提交的 tree：本地就有（远端 tip 已核对等于本地 HEAD），不必再问 GitHub 一次。
  const tParent = Date.now();
  let baseTree = "";
  const localTree = await runCli("git", ["rev-parse", "HEAD^{tree}"], { cwd });
  if (localTree.ok) baseTree = String(localTree.stdout || "").trim();
  if (!baseTree) {
    // 本地读不到才回落 API（异常仓库状态）；正常路径不该走到这里。
    const parentReply = await callRest(
      [{ method: "GET", url: apiBase + "/git/commits/" + encodeURIComponent(headSha) }],
      { token },
    );
    const parent = firstResult(parentReply, "reading the parent commit");
    baseTree = parent.json && parent.json.tree && parent.json.tree.sha ? String(parent.json.tree.sha) : "";
  }
  timer.mark("parentTree", Date.now() - tParent);
  if (!baseTree) throw new Error("cannot determine the parent tree for " + headSha.slice(0, 7) + ".");

  const entries = changes.map((c) => {
    if (c.status === "D") return { path: c.path, mode: "100644", type: "blob", sha: null };
    const f = uploadable.find((x) => x.path === c.path);
    return { path: c.path, mode: f ? f.mode : "100644", type: "blob", sha: blobShas.get(c.path) };
  });

  const tTree = Date.now();
  const treeReply = await callRest(
    [{ method: "POST", url: apiBase + "/git/trees", json: { base_tree: baseTree, tree: entries } }],
    { token },
  );
  timer.mark("tree", Date.now() - tTree);
  note("API commit " + repoLabel + "@" + targetBranch + ": tree " + (Date.now() - tTree) + "ms");
  const tree = firstResult(treeReply, "creating the tree");
  const treeSha = tree.json && tree.json.sha ? String(tree.json.sha) : "";
  if (!treeSha) throw new Error("GitHub did not return a tree sha.");

  // 3) 提交对象：不传 author / committer / signature，GitHub 用 App bot 身份并代签。
  // 窗口检查：到这里已经花掉的时间如果逼近宿主那 30 秒，就**别**建提交对象——
  // 建了之后回执丢掉的概率很高，而“什么都没建”是一个能干净重试的状态。
  if (timer.total() > PRE_COMMIT_GUARD_MS) {
    throw new Error(
      "aborted before creating the commit object: " +
        (timer.total() / 1000).toFixed(1) +
        "s of the host's 30s callback window were already spent on the round trips before this point. " +
        "Nothing was committed, so it is safe to retry when the network settles. " +
        timingLine(timer.timings, timer.total()),
    );
  }
  const tCommit = Date.now();
  const commitReply = await callRest(
    [{
      method: "POST",
      url: apiBase + "/git/commits",
      json: { message, tree: treeSha, parents: [headSha] },
    }],
    { token },
  );
  timer.mark("commitObject", Date.now() - tCommit);
  note("API commit " + repoLabel + "@" + targetBranch + ": commit object " + (Date.now() - tCommit) + "ms");
  const commit = firstResult(commitReply, "creating the commit");
  const newSha = commit.json && commit.json.sha ? String(commit.json.sha) : "";
  if (!newSha) throw new Error("GitHub did not return the new commit sha.");

  // 4) 落一条对账记录，再把远端分支移过去。
  //    记录写在「提交对象已存在、分支还没移」这个窗口之前，是因为超时/丢回执就发生在这个窗口里：
  //    下次调用拿它对账，能区分「已提交」与「什么都没提交」。
  writeJournal(dataDir, {
    repo: repoLabel,
    branch: targetBranch,
    parentSha: headSha,
    newSha,
    subject: String(message || "").split("\n")[0] || "",
    createdAt: new Date().toISOString(),
  });

  const tRefUpdate = Date.now();
  const updateReply = await callRest(
    [{
      method: "PATCH",
      url: apiBase + "/git/refs/heads/" + branchPath,
      json: { sha: newSha, force: false },
    }],
    { token },
  );
  timer.mark("refUpdate", Date.now() - tRefUpdate);
  note("API commit " + repoLabel + "@" + targetBranch + ": branch moved " + (Date.now() - tRefUpdate) + "ms");
  try {
    firstResult(updateReply, "updating the remote branch");
  } catch (e) {
    // 失败分支里探一次：这次到底是「没提交」还是「提交了、分支没动」。
    const tip = await readRemoteTip(apiBase, branchPath, token);
    const verdict = tip.sha
      ? await reconcile(dataDir, { repoLabel, branch: targetBranch, parentSha: headSha, remoteSha: tip.sha, apiBase, token })
      : null;
    throw new Error(
      e.message +
        "\nThe commit object " + newSha + " exists but the branch was not moved (it may have advanced concurrently). Re-run after fetching." +
        (verdict && verdict.note ? "\n" + verdict.note : ""),
    );
  }

  return await finish(newSha);

  /**
   * GraphQL 快路径：一次 `createCommitOnBranch` 完成建提交 + 移分支。
   *
   * `expectedHeadOid` 让 GitHub 原子地校验「远端 tip 就是我们脚下这个 HEAD」：校验不过就什么都不做
   * （STALE_DATA），不会出现「提交对象建了、分支没移」那个中间态——但它只能表达普通文件，
   * 所以文件模式不全是 100644 时不能走它（见调用处的判定）。
   */
  async function commitViaGraphql() {
    const additions = [];
    const deletions = [];
    for (const c of changes) {
      if (c.status === "D") {
        deletions.push({ path: c.path });
        continue;
      }
      const f = uploadable.find((x) => x.path === c.path);
      if (!f) throw new Error("cannot read " + c.path + " from the index (deleted after the change set was computed?).");
      additions.push({ path: c.path, contents: f.content.toString("base64") });
    }
    const fileChanges = {};
    if (additions.length) fileChanges.additions = additions;
    if (deletions.length) fileChanges.deletions = deletions;

    const lines = String(message || "").split("\n");
    const headline = (lines[0] || "commit").trim() || "commit";
    const body = lines.slice(1).join("\n").replace(/^\n+/, "").replace(/\s+$/, "");
    const commitMessage = body ? { headline, body } : { headline };

    // 对账记录在发请求**之前**写：快路径里建提交与移分支是一笔，回执丢了只能从远端反推
    //（此时还不知道 oid，所以 newSha 留空，靠父链判断）。
    writeJournal(dataDir, {
      repo: repoLabel,
      branch: targetBranch,
      parentSha: headSha,
      newSha: null,
      subject: headline,
      via: "graphql",
      createdAt: new Date().toISOString(),
    });

    const tGql = Date.now();
    const reply = await callRest(
      [{
        id: "commit",
        method: "POST",
        url: "https://api.github.com/graphql",
        timeoutMs: 25_000,
        json: {
          query: "mutation($input: CreateCommitOnBranchInput!){ createCommitOnBranch(input:$input){ commit { oid } } }",
          variables: {
            input: {
              branch: { repositoryNameWithOwner: repoLabel, branchName: targetBranch },
              message: commitMessage,
              fileChanges,
              expectedHeadOid: headSha,
            },
          },
        },
      }],
      { token },
    );
    timer.mark("commitGraphql", Date.now() - tGql);
    note("API commit " + repoLabel + "@" + targetBranch + ": graphql commit " + (Date.now() - tGql) + "ms");

    if (!reply.ok) throw new Error("creating the commit failed: " + (reply.message || "no reply"));
    const r = reply.results && reply.results[0];
    if (!r) throw new Error("creating the commit failed: GitHub returned no result");
    const data = r.json && r.json.data && r.json.data.createCommitOnBranch;
    const oid = data && data.commit && data.commit.oid ? String(data.commit.oid) : "";
    if (oid) {
      // 补上 oid：下一次对账就能精确比对，而不是靠父链反推。
      writeJournal(dataDir, {
        repo: repoLabel,
        branch: targetBranch,
        parentSha: headSha,
        newSha: oid,
        subject: headline,
        via: "graphql",
        createdAt: new Date().toISOString(),
      });
      return oid;
    }

    const errors = r.json && Array.isArray(r.json.errors) ? r.json.errors : [];
    const first = errors[0] || null;
    const type = first && first.type ? String(first.type) : "";
    const detail = first && first.message ? String(first.message) : String(r.text || "").slice(0, 300);
    if (type === "STALE_DATA" || /Expected branch to point to/i.test(detail)) {
      const tip = await readRemoteTip(apiBase, branchPath, token);
      const verdict = tip.sha
        ? await reconcile(dataDir, { repoLabel, branch: targetBranch, parentSha: headSha, remoteSha: tip.sha, apiBase, token })
        : null;
      if (verdict && verdict.landed === true) return verdict.hash;
      throw new Error(
        "local HEAD (" + headSha.slice(0, 7) + ") is not at the remote tip of " + targetBranch + " (" +
          String(tip.sha || "?").slice(0, 7) + "): push or pull first. Nothing was committed." +
          (verdict && verdict.note ? "\n" + verdict.note : ""),
      );
    }
    throw new Error("creating the commit failed (HTTP " + (r.status || "?") + "): " + (detail || "no error detail"));
  }

  /** 收尾：本地快进与读回验证并发跑；跑不完就留给后台（journal 还在，下一次提交对账追平）。 */
  async function finish(hash) {
    const tTail = Date.now();
  // 本地快进跑完就把对账记录删掉；跑不完（或没跑成）就留着，给下一次提交对账用。
  const syncPromise = syncLocal(cwd, targetBranch, sameAsOrigin, repoLabel).then((r) => {
    if (r.synced || !sameAsOrigin) clearJournal(dataDir, repoLabel, targetBranch);
    return r;
  });
  syncPromise.catch(() => {});
  const verifyPromise = (async () => {
    // REST 的 GET /commits/{sha} 对 bot 提交不返回 verification；GraphQL 的 Commit.signature
    // 才是稳定来源（即使提交尚未被分支引用也能查）。
    try {
      const gqlReply = await callRest(
        [{
          method: "POST",
          url: "https://api.github.com/graphql",
          json: {
            query:
              "query($owner:String!,$name:String!,$oid:GitObjectID!){ repository(owner:$owner,name:$name){ object(oid:$oid){ ... on Commit { signature { isValid state } } } } }",
            variables: { owner, name, oid: hash },
          },
        }],
        { token },
      );
      const g = gqlReply.results && gqlReply.results[0];
      const sig = g && g.ok && g.json && g.json.data && g.json.data.repository && g.json.data.repository.object
        ? g.json.data.repository.object.signature
        : null;
      if (sig && typeof sig.isValid === "boolean") return sig.isValid;
    } catch {
      /* 读不回验证状态不影响提交本身 */
    }
    return null;
  })();
  // 宿主只给一次工具回调 30 秒，它自己的调度与 RPC 还要再吃几秒。本地快进要走远程 helper
  // （一个 node 进程 + 一次 TLS），实测 5–7 秒；而它是**可以后补**的一步：分支已经在远端了，
  // journal 还在，下一次提交会自己对账追平。读回验证同理（只影响“Verified”那一行）。
  // 所以两者各自一条截止线，到点先回执，正文里说清楚哪些还没做完。
  const bounded = (p, deadline) =>
    Promise.race([
      p,
      new Promise((resolve) => {
        const t = setTimeout(() => resolve(null), Math.max(0, deadline - timer.total()));
        t.unref?.();
      }),
    ]);
  const [sync, verified] = await Promise.all([
    bounded(syncPromise, SYNC_DEADLINE_MS),
    bounded(verifyPromise, VERIFY_DEADLINE_MS),
  ]);
  timer.mark("tail", Date.now() - tTail);
  if (sync) for (const [k, v] of Object.entries(sync.timings || {})) timer.mark(k, v);
  note("API commit " + hash.slice(0, 7) + " on " + repoLabel + "@" + targetBranch + ": " + timingLine(timer.timings, timer.total()));

  const synced = Boolean(sync && sync.synced);
  const syncNote = sync
    ? sync.syncNote
    : "the local fast-forward is still running in the background (git fetch had not returned when the callback window closed); " +
      "the commit is on the remote branch, and the next commit reconciles the local branch automatically";

  return {
    outcome: "committed",
    hash,
    branch: targetBranch,
    owner,
    repo: name,
    files: changes.map((c) => (c.status === "D" ? "- " + c.path : c.path)),
    verified,
    synced,
    syncNote,
    timings: timer.timings,
    elapsedMs: timer.total(),
    timingLine: timingLine(timer.timings, timer.total()),
  };
  }
}
