// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// scripts/derive/api-source.mjs — `githana_api` 参考件的上游数据源声明
//
// 两个脚本共用这一份：`fetch-permission-table.mjs` 按它拉取，`api-reference.mjs` 按它读缓存。
// 分开放着会各写一遍 URL 与版本段，改一处漏一处就是「拉的与读的不是同一份」。
//
// ## 版本段钉死
//
// URL 里的 `fpt-2026-03-10` 是 GitHub 的 API 版本段，**不跟随 main**：上游改版时目录名会变，
// 静默跟随会让参考件内容某天一整个变样而没有触发点。升级是有意动作——改这里、重拉、看清 diff。
//
// ## 缓存位置
//
// 放在 git 的公共目录下（主仓的 `.git/permission-table/`），链接工作树与主工作树共用同一份。
// 不放工作树的 `.tmp/`：每个新建工作树的 `.tmp` 都是空的，缓存跟着工作树走就变成「每开一个
// 工作树重拉一次」。它仍然不入库——git 不跟踪 `.git/` 里的东西，`.tmp` 怎么清也不影响。
// 没有 git（比如从压缩包展开的目录）时回落到 `.tmp/permission-table/`。

import { execFileSync } from "node:child_process";
import path from "node:path";
import { ROOT } from "../shared/root.mjs";

/** GitHub 的 API 版本段（`fpt` = Free/Pro/Team 云版；另有 ghec / ghes-* 各版本）。 */
export const API_VERSION = "fpt-2026-03-10";

/**
 * 上游表：**按权限索引端点**。
 *
 * 选它的理由（而不是全量 OpenAPI）：它的语义就是「for each permission granted, these are the
 * REST API endpoints that the app can use」——正好是「持有该权限 ⇒ 这些端点可用」，
 * 筛选一步到位，且不必猜 GitHub 的 OR/AND 语义（同一端点出现在多个权限下即任一满足）。
 */
export const SOURCE = `https://raw.githubusercontent.com/github/docs/main/src/github-apps/data/${API_VERSION}/server-to-server-permissions.json`;

/** 主仓的 `.git`（链接工作树返回的也是主仓那一份）；没有 git 时返回 null。 */
function gitCommonDir() {
  try {
    const out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

const COMMON_DIR = gitCommonDir();

/** 本地缓存目录（绝对路径）：上游数据的快照，随时可重拉，不入库。 */
export const CACHE_DIR = COMMON_DIR ? path.join(COMMON_DIR, "permission-table") : path.join(ROOT, ".tmp", "permission-table");

/** 缓存文件（绝对路径）。 */
export const CACHE_FILE = path.join(CACHE_DIR, "server-to-server-permissions.json");
