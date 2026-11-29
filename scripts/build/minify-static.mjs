// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * scripts/build/minify-static.mjs — 交付面上静态件的压缩（单一事实源）。
 *
 * 与 dshana 的 `scripts/build/minify-assets.mts` 同形：四类资源的压缩口径只维护一份。
 *
 * ## 压什么、不压什么
 *
 * 只处理**不经打包器**进入 dist/ 的那几件。经 rspack 的产物（`bin/app.mjs`、四个入口、
 * `ui/settings.bundle.*`）在各自构建脚本里已经压过，不在这里重复：
 *
 *   · `manifest.json`          —— JSON（机器读的契约，缩进换行没有意义）
 *   · `ui/settings.html`       —— HTML（含内联 `<style>` / `<script>`，一起压）
 *   · `bin/keyring.worker.mjs` —— 唯一原样拷贝的 JS（不打包：打包器会把原生 `require` 卷进来）
 *
 * ## HTML 为什么要结构护栏
 *
 * 压缩前算一次标签名序列，压完再算一次，不一致就抛。内联 JS 里有大量 `<`、字符串里有类 HTML
 * 片段，靠正则数标签会被骗；这里用 parse5（规范级解析器）取标签名，`<script>` 的内容由解析器当
 * **文本**处理，不会误判。手写正则做不到这点。
 */
import fs from "node:fs";
import { minify as terserMinify } from "terser";
import CleanCSS from "clean-css";
import { minify as htmlMinify } from "html-minifier-terser";
import { parse } from "parse5";

/** JS：terser，module 语义（保留 ESM 语法；对普通脚本同样成立）。 */
export async function minifyJs(content) {
  const r = await terserMinify(content, { module: true, compress: true, mangle: true, format: { comments: false } });
  if (!r.code) throw new Error("terser 没有产出（输入可能是空文件或语法错误）");
  return r.code;
}

/** CSS：clean-css level 2，出错即抛（fail-closed）。 */
export function minifyCss(content) {
  const r = new CleanCSS({
    level: {
      1: {},
      2: { mergeSemantically: true, removeDuplicateMediaBlocks: true, removeDuplicateFontRules: true },
    },
  }).minify(content);
  if (r.errors.length) throw new Error("clean-css: " + r.errors.join("; "));
  return r.styles;
}

/** JSON：解析后重排版（去缩进换行）。 */
export function minifyJson(content) {
  return JSON.stringify(JSON.parse(content));
}

/**
 * 文档的标签名序列。用 parse5 解析后遍历取 `tagName`：`<script>/<style>` 的内容是文本节点，
 * 不会被当成标签。
 */
function tagsOf(html) {
  const out = [];
  const walk = (node) => {
    if (typeof node.tagName === "string") out.push(node.tagName);
    if (node.content) walk(node.content); // <template> 的内容挂在 content 上
    for (const child of node.childNodes || []) walk(child);
  };
  walk(parse(html));
  return out.join(",");
}

/** HTML：去注释、收空白、压内联 `<style>` / `<script>`；压前压后标签名序列必须一致。 */
export async function minifyHtml(content) {
  const out = await htmlMinify(content, {
    removeComments: true,
    collapseWhitespace: true,
    minifyCSS: { level: 2 },
    minifyJS: true,
    removeAttributeQuotes: true,
    useShortDoctype: true,
    sortAttributes: false,
    sortClassName: false,
  });
  if (tagsOf(content) !== tagsOf(out)) {
    throw new Error("html-minifier 改了标签结构（压缩前后标签名序列不一致），拒绝写出");
  }
  return out;
}

/** 扩展名 → 压缩器。不认识的返回 null（不猜）。 */
function pick(absPath) {
  if (absPath.endsWith(".json")) return minifyJson;
  if (absPath.endsWith(".html")) return minifyHtml;
  if (absPath.endsWith(".mjs") || absPath.endsWith(".js")) return minifyJs;
  if (absPath.endsWith(".css")) return minifyCss;
  return null;
}

/**
 * 原地压缩一个文件；返回 { file, before, after }，跳过的返回 null。
 *
 * @param {string} absPath
 * @param {{ display?: string }} [opts] display 只用于日志里的短名
 */
export async function minifyFileInPlace(absPath, opts = {}) {
  const minify = pick(absPath);
  if (!minify) return null;
  const before = fs.readFileSync(absPath, "utf8");
  const after = await minify(before);
  fs.writeFileSync(absPath, after, "utf8");
  return {
    file: opts.display || absPath,
    before: Buffer.byteLength(before, "utf8"),
    after: Buffer.byteLength(after, "utf8"),
  };
}
