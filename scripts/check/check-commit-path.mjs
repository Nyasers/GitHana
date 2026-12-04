// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * scripts/check/check-commit-path.mjs — API 提交链路的纯逻辑自检（不联网、不跑 git）。
 *
 * 为什么单独一份：`tools/actions/git/api-commit.js` 里真正容易错、错了又很难看出来的三块，
 * 恰好都是纯逻辑——
 *   1. **快路径资格**：`createCommitOnBranch` 的 FileAddition 只带 path + contents，没有 mode。
 *      判定写错一次，就会把可执行位或符号链接默默降成普通文件（模式没了但提交成功，很难回头发现）。
 *   2. **对账结论**：回执丢了之后，“到底提交没有”全靠它；判错就是把「已提交」报成「没提交」
 *      或反过来，而这两种错都会让调用方做出错误动作（重复提交 / 放弃一条已经在历史里的提交）。
 *   3. **单请求超时的体积换算**：写错就是大文件还没传完就被判死，或小文件卡住等满一整轮。
 *
 * 用法：node scripts/check/check-commit-path.mjs
 * 退出码：0 全过；1 有断言失败。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { journalFile, reconcile, canUseGraphqlCommit, blobTimeoutMs } from "../../tools/actions/git/api-commit.js";

let failed = 0;
async function case_(name, fn) {
  try {
    await fn();
    console.log("  ok  " + name);
  } catch (e) {
    failed += 1;
    console.error("  FAIL " + name + "\n       " + String((e && e.message) || e));
  }
}

/** 一份临时数据目录（用完删）。 */
function tempDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "githana-check-"));
  return dir;
}

/** 直接写一条对账记录（绕过 runApiCommit，只验 reconcile 的判断）。 */
function writeRecord(dataDir, record) {
  const file = journalFile(dataDir, record.repo, record.branch);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record) + "\n", "utf8");
  return file;
}

const REPO = "Nyasers/GitHana";
const BRANCH = "hana/x";
const PARENT = "a".repeat(40);
const CHILD = "b".repeat(40);
const OTHER = "c".repeat(40);

console.log("[check-commit-path] journalFile");

await case_("dataDir 为空 → 不落盘（返回 null）", () => {
  assert.equal(journalFile("", REPO, BRANCH), null);
  assert.equal(journalFile(null, REPO, BRANCH), null);
});

await case_("同一 repo+branch 稳定同一文件，不同 branch 不同文件", () => {
  const a = journalFile("/tmp/x", REPO, BRANCH);
  const b = journalFile("/tmp/x", REPO, BRANCH);
  const c = journalFile("/tmp/x", REPO, "hana/y");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a.startsWith(path.join("/tmp/x", "commit-journal")), a);
});

console.log("[check-commit-path] canUseGraphqlCommit");

await case_("全普通文件 → 走快路径", () => {
  assert.equal(canUseGraphqlCommit([{ path: "a.md", mode: "100644", content: Buffer.from("x") }]), true);
});

await case_("只有删除（没有内容要传）→ 走快路径", () => {
  assert.equal(canUseGraphqlCommit([]), true);
});

await case_("可执行位 / 符号链接 → 必须回落（FileAddition 表达不了 mode）", () => {
  assert.equal(canUseGraphqlCommit([{ path: "run.sh", mode: "100755", content: Buffer.from("x") }]), false);
  assert.equal(canUseGraphqlCommit([{ path: "link", mode: "120000", content: Buffer.from("a") }]), false);
  assert.equal(
    canUseGraphqlCommit([
      { path: "a.md", mode: "100644", content: Buffer.from("x") },
      { path: "run.sh", mode: "100755", content: Buffer.from("x") },
    ]),
    false,
    "混入一个也必须整体回落",
  );
});

await case_("内联内容超上限 → 回落", () => {
  const big = Buffer.alloc(500 * 1024 + 1, 0x20);
  assert.equal(canUseGraphqlCommit([{ path: "big.bin", mode: "100644", content: big }]), false);
  const just = Buffer.alloc(500 * 1024, 0x20);
  assert.equal(canUseGraphqlCommit([{ path: "just.bin", mode: "100644", content: just }]), true);
});

console.log("[check-commit-path] blobTimeoutMs");

await case_("小文件取下限，大文件按体积放宽", () => {
  assert.equal(blobTimeoutMs(0), 15_000);
  assert.equal(blobTimeoutMs(1024), 15_000);
  assert.equal(blobTimeoutMs(5 * 1024 * 1024), 15_000, "5MB 正好等于下限");
  assert.equal(blobTimeoutMs(10 * 1024 * 1024), 30_000);
  assert.equal(blobTimeoutMs(40 * 1024 * 1024), 120_000);
});

console.log("[check-commit-path] reconcile");

await case_("没有记录 → 只能报「没记录」，不猜", async () => {
  const dir = tempDataDir();
  try {
    const v = await reconcile(dir, { repoLabel: REPO, branch: BRANCH, parentSha: PARENT, remoteSha: OTHER });
    assert.equal(v.landed, false);
    assert.match(v.note, /nothing was recorded/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await case_("tip 就是记录里的新提交 → landed=true，并把记录清掉", async () => {
  const dir = tempDataDir();
  try {
    const file = writeRecord(dir, { repo: REPO, branch: BRANCH, parentSha: PARENT, newSha: CHILD, subject: "s" });
    const v = await reconcile(dir, { repoLabel: REPO, branch: BRANCH, parentSha: PARENT, remoteSha: CHILD });
    assert.equal(v.landed, true);
    assert.equal(v.hash, CHILD);
    assert.equal(fs.existsSync(file), false, "已落地就删记录");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await case_("tip 还停在 parent → landed=false（提交对象建了但分支没动）", async () => {
  const dir = tempDataDir();
  try {
    writeRecord(dir, { repo: REPO, branch: BRANCH, parentSha: PARENT, newSha: CHILD });
    const v = await reconcile(dir, { repoLabel: REPO, branch: BRANCH, parentSha: PARENT, remoteSha: PARENT });
    assert.equal(v.landed, false);
    assert.match(v.note, /still the parent/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await case_("记录的 parent 与当前 HEAD 对不上 → 丢弃旧记录、不冒充结论", async () => {
  const dir = tempDataDir();
  try {
    const file = writeRecord(dir, { repo: REPO, branch: BRANCH, parentSha: OTHER, newSha: CHILD });
    const v = await reconcile(dir, { repoLabel: REPO, branch: BRANCH, parentSha: PARENT, remoteSha: CHILD });
    assert.equal(v.landed, null);
    assert.match(v.note, /stale record/);
    assert.equal(fs.existsSync(file), false, "过时记录要清掉");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await case_("快路径记录（还没 oid）且读不到父链 → landed=null，不硬判", async () => {
  const dir = tempDataDir();
  try {
    writeRecord(dir, { repo: REPO, branch: BRANCH, parentSha: PARENT, newSha: null, via: "graphql" });
    const v = await reconcile(dir, { repoLabel: REPO, branch: BRANCH, parentSha: PARENT, remoteSha: CHILD });
    assert.equal(v.landed, null);
    assert.match(v.note, /cannot be decided/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (failed > 0) {
  console.error("[check-commit-path] " + failed + " 条断言失败");
  process.exit(1);
}
console.log("[check-commit-path] ok（全部通过）");
