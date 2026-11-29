# 构建与出包

源码树与交付树分开：**`dist/` = App 安装目录形态**（宿主读它根下的 `manifest.json` + entry），
由 `scripts/build/build-app.mjs` 以**白名单**组装；`pack.mjs` 只从 `dist/` 出包。

```bash
pnpm install          # 运行时依赖：@hana/app-sdk（仓库内 tgz 快照）；构建期：openpgp / zod / react /
                      #   react-dom / @rspack/core，以及静态件压缩的 terser / clean-css /
                      #   html-minifier-terser / parse5
pnpm run build        # 组装 dist/（先清空，再依次构建产物 + 拷静态交付件）
pnpm run build:ui     # 只构建整页产物：settings.bundle.js / .css + 壳页 settings.html（含内联块压缩）
pnpm run build:server # 只构建服务端单入口：app.js → dist/bin/app.mjs
```

**构建产物直接落 `dist/`**（build-ui / build-server / build-entries 都写这里），`dist/` 下没有中间的 `build/`
子层（注意区分：`scripts/build/` 是源码目录，不是产物目录）：
交付面就是它们的产物落点，中间那一层只会让「产物到底在哪」多一个需要判断的间接层。
注意三个 `build:*` 子命令产出的是 dist/ 的**一部分**，单独跑会与其它产物共存；
要一个完整交付树请跑 `pnpm run build`（它先清空 dist/）。

## 交付树形态

一次完整构建（win32-x64）的形态（实际文件数随 `references/` 的数量变，所以这里不再写死总数）：

```
dist/
  manifest.json  NOTICE  THIRD_PARTY_NOTICES.md
  bin/app.mjs                  ← 服务端单入口（`.mjs` 自带 ESM 语义，不附 package.json）
  bin/rest.worker.mjs          ← GitHub REST 执行体（零依赖，仅用 node 全局）
  bin/gpg.shim.mjs             ← 签名 shim（OpenPGP.js 为运行期相对 import）
  bin/git-remote-helper.mjs    ← git 传输层（remote helper）
  bin/keyring.worker.mjs       ← 系统钥匙环子进程（JS loader 已内联，二进制从 node_modules 解析）
  bin/openpgp.min.mjs          ← OpenPGP.js 库文件（上游 dist 原样，app.mjs 与 gpg.shim.mjs 共享）
  bin/zod.min.mjs              ← zod 库文件（build-entries 打成单文件，app.mjs 运行期共享）
  bin/node_modules/@napi-rs/keyring-<平台>/…    ← 只放平台二进制包（`.node` + 它自己的 package.json），
                                                 按 target 点名；JS 那一层已内联进 worker
  skills/githana/SKILL.md      ← 随包手册
  skills/githana/references/   ← 逐 category 的端点参考（INDEX.md + derive 生成的那几份）
  assets/icon.svg
  ui/settings.html  ui/settings.bundle.js  ui/settings.bundle.css
```

**五个入口**：`app.mjs` 是主体，另四个（`rest.worker` / `gpg.shim` / `git-remote-helper` /
`keyring.worker`）由主入口 spawn，共享 `app.mjs` 的 Node 权限模型与 `--allow-net` 补充。
四份入口与 `app.mjs` 都是压缩后的单入口 ESM；`openpgp.min.mjs` 是唯一不做压缩的
（上游原件、合规要求原样），`zod.min.mjs` 由 `build-entries` 从 `node_modules/zod` 打成单文件
（发行物本体是上百个 ESM 模块的目录树）。

## 白名单与三个真陷阱

**构建期依赖不进包**：`@rspack/core` 是打包器，只在构建主机上跑，字节不进 `dist/`，
所以既不用系统上的构建工具（也就没有「构建主机得装对版本」的外部要求），
也不进第三方通知（只列**代码进交付面**的组件，见 `scripts/derive/thirdparty.mjs` 的边界）。
`openpgp` 与 `zod` 与上述不同：它们以**运行期独立库文件**（`bin/openpgp.min.mjs` /
`bin/zod.min.mjs`）随包，所以列在通知里。

