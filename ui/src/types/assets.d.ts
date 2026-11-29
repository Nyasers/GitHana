// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * ui/src/types/assets.d.ts — 样式/静态资源的模块声明（全局声明）。
 *
 * 必须是**独立文件、且不含顶层 import/export**：一旦成为模块，`declare module "*.css"`
 * 就不是全局声明了（实测那样写 side-effect import 仍报 TS2882）。
 * 与 DSHana 的 `types/assets.d.ts` 同一个用途。
 */

declare module "*.css";
declare module "*.svg" {
  const url: string;
  export default url;
}
