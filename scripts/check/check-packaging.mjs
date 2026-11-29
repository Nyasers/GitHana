// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * scripts/check/check-packaging.mjs — 交付树的「少了会静默退化」项。
 *
 * 与 selfcheck 的分工：selfcheck 验源码结构（语法、目录契约），这里验 **dist/ 里到底有没有**
 * 那几件运行期必需、但缺了不会当场报错的东西。
 *
 * 为什么需要这一条（193cbc5 的实测教训）：
 *
 *   `entries/keyring.worker.mjs` 用 `createRequire(import.meta.url)` 动态 require
 *   `@napi-rs/keyring`。动态 require 打包器**不内联**，产物里保留原样调用，所以那份 JS loader
 *   必须随包。而「在仓库内 dist/bin 跑 worker」会命中仓库根的 node_modules，测试通过、装机失败
 *   —— 假阳性在这个位置特别容易发生。门禁是唯一不依赖人记得的防线。
 *
 * 用法：node scripts/check/check-packaging.mjs
 * 退出码：0 齐备；1 缺失（会说清缺哪件、为什么不能缺）。
 */
import fs from "node:fs";
import path from "node:path";

import { ROOT } from "../shared/root.mjs";

const DIST = path.join(ROOT, "dist");

/** 必需要件：路径 + 缺了会怎样。 */
const REQUIRED = [
  {
    rel: path.join("bin", "keyring.worker.mjs"),
    why: "钥匙环读写唯一的执行入口；缺了 App 起不来服务",
    hint: "build-entries 没产出，或 dist/ 是用旧的构建脚本组装的",
  },
  {
    rel: path.join("bin", "node_modules", "@napi-rs", "keyring", "package.json"),
    why:
      "worker 运行期 require 这个 loader（createRequire + 动态 require，打包器不内联），" +
      "缺了会静默退化成未配置状态",
    hint:
      "build-app 的钥匙环段没有随包 loader。注意：在仓库内 dist/bin 跑 worker 会命中仓库根的 " +
      "node_modules/@napi-rs/keyring，测得出假的「能用」",
  },
];

let missing = 0;
for (const item of REQUIRED) {
  const abs = path.join(DIST, item.rel);
  if (fs.existsSync(abs)) continue;
  missing += 1;
  console.error("[check-packaging] 缺 dist/" + item.rel.replace(/\\/g, "/"));
  console.error("                  为什么不能缺：" + item.why);
  console.error("                  可能的原因：" + item.hint);
}

if (missing > 0) {
  console.error(`[check-packaging] ${missing} 件必需物缺失；先跑 pnpm run build 再检查。`);
  process.exit(1);
}
console.log("[check-packaging] ok: keyring worker 与它的 loader 都在交付树里");