**为什么打成单入口**：交付面是「装到机器上要跑的东西」，而不是「源码树的形状」。把 `app.js` +
`lib/` + `tools/` 几十个源文件原样随包，代价是交付面里混着源码、还要为了解析规则随带一个
`package.json`（没有它 Node 把 `.js` 当 CJS，入口 import 直接报错）。单入口把服务端收成一个文件，
这两样都不必再带。

**为什么叫 app 而不是 index**：单入口的名字应该回答「这是什么」——它是 App 主体，不是一份
目录下的默认页。DSHana 的入口叫 `bin/index.mjs`，但那是它**两份东西**（主体 + 受管 runtime）
之间的一层静态转发壳，用来绕开「rspack 产出的入口带数字 id、每次构建都变」。本 App 没有第二份，
也没有那层壳，直接产出主体 `app.mjs`——照搬 `index` 会把别人的补丁当成形态。

**为什么是白名单而不是排除表**：源码树里多出什么，黑名单就漏什么（本地规划文档、设置页源码都很容易被
顺带打进包）。逐个点名后，要进包必须在名单里，源码树里多出什么都不影响包。

> ⚠ bundle 有一个真陷阱：**`import.meta.url` 默认会被固化成构建机的绝对路径**
> （`file:///H:/…/tools/lib/bin.js`），在用户机器上不存在。而入口位置正是工具面定位安装根的
> 根据。`build-server.mjs` 因此显式关掉这个固化（`module.parser.javascript.importMeta: false`），
> 保留运行时语义。这个坑在源码树里跑不出来（那时路径恰好是真的），只有装机后才暴露——
> 所以「产物形态的改动必须真机验收」不是口号。

> ⚠ LGPL 的 sha256 断言：`build-app.mjs` 在每次构建时以 sha256 断言投影进 `dist/bin/`
> 的 openpgp 与 `node_modules/openpgp/dist/node/openpgp.min.mjs` 逐字节相同——「原样未修改」因此
> 是可验证的事实，不是声明。

**产物目录是构建中间产物**（见 `.gitignore`）：`dist/` 是 App 交付树（= 安装目录形态），由
`scripts/build/build-app.mjs` 调用 build-ui / build-server / build-entries 写入。源码与产物不混在同一层：
`ui/src/` 是源，`dist/ui/` 是进包的那一份。**出包时 `pack.mjs` 会无条件重新组装**：不必记得先
构建，包里那份必然等于当前源码的产物。想先看看交付树长什么样就跑 `pnpm run build`，它也是先清空
再组装，因为交付树必须是一个完整形态。

## 设置页用的 TypeScript

设置页源码是 `ui/src/settings.tsx`（TypeScript + JSX）。分工要分清：

- **`build-ui` 的 swc 只做类型擦除**，不做类型检查（`parser: { syntax: "typescript", tsx: true }`）。
  类型错误不会阻断构建，这是有意的：检查属于门禁，不属于打包。
- **检查是 `pnpm run check:type`**（`tsc -p tsconfig.json`），已并入 `check` 与 `check:all`，
  所以 CI 那次 `pnpm run check` 自动带上它。

`tsconfig.json` 开了 `strict`，但关了两条：

| 选项 | 为什么关 |
|---|---|
| `noImplicitAny: false` | 存量大半是从 `.jsx` 直搬的代码，严格隐式 any 会淹没真问题 |
| `useUnknownInCatchVariables: false` | 同理：满是 `catch (e) { e.message }` 的写法，改 unknown 是一次与类型安全无关的改写 |

这两条是与 DSHana 同一个口径。真正修掉的那批（`MonoText` 的 `title` 必填、`Error` 挂 `code`/`status`、
`timer = null` 推成 `null` 字面量、`postJson` 的解构默认值）都是能直接改对的，没有用断言盖。

### 这个门禁的真实覆盖边界

