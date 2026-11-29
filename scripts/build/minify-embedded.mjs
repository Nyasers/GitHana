// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * scripts/build/minify-embedded.mjs — 压掉 JS 产物里**以字符串字面量形式存在**的 HTML/JS/CSS。
 *
 * 为什么需要它：`@hana/app-sdk` 把一段完整的宿主脚本（`card-action-bridge`）以**模板字符串**
 * 的形式内嵌在 `components.js` 里，实测 64 KB 原样进包——带中文注释、缩进的 JS、未压缩的
 * `<style>`。它落在字符串字面量里，terser / SWC / LightningCSS 都不会碰它，于是成了产线外的孤儿。
 *
 * ## 做法
 *
 * 用 acorn 解析产物（不看正则：压缩后的代码里引号与正则字面量会把正则扫描骗过去），取
 * `Literal`（普通字符串）与 `TemplateLiteral`（反引号模板）两类节点，内容是 HTML 形态且足够大
 * 就压；再按原 range 从后往前替换，**不重新生成整个文件**（重新生成会毁掉原有的压缩效果）。
 *
 * ## 模板里的表达式
 *
 * 模板里可能夹着 `${...}`。压缩前把每个表达式换成一个不会出现在 HTML 里的占位符，压完再按
 * 占位符切回去；数量或顺序对不上就整段放弃（宁可留大文件，不交出错位的代码）。
 *
 * ## 安全边界
 *
 * 压完要过两道校验：标签名序列一致（html-minifier 内部用 parse5 比对），占位符一一对应。
 * 任何一道不过就抛错，由调用方决定是否让构建失败——这里是 fail-closed。
 */
import { parse } from "acorn";
import * as walk from "acorn-walk";
import { createRequire } from "node:module";
import { minifyHtml, minifyCss } from "./minify-static.mjs";

const require = createRequire(import.meta.url);
const terser = require("terser");

