// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers

/**
 * ui/src/types/hana-app-sdk.d.ts — 给 @hana/app-sdk 补它自己漏掉的类型声明。
 *
 * `dist/components.d.ts` 的导出名单比 `dist/components.js` 少四个：`Busy`、`ErrorState`、
 * `Checkbox`、`EmptyState` 在运行期真实存在（`components.js` 的导出表里逐个在），
 * 但类型声明里没有，于是 `import { Busy } from "@hana/app-sdk/components"` 在 tsc 下报 TS2305。
 *
 * 这里按运行期的实际形状补上，不改 SDK 本身（它是 vendor 快照，会被 sync:sdk 覆盖）。
 * 如果哪天 SDK 自己补全了，这份声明会被同名导出覆盖——到时删掉本段即可。
 */

import type { ComponentType, CSSProperties, ReactNode } from "react";

// 本文件是**模块**（有顶层 import/export），所以下面的 declare module 是「增强」而不是「覆盖」。
// 少了 export {}，它会退化成环境声明，把 SDK 原有的 62 个导出全部盖掉（实测报 12 个 TS2305）。
export {};

declare module "@hana/app-sdk/components" {
  /** 进行中的占位提示（运行期存在，SDK 的 d.ts 漏了）。 */
  export const Busy: ComponentType<{ label?: ReactNode; className?: string; style?: CSSProperties }>;
  /**
   * 错误态展示（运行期存在，SDK 的 d.ts 漏了）。
   *
   * 字段名照 `components.js` 里的 `ErrorState({ title, message, action, className, style })`
   * 抄，不靠名字猜：`title` 是标题、`message` 是正文、`action` 是右侧动作区（按钮组）。
   * 回过头看，第一版写成了 description / detail / onRetry / retryLabel，那四个字段运行期根本不读。
   */
  export const ErrorState: ComponentType<{
    title?: ReactNode;
    message?: ReactNode;
    action?: ReactNode;
    className?: string;
    style?: CSSProperties;
  }>;
  /**
   * 带 hint / error 槽的复选字段（运行期存在，SDK 的 d.ts 漏了）。
   *
   * 形状照 `components.js` 的 `Checkbox({ checked, defaultChecked, disabled, onChange,
   * label, hint, error, id, name, className, ...rest })`：`onChange` 在这里报的是布尔值
   * （内部 `r?.(e.target.checked)`），其余 HTML 属性只读 `aria-label`，不往 input 上透传。
   */
  export const Checkbox: ComponentType<{
    checked?: boolean;
    defaultChecked?: boolean;
    disabled?: boolean;
    onChange?: (checked: boolean) => void;
    label?: ReactNode;
    hint?: ReactNode;
    error?: ReactNode;
    id?: string;
    name?: string;
    className?: string;
    "aria-label"?: string;
  }>;
  /**
   * 列表 / 面板的空态占位（运行期存在，SDK 的 d.ts 漏了）。
   *
   * 形状照 `components.js` 的 `EmptyState({ icon, title, description, action, className })`；
   * 它不读 `style`，所以这里没有。
   */
  export const EmptyState: ComponentType<{
    icon?: ReactNode;
    title?: ReactNode;
    description?: ReactNode;
    action?: ReactNode;
    className?: string;
  }>;
}

/** 样式与图片的声明在 `assets.d.ts`（必须是全局文件才生效）。 */