`pnpm run check:type` 覆盖的是**语法、导入与类型表达式**。在 TypeScript 迁移第二层之前，
**JSX 属性一面是零检查**，原因不在 `tsconfig`，在依赖：`@types/react` 不在 `devDependencies` 里，
而 `react` 自己不随包发类型，于是 JSX 命名空间解析不出来、属性检查整层关闭，
SDK 那几十个 `ComponentType` 全部退化成不受约束的形态。实测在那套依赖下
`<Button variant="bogus" />` 零报错。

第二层把 `@types/react` 与 `@types/react-dom` 放进 `devDependencies`。装上之后同一份源码
一次报出 51 条：49 条来自 `useState(null)` / `useRef(null)` 被推断成字面量 `null`
（`null` 就是状态类型，于是任何赋值都非法），1 条是 `<SaveButton status={saveStatus}>`
（`string` 不是 `SaveButtonStatus`），1 条是 `createRoot(document.getElementById("root"))` 的
`null` 守卫。51 条全部用真注解修掉，没有 `as any` / `@ts-ignore`。

所以看这个门禁时要知道它的历史边界：加 React 类型之前，「tsc 0 错误」只说明语法与导入没问题，
props 面是零保护；现在两者都在。React 类型是**类型检查的硬依赖**，不是开发便利：
删掉它，这道门禁会静默退回只查语法。

### 服务端形状与第 3 层的接缝

设置页消费的那几个端点的响应形状，现在以 `ui/src/settings.tsx` 顶部的 `type` 声明为准
（`SettingsState` / `SecretInfo` / `AppStatus` / `PublishedInfo` / `Author` / `IdentityResponse` /
`OAuthStartResponse` / `OAuthPollResponse` 等），每个类型都标了它来自哪个端点与后端函数。
`getJson<T>` / `postJson<T>` 在调用处指定形状，所以「页面以为的字段」是集中且可读的。

这一层只做到「形状写下来，并在读取处使用」；**边界上没有校验**：`getJson<T>` 的返回是调用方
声明的断言，服务端改了字段名不会被发现。第 3 层（状态与数据层）接的就是这里：把这些类型
搬进 `ui/src/types/`，在 fetch 出口加响应校验，并把本页未声明的字段（`status.host` /
`status.resolution` / `rest.binaryChannel`）纳入或显式排除。

`ui/src/types/` 下两个文件，形态不同且不能混：

- `hana-app-sdk.d.ts` 是**模块增强**（有顶层 `import` / `export {}`）。它补的是 SDK 自己的缺口：
  `@hana/app-sdk/dist/components.d.ts` 的导出名单比 `components.js` 少四个——`Busy`、`ErrorState`、
  `Checkbox`、`EmptyState` 在运行期真实存在（`components.js` 的导出表里逐个在），类型声明里却没有。
  形状一律照 `components.js` 的实际解构参数与 `_settings-types.d.ts` 的同名 interface 核，不凭名字猜。
  **`node_modules` 不动**，本地补声明；SDK 升级后要复查这四条增强是否仍然必要（补上了就该删）。
- `assets.d.ts` 是**全局声明**，刻意不含 `import` / `export`。带顶层导出的文件是模块，里面写
  `declare module "*.css"` 不会全局生效（实测 side-effect import 仍报 TS2882）。

两个坑都是实测撞到的：`declare module "@hana/app-sdk/components"` 写在全局文件（无顶层 import/export）里
会**覆盖**该模块而不是增强它，实测丢掉整个 SDK 导出、一次报 12 个 TS2305；`declare module "*.css"`
写在模块文件里不会全局生效，side-effect import 照旧报 TS2882。

## 静态件压缩

经 rspack 的产物（`bin/app.mjs`、四个入口、`ui/settings.bundle.*`）在各自构建脚本里已经压过。
**不经打包器**进入 `dist/` 的那几件单独有一条压链，实现在 `scripts/build/minify-static.mjs`
（与 dshana 的 `build/minify-assets` 同形：四类资源的压缩口径只维护一份）：