/** 看起来像一份 HTML 文档或片段（不是随便一段带尖括号的文案）。 */
const HTMLISH = /<!doctype|<html[\s>]|<head[\s>]|<body[\s>]|<style[\s>]|<script[\s>]|<meta\s/i;
/** 看起来像一段 CSS（选择器/at-rule 开头 + 声明块）。纯数据与 JS 对象字面量不应命中。 */
const CSSISH = /(^|\n)\s*(?:@media|@keyframes|@-[a-z]+-keyframes|@font-face|\.[a-z][\w-]*|#[a-z][\w-]*|[a-z][\w-]*(?:\s*\[[^\]]*\])?)\s*[^{}]*\{[^}]*:[^}]*\}/i;

/** 看起来像一段 JS（用于挑出「以模板字符串承载的脚本」，与 HTML、纯数据区分开）。 */
const JSISH = /\bfunction\s*[A-Za-z_$]|=>|\bvar\s+[A-Za-z_$]|\bconst\s+[A-Za-z_$]|\blet\s+[A-Za-z_$]/;

/** 低于这个长度的字符串压了也不值当，跳过（避免在文案上冒险）。 */
const MIN_LENGTH = 400;

const MARK = (i) => `@@HANA_EMBED_${i}@@`;
const MARK_RE = /@@HANA_EMBED_(\d+)@@/g;
/** JS 模板的占位符必须是**合法标识符**（要交给 terser 解析）。 */
const JS_MARK = (i) => `__HANA_EMBED_${i}__`;
const JS_MARK_RE = /__HANA_EMBED_(\d+)__/g;

/**
 * 把模板内容压掉。两类分别走不同压缩器，都不是就返回 null（比如 base64 字体数据）。
 * @returns {Promise<string | null>}
 */
async function compressTemplateText(full) {
  if (HTMLISH.test(full)) return minifyHtml(full);

  // 顺序要紧：**先试 JS 再试 CSS**。注入卡片的脚本里往往内嵌着一段 CSS 字串（`var CSS=[...]`），
  // 先跑 CSS 判据会把整段 JS 交给 clean-css，轻则无效重则压坏。
  // 能不能被 terser 解析是更强的判据：CSS 规则不是合法 JS，必然解析失败。
  const jsText = full.replace(MARK_RE, (_, n) => JS_MARK(Number(n)));
  try {
    const r = await terser.minify(jsText, { compress: false, mangle: false, module: false, format: { comments: false } });
    if (r && r.code) return r.code.replace(JS_MARK_RE, (_, n) => MARK(Number(n)));
  } catch {
    /* 不是 JS，继续试 CSS */
  }

  if (CSSISH.test(full)) return minifyCss(full);
  return null; // 数据段（如 base64 字体）
}

/**
 * 模板字面量的内容 → 压缩后重建。表达式用占位符保护，压完切回。
 * @returns {string | null} 新的模板源码（含两端的反引号）；压不了返回 null
 */
async function rebuildTemplate(node, code) {
  const quasis = node.quasis;
  const exprs = node.expressions;

  // 拼成一段完整文本：真实换行保留（模板字面量里本来就可以有），表达式换成占位符。
  let full = "";
  for (let i = 0; i < quasis.length; i += 1) {
    full += quasis[i].value.cooked ?? "";
    if (i < exprs.length) full += MARK(i);
  }

  const minified = await compressTemplateText(full);
  if (!minified) return null;

  // 按占位符切回来：段落数必须是 exprs.length + 1，且顺序递增。
  const parts = [];
  const order = [];
  let last = 0;
  MARK_RE.lastIndex = 0;
  let m;
  while ((m = MARK_RE.exec(minified)) !== null) {
    parts.push(minified.slice(last, m.index));
    order.push(Number(m[1]));
    last = m.index + m[0].length;
  }
  parts.push(minified.slice(last));

  if (order.length !== exprs.length || order.some((v, i) => v !== i)) {
    throw new Error(`模板里的表达式占位符对不上（期望 ${exprs.length} 个，实得 ${order.join(",")}）`);
  }
  if (parts.length !== exprs.length + 1) {
    throw new Error("模板压缩后段数不对");
  }

  // 重建源码：段落要重新转义（反引号、`${`、反斜杠），表达式用原始源码切片。
  let out = "`";
  for (let i = 0; i < parts.length; i += 1) {
    out += escapeTemplateRaw(parts[i]);
    if (i < exprs.length) out += "${" + code.slice(exprs[i].start, exprs[i].end) + "}";
  }
  return out + "`";
}

/** 把真实字符编码成模板字面量里的源码形式。 */
function escapeTemplateRaw(s) {
  return s.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

/**
 * 压缩 JS 产物里内嵌的 HTML 字符串。
 *
 * @param {string} code 产物源码
 * @param {{ log?: (msg: string) => void }} [opts]
 * @returns {Promise<{ code: string, changed: number, before: number, after: number }>}
 */
export async function minifyEmbeddedCode(code, opts = {}) {
  const log = opts.log || (() => {});
  const ast = parse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });

  const jobs = [];
  walk.simple(ast, {
    Literal(node) {
      if (typeof node.value !== "string") return;
      if (node.value.length < MIN_LENGTH || !HTMLISH.test(node.value)) return;
      jobs.push({ type: "literal", node });
    },
    TemplateLiteral(node) {
      const raw = code.slice(node.start, node.end);
      if (raw.length < MIN_LENGTH) return;
      // HTML 形态（注入宿主的脚本）、CSS 形态、JS 形态（注入卡片的脚本）都要；
      // 纯数据（base64 字体）不要。
      if (!HTMLISH.test(raw) && !CSSISH.test(raw) && !JSISH.test(raw)) return;
      jobs.push({ type: "template", node, rawLen: raw.length });
    },
  });

  if (!jobs.length) return { code, changed: 0, before: code.length, after: code.length };

  // 升序 + 游标拼接。**不能从后往前改**：一个 job 可能嵌套在另一个 job 里（模板中的模板 / 长字面量），
  // 先处理内层会让外层用原始的 end 去 slice，而 out 的长度已经变了——静默吃掉后面的代码。
  // 升序时外层先落位，内层因为 start < cursor 被跳过（它的内容由外层重建一并带进新内容）。
  jobs.sort((a, b) => a.node.start - b.node.start);
  let out = "";
  let cursor = 0;
  let changed = 0;
  let skipped = 0;
  for (const job of jobs) {
    if (job.node.start < cursor) {
      skipped += 1;
      continue;
    }
    const before = job.node.end - job.node.start;
    let replacement;
    if (job.type === "literal") {
      replacement = JSON.stringify(await minifyHtml(job.node.value));
    } else {
      replacement = await rebuildTemplate(job.node, code);
      if (replacement === null) continue; // 数据段（如 base64 字体），不碰
    }
    out += code.slice(cursor, job.node.start) + replacement;
    cursor = job.node.end;
    changed += 1;
    log(`内嵌代码压缩：${before} → ${replacement.length} 字节`);
  }
  out += code.slice(cursor);
  if (skipped) log(`内嵌代码压缩：${skipped} 处嵌套节点随外层一起重建，不单独处理`);

  return { code: out, changed, before: code.length, after: out.length };
}
