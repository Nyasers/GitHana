# 运行时依赖、出包与安装

## 运行时依赖：git 由宿主提供，原生模块随包

包里没有**可执行程序**，但带了一份原生模块的二进制：`@napi-rs/keyring` 的平台包在
`bin/node_modules/@napi-rs/` 下（单平台一份 `.node`，universal 六份）。它靠 Node 的 N-API 加载，
不是独立进程。外部可执行文件只有一个 git，由宿主提供：

| 平台 | git 来源 | 用户要做什么 |
|------|---------|--------------|
| Windows | 宿主自带 `<HANA_ROOT>/resources/git`，已进 PATH | 无 |
| macOS / Linux | 系统 PATH 里的 git | 无 |

签名、GitHub REST 请求、App 身份换 installation token 都不需要外部二进制：签名由随包的纯 JS shim
（`bin/gpg.shim.mjs`）完成，GitHub 域由随包的 `bin/rest.worker.mjs` 直发（AppHost 的
Node Permission Model 会拒掉进程内 fetch 的 DNS，所以联网走补了 `--allow-net` 的 worker 子进程）。
所以 `vendor/sources.json` 的组件表为空，`vendor/bin/` 不存在也是合法状态（不是「少抓了」）。

git 的 `LICENSE.txt` 在宿主安装目录里，不由本包再带一份。构建脚本解压 tgz / zip 走
`scripts/shared/archive.mjs`（`node:zlib`），不依赖系统的 tar / unzip。

**每个组件目录只留运行时需要的文件**：落盘把上游 `remove/*` 的内容平铺到组件根，最终形态是
`vendor/bin/<平台>/<组件>/<exe>`。上游产物里那些 `share/`（man 手册）、`LICENSE`、卸载器、
`include/` 都裁掉，不靠随包拷贝转运许可文本（许可面统一走 `THIRD_PARTY_NOTICES.md`）。

### vendor 布局与解析

- 布局是数据：`vendor/bin/<platform>-<arch>/<component>/<exe>`（`vendor/sources.json` 声明来源与 sha256）。
  运行时二进制统一收在 `vendor/bin/` 下，与元数据分层：`sources.json` 与 SDK 快照在 `vendor/` 根，
  所以 `.gitignore` 只需一行 `/vendor/bin/`（不必用 `!` 逐条翻案）。
- 解析是代码（`tools/lib/bin.js`）：**宿主内嵌 → 随包 vendor → 系统 PATH**。
- **探活不用 fs 用 spawn**：AppHost 开了 Node Permission Model，宿主 resources 在许可根之外，
  `fs.statSync/existsSync` 一律 `ERR_ACCESS_DENIED`；但 `app/process.spawn` 开的是子进程，
  **外部命令不继承该模型**。所以判存在性的方式是「跑一次 `--version`，能起来就算有」。
  只看 `HANA_DESKTOP_RESOURCES_PATH` 的写法在 v2 里必然失效（AppHost 不传它）。
- 按需重建：`node scripts/vendor/fetch-vendor.mjs [--platform <key>] [组件…]`。
  **不点名时只拉当前平台**：开发机只需要自己的那份，其他平台是 CI 的事。
  当前 `sources.json` 组件表为空（无内嵌二进制），所以本脚本在正常仓态下是空操作；
  解压分支（targz / zip）保留供将来需要内嵌二进制时复用。

## 跨平台：一个包，靠运行时解析

App 是 Web 应用，跨平台靠运行时解析，不逐平台出包：

```
宿主内嵌 git（<HANA_ROOT>/resources/git，spawn 探活）
  → 本平台 bin/<platform>-<arch>/（若声明了随包组件）
    → 系统 PATH（git）
```

签名、GitHub REST 与 App 身份换 installation token 都不依赖外部可执行文件（纯 JS shim + REST
worker）；唯一的外部依赖是 git。除此之外没有平台分支、没有平台二进制、没有「macOS 上还差个 gpg」
这类运气面。