| 文件 | 归属 | 手段 |
|---|---|---|
| `ui/settings.html` | **build-ui** | html-minifier-terser，**连内联 `<style>` / `<script>` 一起压**（内联块交 terser / clean-css） |
| `manifest.json` | build-app | `JSON.parse` → `stringify`（缩进换行对机器无意义） |
| `bin/keyring.worker.mjs` | build-app | rspack（loader 内联）+ terser 再压一次 |

壳页归 build-ui 而不是「拷到交付树之后手工压」：它与本页两个 bundle 是同一个页面的组成部分，
谁产出一并归谁。壳页里那两段内联代码（主题注入、兜底纸面）本来就不经打包器，现在随壳页一起走
同一条压缩链，不再游离在流水线之外。它们必须留在 `head` 里同步执行（主题要在首帧前注入，否则闪一下），
所以不拆成外链文件。

`ui/settings.html` 压完要过一道**结构护栏**：用 parse5 取压缩前后的标签名序列，不一致就抛错、不出包。
内联 JS 里有大量 `<` 与类 HTML 字符串，靠正则数标签会被骗；parse5 把 `<script>` 的内容当**文本**处理，
不会误判。压错一个标签，交付的就是另一个页面。

`bin/keyring.worker.mjs` 的特殊之处：`@napi-rs/keyring` 的 JS 部分是一份 NAPI-RS 自动生成的 loader
（静态列出 11 个平台包），它由 `build-entries` **内联进 worker**，平台包（`.node`）留在
`bin/node_modules/@napi-rs/` 运行期解析。实测内联后 4.2 KB，比「worker 2 KB + keyring 包 34 KB」小 32 KB，
而且 `bin/node_modules/` 里只剥下二进制。改完必须验一次：

```bash
cd dist/bin && echo '{"op":"get","service":"hana-githana","account":"kek"}' | node keyring.worker.mjs
# → {"ok":true,"value":"…"}   能读到 KEK 就说明原生模块与 createRequire 路径都没被打断
```

压缩失败即退出（fail-closed）：交出一个大文件远比交出一个坏页面轻。

### 产物里内嵌的代码

`settings.bundle.js` 里有一段 **64 KB 的模板字符串**：SDK 把宿主脚本 `card-action-bridge`
（含内联 JS 与 `<style>`、带中文注释）以字符串形式写了进去。它落在字面量里，terser / SWC /
LightningCSS **都不会碰字符串内部**，所以它成了产线外的孤儿。

`scripts/build/minify-embedded.mjs` 补上这一步：用 acorn 解析产物，取 `Literal` 与
`TemplateLiteral` 两类节点，按内容形态分三类分别压，再按原 range 从后往前替换——
**不重新生成整个文件**，否则原有压缩白做二遍。

| 内容形态 | 判据 | 压缩器 |
|---|---|---|
| HTML 与内联 `<script>` / `<style>` | 含 `<!doctype` / `<html` / `<script>` … | html-minifier-terser |
| 一段可执行的脚本 | **能被 terser 解析**（最强判据） | terser，`compress` / `mangle` 全关 |
| 一段 CSS | 选择器 / at-rule 开头 + 声明块 | clean-css |
| 其余（base64 字体等数据） | — | 不碰 |

**顺序要紧：先试 JS 再试 CSS**。注入卡片的脚本里往往内嵌一段 CSS（`var CSS=['.card-placeholder{…}']`），
先跑 CSS 判据会把整段 JS 交给 clean-css。JS 只做「去注释、去缩进」而不做语义压缩：它要在
另一个环境里执行，改语义的风险远大于收益。

模板里的 `${…}` 用占位符保护，压完再切回；占位符数量或顺序对不上就整段放弃。实测：

```
[build-ui] 内嵌代码压缩：65780 → 32854 字节
[build-ui] 内嵌代码压缩：5066 → 4012 字节
[build-ui] 内嵌代码压缩：899 → 737 字节
[build-ui] dist/ui/settings.bundle.js  1729.0 KB → 1695.6 KB（内嵌代码 3 处）
```

三处分别是：宿主卡片脚本（`card-action-bridge`，HTML + 内联 JS）、卡片占位符脚本
（`card-placeholder`，带 `${JSON.stringify(t)}` 这类运行时插值）、antd 图标样式（`.anticon`）。

