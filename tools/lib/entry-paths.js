// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * tools/lib/entry-paths.js — 定位被 spawn 的独立入口（源码树与安装位两种形态）。
 *
 * 这一类文件（rest.worker / gpg.shim / git-remote-helper / keyring.worker）有两个存放位置：
 *
 *   · 源码树   `<repo>/entries/<name>`     —— 开发时直接从源码跑
 *   · 安装位   `<pluginRoot>/bin/<name>`   —— 构建后随包分发
 *
 * 三种调用方（spawn REST worker、写签名包装脚本、起钥匙环 worker）都要知道「哪个存在」。
 * 这套候选顺序原先各写一遍，加第五个入口时要改第四处；这里收成一处。
 *
 * 顺序是**安装位优先**：装机后源码树那份通常不在（包里没有 `entries/`），而开发时安装位那份
 * 可能残留着旧构建——优先安装位与「打包产物即事实」的口径一致；源码树只在安装位缺失时兜底。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pluginRoot } from "./bin.js";

/** 本文件在 `tools/lib/` 下，源码树的 entries/ 与它隔两层。 */
const SOURCE_ENTRIES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "entries");

/**
 * 某个入口的全部候选路径（去重、保持顺序）。调用方一般用 `resolveEntry`，
 * 只有需要报告「都试过哪些位置」时才直接用这个。
 *
 * @param {string} name 入口文件名，含扩展名，例如 `"rest.worker.mjs"`
 * @returns {string[]}
 */
export function entryCandidates(name) {
  const out = [];
  try {
    out.push(path.join(pluginRoot(), "bin", name));
  } catch {
    /* 安装根定位失败（例如被当成库 import 而非从入口运行）：只留源码树候选 */
  }
  out.push(path.join(SOURCE_ENTRIES, name));
  return [...new Set(out)];
}

/**
 * 定位一个入口。找不到返回 `null`——调用方据此给出可读错误，而不是抛裸异常
 * （缺文件是「安装不完整」，不是程序缺陷）。
 *
 * @param {string} name 入口文件名，含扩展名
 * @returns {string | null}
 */
export function resolveEntry(name) {
  for (const candidate of entryCandidates(name)) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* 许可根外或路径不可读：试下一个候选 */
    }
  }
  return null;
}
