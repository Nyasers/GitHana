# 第三方许可

许可面只有三件：

| 文件 | 位置 | 内容 |
|------|------|------|
| `LICENSE` | **只在仓库**，不进包 | 本项目 MPL-2.0 全文 |
| `NOTICE` | 仓库 + 包根 | 本项目声明（受 MPL 约束 + 获取副本的地址 + 源码位置） |
| `THIRD_PARTY_NOTICES.md` | 仓库 + 包根 | 第三方组件清单 + **各自的许可正文全文** |

**包里不带 `LICENSE`，为什么合规**：MPL §3.1 的原文要求是「告知接收方源码形式受本许可约束，
**以及如何取得副本**」——不是「把副本随包带上」。这两件事由 `NOTICE` 的头两句履行（声明受 MPL
约束 + 给出 `https://mozilla.org/MPL/2.0/`）。仓库里那份 `LICENSE` 服务的是源码形式。

**一份 TPN 讲完第三方**：组件清单与各自的法条正文同处一文件。「一份汇总 + 一目录散装」会把同一件事
拆成两个落点，读的人得在两处对照。

**它入库，由 `derive` 生成**（任务 `thirdparty`）。「不入库、由 pack 现渲染」只适用于「**清单本身**随
target 变」的情形：包里带的原生二进制确实随 target 不同（钥匙环带本平台一份、universal 六份），
但清单列的是组件与许可正文，不随那份二进制变，所以一份文件够用，直接入库、随交付树进包。

```bash
pnpm run derive            # 全部写回（含重生成 THIRD_PARTY_NOTICES.md）
pnpm run derive:check      # CI 门禁：拦住「改了版本/组件却忘了重生成」
```

## 它只列**本包真的分发**的组件

判据是「代码进不进交付面」，不是「是不是依赖」。按形态分三类：

- **构建期内联**：进了 `ui/settings.bundle.*` 的包（SDK 与它的 React 依赖链）。原始包不随包，所以由我们代为声明。
- **随包独立库文件**：以一份可替换的库文件随包，入口在运行期相对 import。
- **随包原生模块**：带平台二进制的 npm 包，平台包只带本平台一份、universal 带六份。

逐项清单与版本号以 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 为准——那份由 `derive` 从实装
版本生成，CI 有门禁；这里不复述一份会漂的名单。构建期工具（`@rspack/core`、`terser`、`clean-css`、
`html-minifier-terser`、`parse5`）不在表里：它们只在构建机上跑，产物里没有它们的代码。

这里有个容易踩的坑：**`@hana/app-sdk` 自带一份约 93 KB 的 `THIRD_PARTY_NOTICES.txt`（83 个包）**，
它描述的是 SDK 的 `app-ui.js` 产物（antd 生态全家桶）。本 App 只内联它的 `components` / `ui` 入口，
antd 的组件代码没进包——整份搬运就是陈述不成立的事实。

但「没组件代码」不等于「一个字节都没有」：SDK 的 components 产物里内联了几段运行时注入的样式字符串，
其中一段是 antd 图标的基础样式（`.anticon{…}`，压缩前约 900 字节）。它随 `ui/settings.bundle.js` 进包，
所以 antd 也在这份清单的「构建期内联」一类里，只是形态是「SDK 转述的一小段 CSS」。SDK 那份通知仍只作
**构建期数据源**（取它内联的几个包的版本），不随包、不当通知发。

## 法条正文的来源

原文存 `scripts/derive/licenses/`（**开发件，不随包**），拼接时只 `trimEnd()`，不改正文：

- `apache-2.0.txt` / `mit-meta.txt` / `mit-zod.txt` / `mit-napi-rs.txt` / `lgpl-3.0.txt` / `gpl-3.0.txt`
  —— 由仓库持有。上游不提供或不随包：SDK tarball 无 Apache 正文；react 不随包；OpenPGP.js 与 zod
  的库文件不自带 LICENSE 附属件；keyring 发行物自带 `LICENSE`，仓库里留一份同文以便生成。
- LGPL 与 GPL 成对：LGPL §4(b) 要求两份正文都在场（LGPL 条文引用 GPL）。
- 三份 MIT 的区别只在版权行：`mit-meta.txt` 是 Meta 那份（react / react-dom / scheduler 逐字节相同，
  1088 字节）、`mit-zod.txt` 是 zod 的（Copyright (c) 2025 Colin McDonnell）、`mit-napi-rs.txt` 是
  keyring 的（Copyright (c) 2020 N-API for Rust）。正文相同，不能互相顶替。
- `lgpl-3.0.txt` 与 OpenPGP.js 的 LICENSE 逐字节相同。

## LGPL 组件（OpenPGP.js）的落点

OpenPGP.js 是包里唯一的 LGPL 组件，以**一份独立、可替换的库文件**（`bin/openpgp.min.mjs`）随包：
两个入口在**运行期**用相对路径 `import` 它，它的代码不被合并进入口。这个形态对应 LGPL §4(d)(1)。

为什么不内联：内联进 bundle 后，库与其消费者分不开，只能走 §4(d)(0) 的**重组路径**
（需要交付可重新组合的 Minimal Corresponding Source 与 Corresponding Application Code）。
独立库文件则直接满足 §4(d)(1) 的「接口兼容即可替换」。这不是合规硬性选择（两条路都合法），
而是选一条对自己与下游都更轻的路：一份库文件顶掉两份内联副本，包体更小，替换也不用重构建。

`build-app.mjs` 在每次构建时以 sha256 断言投影进 `dist/bin/` 的那份与
`node_modules/openpgp/dist/node/openpgp.min.mjs` 逐字节相同——“原样未修改”因此是可验证的事实，
不是声明。具体条款映射（§4(a)～§4(e)）写在 `THIRD_PARTY_NOTICES.md` 的 LGPL 段。