（**仅指可执行依赖这一层**：凭据与私钥的保护在三平台上走同一条路——`@napi-rs/keyring` 系统钥匙环
里的 KEK + v2 信封加密。Linux 需要 Secret Service（或 keyutils）可用；不可用时明确报错，不降级。）

### 原生模块与平台集

`@napi-rs/keyring` 是唯一的原生模块（MIT，`Copyright (c) 2020 N-API for Rust`），每个平台一个包。
原生模块让「产物与构建机无关」不再自动成立，所以平台集由 `--target` 决定而不由构建机决定：

- **`pnpm-workspace.yaml`** 的 `supportedArchitectures` 声明三 os × 两 cpu —— pnpm 11 不读
  `package.json` 的 `pnpm` 字段，写在那里会静默失效。声明之后，在 ubuntu runner 上就能把六份
  二进制装齐，`build-app` 再按 target 点名投进 `dist/bin/node_modules/@napi-rs/`，缺一个直接拒包。
- release 一次出七份：六个平台包（各约 1.2–2.3 MiB，只带本平台的钥匙环二进制）与一个 universal
  （约 5.5 MiB，六份全带）。**进市场的只有 universal**——`index.v2.json` 的条目只有 `archive.url`
  一个地址，没有平台维度，宿主无法按机器选包；平台包作为 release 资产存在，供按机器取件、
  自建分发或手动安装的人。
- `node scripts/release/pack.mjs --target <platform>` 单独出一条时只留该平台的 vendor 与钥匙环二进制。
- 包体大小不在包内解决：六份钥匙环二进制未压缩共约 11 MB，universal 包 zip 后约 5.5 MiB。
  宿主侧的包限制偏紧时，抬限制比裁包合理。

## 出包与市场清单

```bash
pnpm run pack  --target universal         # → releases/<id>-v<ver>-universal.zip
                                          #   + .sha256 + .entry.json（索引构建器的输入）
pnpm run index                            # → index.v2.json（市场清单）
```

- `pack.mjs` 自带最小 ZIP 写入器，**不依赖官方包工具**；官方静态校验器可用时会作为额外关卡。
  它把「包不合规」与「校验器自己崩了」分开：前者报错退出，后者标 `unverified` 继续出包
  （校验器 import 宿主的内部包，在本机 Node 上可能跑不起来，这不是本包的缺陷）。
- `.entry.json` 不能漏：索引构建器只吃这种文件。它的 `archive.url` 写 `{{BASE_URL}}` 占位，由
  `build-index.mjs` 换成真实下载基址。
- **索引的限制**：`index.v2.json` 的条目只有 `archive.url` 一个地址，**没有平台维度**，构建器按
  `kind:id` 分组——所以清单只放 universal（它本身已是全平台的）；平台包（如有）作为 release 资产
  按名取用。选非 universal 时脚本会警告。

`release.yml` 三段式：`create-release`（先建 draft pre-release）→ `package`（六平台 + universal，
tag 场景拼 `index.v2.json`）→ `publish`（单点上传 → 硬校验必需资产，缺一即 fail、release 留 draft
→ 去 draft）。

## 安装与更新（走发行包）

```bash
pnpm run pack --target universal   # → releases/githana-v<版本>-universal.zip（+ .sha256 / .entry.json）
```

安装：把 zip 交给宿主的安装入口（与 `.skill`、插件目录同一条安装路由），或从市场装对应的 release。
宿主会弹确认卡逐条列出申请的能力（APPS.md：安装来源 → `stageInstall` 管线），批准后落到
`<HANA_HOME>/apps/<id>/`。

没有源码镜像那一步：`pack.mjs` 自己暂存净包（末级目录名 = `manifest.id`），直接从源码目录出包；
根 `node_modules/` 是构建期的东西，不进包。交付树里只有一个 `node_modules` 是故意的：
`bin/node_modules/@napi-rs/`——钥匙环 worker 在运行期用 `createRequire` 找它，路径必须相对于 `bin/`
（缺失会静默退化成「未登录」，见 [build.md](build.md) 的验收一节，`check:all` 里有门禁）。
手把目录塞进 `apps/` 只是兜底，会以「未登记」出现在市场「已安装」→「待批准」，需要在那里批准。