静态验证过的三件事：压后 bundle 仍是合法 ESM；那段 `<script>` 的真实内容能单独解析为合法 JS；
`removeAttributeQuotes` 去掉了属性引号，但产物里搜 `data-hana-host-script="` 为 0 处，
没有代码按带引号的形式匹配它。

另外 `pack` 的 ZIP 用 deflate **level 9**（node:zlib）。对已压过的 JS 收益很小（实测 level 6→9
在单平台包上只省 3.2 KB / 0.18%），真正的体积大头是预编译的 `.node` 与 rspack 产物，它们本来就压不动。

## 验收点：必须装在安装位上

钥匙环那条链不能「在仓库里跑通就算过」。`entries/keyring.worker.mjs` 用
`createRequire(import.meta.url)` 动态 require `@napi-rs/keyring`，而 Node 会**向上逐级找 node_modules**：
在 `dist/bin/` 里跑会命中仓库根的 `node_modules/@napi-rs/keyring`，于是本机测试通过、装机后失败。

193cbc5 就载在这里：那次把 loader 当成「已内联进 worker」而移出了交付面，而 `dist/bin` 的验证
被仓库根依赖兜住。同一份产物在两个位置的结果：

```
仓库内 dist/bin  → {"ok":true,"value":"…"}        ← 假阳性，向上命中了仓库根 node_modules
安装位 bin/      → {"ok":false,"kind":"native_binding_unavailable",…}
```

所以验收一律在安装位：

```bash
cd $HOME/.hanako/apps/githana/bin        # Windows: H:\.hanako\apps\githana\bin
echo '{"op":"get","service":"hana-githana","account":"kek"}' | node keyring.worker.mjs \
  | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).ok"
# 期望 true；失败时 worker 回 {"ok":false,"kind":"native_binding_unavailable",…}，这行会打 false。
# 不要把 value 打出来：那就是 KEK 本身，进了终端记录或截图等于交出解开全部密文的钥匙。
```

随后 `/api/apps/githana/routes/status` 的 `tokenConfigured` 应为 `true`，设置页显示已连接。

门禁只挡一半：`scripts/check/check-packaging.mjs`（在 `check:all` 里）断言
`dist/bin/node_modules/@napi-rs/keyring/package.json` 存在，挡住「又一次把 loader 移出去」；
它挡不住「文件在但解析不到」，那一半只能靠安装位实测。

## 脚本组织

`scripts/` 按域分目录，**根不直接放脚本**（与 DSHana 同形）：

```
scripts/
  build/       build-app（dist 白名单组装，调下面三个）/ build-ui（设置页 rspack）
               / build-server（服务端单入口）/ build-entries（bin/ 下四个子进程入口 + zod.min）
               / minify-static（不经打包器的静态件：JSON·HTML·JS）/ minify-embedded（产物字符串里内嵌的 HTML）
  check/       selfcheck（结构自检）/ check-missing-imports / check-services
  release/     pack（ZIP + .sha256 + .entry.json，自带最小 ZIP 写入器）/ build-index（市场清单）
  vendor/      fetch-vendor（按 sources.json 重建内嵌二进制）/ sync-sdk / sync-app-tools
  derive/      派生任务表（见下）+ fetch-permission-table
  dev/         install-local（本地装机）
  probe/       host-surface（查宿主能力面）
  shared/      root（向上找仓库根）/ run / args / err-text / archive（tgz·zip 解压，node:zlib）
  hana-app-tools/  官方作者工具的原样拷贝（收录判定见其 README）
```

**为什么有 shared**：仓库根定位、直跑判定、参数读取这几件事若各写各的很容易漂
（有的数 `..` 层数、有的只认 `--x v` 不认 `--x=v`）。收敛成一处，新增脚本只 import。
仓库根一律从 `shared/root.mjs` 的 `ROOT` 取（向上找 `package.json`），**不写「数几层」**——
自己数层数的话，脚本一进子目录就得逐个改。

**`derive` 的口径**：凡「能推导 + 被抄了多份 + 抄漏会坏」的事实都进那张表。当前**三项**：

| 任务 | 源 | 目标 |
|---|---|---|
| `version` | `manifest.json#version` | `package.json#version` |
| `thirdparty` | 实装版本 + 仓库持有的法条正文 | `THIRD_PARTY_NOTICES.md` |
| `api-reference` | 上游权限表（缓存）+ 已授权权限集 | `skills/githana/references/*.md` |

只写「这个文件该长什么样」，比较与写回由框架统一做；`--check` 只读不写，CI 用它当门禁。
人不定的东西不进表（如 `NOTICE` 的措辞——它只有仓库 URL 会漂，手改即可）。

```bash
pnpm run derive         # 全部写回
pnpm run derive:check   # 只校验（CI 门禁）
pnpm run check:all      # 构建 + 自检 + 派生门禁 + vendor 门禁
```

`api-reference` 要读上游权限表：`node scripts/derive/fetch-permission-table.mjs` 先拉一份，
缓存落在 `.git/permission-table/`（同一份 clone 的所有工作树共用，不入库）。拉取失败会让
`--check` 红，不会静默跳过。

**开发循环**（每次都走，所以做成命令而不是手工步骤）：

```bash
pnpm run pack --target win32-x64 --out .tmp/out
pnpm run install:local -- --zip .tmp/out/githana-v<版本>-win32-x64.zip
pnpm run probe:host -- --app-bus                 # 宿主给的 bus 能力面（读 SDK 契约）
pnpm run probe:host -- --look models-changed     # 某字面在宿主 bundle 里出现在哪
```

`install:local` 走宿主自己的扩装面（与界面里「安装本地包」同一条）：卸载 → 提交 staging →
确认 → 等本 App 的 Status 端点应答。**就绪判据与本 App 的形态相配**：GitHana 没有受管运行时，
路由注册完就能应答 `/routes/status`；拿「等 runtime ready」那种判据在它这里永远等不到。

## App SDK 快照

`@hana/app-sdk` 不在 npm 上，它是宿主打包时产出的内部包。仓库因此在 `vendor/hana-app-sdk/`
存一份快照（4 个 tgz + `source-manifest.json`），**它入库**（`vendor/*` 的忽略规则里给了例外）
——构建必需，而 npm 上拿不到。

宿主升级后快照会漂，用脚本同步（源就是本机宿主，所以不进 CI）：

```bash
pnpm run sync:sdk            # 从 <HANA_HOME>/artifacts/server/<最新版本>/ 同步
pnpm run sync:sdk -- --check # 只校验漂移
```

同步后要跟着做两件事（脚本会打印）：按包名点名 `pnpm update @hana/app-sdk`（pnpm 不会因本地
tgz 换内容而重算锁文件），再 `pnpm run derive` 刷新 `THIRD_PARTY_NOTICES.md`（SDK 内联的那两个包
版本读自它的声明）。

快照本身**不随包**：它是构建期依赖，由 rspack 内联进设置页产物；`build-app.mjs` 会把
`dist/vendor/hana-app-sdk/` 删掉。

## CI 门禁

`.github/workflows/ci.yml` 是**单个 `linux-x64` job**，不是平台矩阵：这条链是静态与构建检查
（组装交付树、语法、服务边界、派生物一致），不含依赖操作系统语义的东西。平台差异只剩原生二进制，
而那由 `pnpm-workspace.yaml` 的 `supportedArchitectures` 弄平。交付物的真机行为靠本机开发环境与
release 的 universal 包验证。

job 的步骤：

```
pnpm install --ignore-scripts --frozen-lockfile
node scripts/vendor/fetch-vendor.mjs --platform linux-x64 [--check]
pnpm run check                              # build + selfcheck + check-imports + check-services
node scripts/derive/fetch-permission-table.mjs
node scripts/derive/index.mjs --check       # 派生物门禁
```

出包与发版在 `.github/workflows/release.yml`（tag `v*` 触发，见 [release.md](release.md)）。
