# GitHana（githana）

把本地 git、GitHub 的 REST / GraphQL 端点与隔离的 OpenPGP 签名身份接进 HanaAgent 的 **App v2**：本地提交与推送、PR / issue / release / Actions 全生命周期、随包纯 JS 的签名链路。

- 形态：Hana App v2（`manifestVersion: 2`），`apply(ctx)` 单入口注册 **10 个名词工具**（`githana_git` / `repo` / `pr` / `issue` / `release` / `run` / `workflow` / `cache` / `label` / `api`）+ 3 组后端路由（status / settings / actions）
- 工具面：按 `gh` 的顶层组分成十个名词工具，`action` 是动词（`gh <组> <动词>` 的 App 形态）；用法细节在随包手册 `skills/githana/SKILL.md`。**GPG 不在工具面**：密钥生成与公钥查看都只在设置页
- 服务端零 npm 依赖（设置页 UI 需一步构建）· 签名用随包的纯 JS OpenPGP.js（无外部二进制）· 版本见 `manifest.json`（单一事实源）
- **GitHub 域不依赖任何外部二进制**：请求由随包的 `bin/rest.worker.mjs` 在子进程里直发（Node 内置 `fetch`），PR 创建稳定带 App 角标

> 与 dshana 同级：本仓库是**源码**，宿主实际加载的是安装位 `<HANA_HOME>/apps/<id>/`（见「安装与更新」）。

## 工具面

宿主侧是**十个名词工具**，按 `gh` 的顶层组划分：`githana_git`（本地 git，自有）+
`gh` 的九个组（`repo` / `pr` / `issue` / `release` / `run` / `workflow` / `cache` / `label`）
+ 逃生门 `githana_api`。用法细节、每个 action 的参数与「什么时候用」都在随包手册
[skills/githana/SKILL.md](skills/githana/SKILL.md)（工具描述只留路由信息，不写成长墙）。

映射规则（与 gh 一一对应）：

| gh | GitHana |
|---|---|
| `gh <组> <动词>` | `githana_<组>(action="<动词>")` |
| `gh <组> <动词> --flag` | 该 action 的参数 |
| `gh auth login` / `gh config` | 设置页（App 形态，不走工具面） |
| `gh api <endpoint>` | `githana_api(path=…)`（逃生门，gh 自己也留着它） |
| TTY 交互确认 | 审批卡 |

| 工具 | `sessionPermission` | 动词 |
|---|---|---|
| `githana_git` | `external_side_effect` | `exec` · `commit` · `push` |
| `githana_repo` | `external_side_effect` | `create` · `list` · `view` · `clone` · `fork` · `sync` · `gitignore` · `license` · `read-dir` · `read-file` |
| `githana_pr` | `external_side_effect` | `create` · `list` · `view` · `status` · `diff` · `checks` · `watch` · `ready` · `merge` · `review` · `comment` · `close` · `reopen` · `revert` · `edit` · `checkout` · `lock` · `unlock` · `update-branch` |
| `githana_issue` | `external_side_effect` | `create` · `list` · `view` · `status` · `edit` · `comment` · `close` · `reopen` · `delete` · `develop` · `transfer` · `lock` · `unlock` · `pin` · `unpin` |
| `githana_release` | `external_side_effect` | `create` · `list` · `view` · `edit` · `delete` · `upload` · `download` · `delete-asset` · `verify` · `verify-asset` |
| `githana_run` | `external_side_effect` | `list` · `view` · `watch` · `rerun` · `cancel` · `delete` · `download` |
| `githana_workflow` | `external_side_effect` | `list` · `view` · `run` · `enable` · `disable` |
| `githana_cache` | `external_side_effect` | `list` · `delete` |
| `githana_label` | `external_side_effect` | `clone` · `create` · `edit` · `delete` · `list` |
| `githana_api` | `external_side_effect` | 单动词，**不带 `action`**，必填 `path` |

`action` 仅在动词数 ≥ 2 的工具上声明（单数时它只是占位，填了等于没填）；`githana_api` 因此把
`required` 从 `["action"]` 换成真正必填的 `["path"]`。

### 工具面的边界由权限定

**每个类型化的动词都有一个支撑它的已授权权限；权限不在，动词就不在**——不在 zod 定义里，
因此也不在模型面的 `action` 候选里。这条规则管两个粒度：

- **无权限的动词从定义里删掉**：`administration` 未授权，所以 `repo` 的 edit / delete / rename /
  archive / set-default / autolink / deploy-key **不在 `githana_repo` 的 `action` 候选里**。
  zod 是模型面与运行期校验的同一来源，删掉即两边同时消失——比「声明了但短路」少一次注定
  失败的调用。
- **权限被永久排除的组不声明工具**：`secret` / `variable` / `ssh-key` / `gist` / `codespace` /
  `discussion` / `project` / `attestation` / `webhook` / `org` 这些组没有对应工具。

两种缺口的去向都写在手册的「能力边界与逃生门」一节（逐项含缺哪个权限、走哪个 REST 端点），
所以**缺口不靠碰壁才发现**。`githana_api` 是逃生门：越过权限面的端点由 GitHub 直接 403，
手册标明，工具面透传也越不过去。

### 工具名的形态

工具名是名词、`action` 是动词，两者都不带 `git_` / `gh_` 前缀——工具名已经把域分开了，
再带域前缀是重复标注。每个工具一张自己的参数表：读写两面共用同一张表时，`method` 与
`body` 会在同键上撞车（`params.js` 自陈），分词后每个工具各自一个命名空间，碰撞消失。

`githana_git` **不是** gh 的组：gh 从不管本地 commit，那张表来自 GitHana 自己。

### 目录形态

```
tools/
  githana-*.js          # 十个名词工具入口（name / description / parameters / sessionPermission / execute）
  actions/              # 一个 action 一个文件，按组分子目录：git/ repo/ pr/ issue/ release/
                        #   run/ workflow/ cache/ label/ + api.js
  lib/                  # 共享层：surface（路由 + zod 参数校验的唯一入口）/ verbs（跨工具动词索引）
                        #   / params / gh / pr / issue / repo / ci / release / label / transfer
                        #   / exec / rest / rest.worker / context / bin / remote-helper-shim
                        #   / git-remote-helper / identity / github / sign-shim
skills/githana/SKILL.md # 随包手册（逐 action 参数 + 什么时候用 + 能力边界与逃生门）
```

路由层（`tools/lib/surface.js`）只认三类边界，十个工具共用同一份实现：**缺 action** /
**未知 action** 报错并列出本工具可用值；**走错名词**（在 `githana_pr` 上发 `commit`）报错并
**指名正确的工具**（`commit 属于 githana_git`）；**保留位** action 报错说明未实现。

同一层还是**参数定义的唯一来源**：每个 action 导出自己的 zod raw shape（不含 `action`），
`surface.js` 组合成 `z.discriminatedUnion("action", …)`。那份定义长出两样产出——运行期校验
（失败返回全部 issues 的英文原文 + 一行中文引导），以及模型面的 `parameters`
（`z.toJSONSchema` 投影成平表；顶层 `oneOf` 会让宿主的参数摘要变空，所以模型面用平表）。

> 名词化的工具面不改语义：commit 的 CoA 与 OpenPGP 签名、push 的 `--force-with-lease`、
> `pr create` 缺 base 取默认分支、api 的 body / headers 透传、令牌边界，都与既有行为逐条一致。

### 远端凭据（git 传输层）

访问 github.com 的 git 动作（`push` / `fetch` / `pull` / `clone` / `ls-remote`）走 **本 App 自写的
git remote helper**：git 把整条传输层交给 `git-remote-githana`（`tools/lib/git-remote-helper.mjs`），
helper 自己解令牌、自己发 HTTPS。**git 全程不接触令牌**，也**不触达 git 的凭据子系统**——
所以本机已有系统凭据时不会有另一份先应答，push 成功后也不会有任何 helper 的 `store` 被调用。

- **两个 scheme，两个包装脚本**：取侧（`ls-remote` / `clone` / `fetch` / `pull`）走 `githana::`
  （`url.githana::.insteadOf`），helper 报 `stateless-connect`；push 侧走 `githana-push::`
  （`url.githana-push::.pushInsteadOf`，另加一条 `url.githana-push::.insteadOf` 覆盖显式
  `pushurl` 的情形），helper 报 `connect`。两个包装脚本分别把模式作为
  `argv[0]` 交给同一个 helper 进程，一个进程只报一个能力。
- 上面三条 URL 重写**按子命令分侧注入，不同时注入**：取侧命令只注入 `githana::` 那一条，
  push 只注入 `githana-push::` 那两条。原因是 `url.<base>.insteadOf` 是通用重写，git 在 push 时
  也会拿它匹配——两套同时在场时，仓库若配了**显示的 `pushurl`**，先匹配上的 `githana::`
  会把那条 URL 抢走，push 于是起取侧 helper（只会 `stateless-connect git-upload-pack`），
  既用不了 `git-receive-pack` 也不回落系统凭据。`protocol.<scheme>.allow` 同样只放行本次这一侧。
- 能力分流是实测定的：**报 `connect` 时 fetch 走 connect、报 `stateless-connect` 时 push 落到
  `list`**，而两个都报时 git 一律选 `connect`——所以取侧与 push 侧必须是两个 scheme。
  取侧的 `stateless-connect` 对齐 GitHub 的 smart HTTP（无状态、每轮 POST 自足），push 侧的
  `connect` 是唯一能让 git 的 send-pack 把 packfile 经 stdin 送进来的形态（实测报 `push` 时
  git 从不把 packfile 送进 helper 的 stdin：`list for-push` → `push <src>:<dst>` 之后 12 秒静默、
  0 字节）。`connect` 之后那根 stdin/stdout 就是 git 与远端服务之间的原生协议管道，本项目只搬字节、
  加 `Authorization`，不解析协议内容。
- 接线在 `tools/lib/remote-helper-shim.js`（`buildBinEnv` 调用），三件事**同进同退**：
  `NODE_OPTIONS` 追加 `--allow-net`（helper 继承权限模型，不给它连不上网）、注入上面那组前缀
  改写（**按本次子命令只注入一侧**）、把 helper 包装目录前置进 `PATH`。另把 `<dataDir>` 经
  `GITHANA_DATA_DIR` 递给 helper。
- 包装脚本两个平台都是**无扩展名**的 `#!/bin/sh` 脚本（`<dataDir>/.runtime-tmp/remote-helper/`）。
  实测 git 找 remote helper 不走 PATHEXT——Windows 上写成 `.cmd` **不会被调起**
  （报 `git: 'remote-githana' is not a git command`），所以由 git for Windows 自带的 msys sh
  解析 shebang。这与 `gpg.program` 那条路不同：后者由 git 直接 spawn 绝对路径，可以用 `.cmd`。
- 令牌**不进**命令行、**不进** `git remote -v` 可见的配置、**不进**隔离 gitconfig、
  **不进** git 子进程的 env：helper 自己读 `data.db` 的 `credential` 表密文，用系统钥匙环的 KEK 拆开信封（`lib/envelope.js`）——它只读这一张表和钥匙环，不读库外任何东西。
- 不改主机文件：上面那些前缀改写都走 `GIT_CONFIG_*` 机制（与 `gpg.program` 同一套注入口），
  `git remote -v` 看到的仍是原 URL。
- 注入范围是上面那五条子命令，且命令行不带 `-c` / `--config-env` / `--exec-path` / `ext::`
  这类能改写运行环境的形态：`exec` 是任意参数透传，而这些形态能把前缀改写与 `PATH` 一起换掉。
- 未登录时 helper 给出去设置页登录的引导，**不静默失败、不回落系统凭据**——github.com 的远端
  只有 App 令牌这一条路。只有**非 github.com 的远端**（GitLab / 自建 / ssh）才走 git 原生路径与
  系统凭据。
- 带 `.github/workflows/*` 改动的推送需要 `workflows: write`（已在授权集里，见 D7）。

### 工具面之外：GPG 与 REST 逃生门

`gpg_keygen` / `gpg_pubkey` 不在工具面：GPG 的密钥生成与公钥查看都只在设置页（生成不可逆，
要用户点按钮确认）。实现在 `lib/gpg-keygen.js`（只由设置页动作调 `execute`）；公钥读取在
`lib/routes/pubkey.js`。

`githana_api` 透传 **REST 端点**，不提供 gh 那种**子命令**（`gh release create` 这类高层动词）的直通：
多数高层动词都能由端点组合出来，但组合工作落在调用方——这是能力面的真实形状。

CI 的三类对象各有自己的工具：`githana_run` / `githana_workflow` / `githana_cache`，
`githana_run(action="watch")` 就是其中的「等 CI 到终态」。

两个 `watch` 分工**不重叠**：`githana_run(action="watch")` 盯一条 Actions run（`GET /actions/runs/{id}`）；
`githana_pr(action="watch")` 盯 PR head 上**全部 check-runs**（`GET /commits/{sha}/check-runs`），
所以 GitHub App 自己注册的检查（CodeRabbit 那类，没有 workflow run）只有后者能等。


## 与 v1 插件的关键差异

| 维度 | v1 插件（`plugins/github-hanako`，已装） | 本项目（App v2） |
|------|------------------------------------------|------------------|
| 工具注册 | 宿主扫描 `tools/*.js` 自动注册 | `apply(ctx)` 内逐个 `ctx.tools.register`（无前缀，名字全局唯一） |
| 设置 | `contributes.configuration`（明文进 preferences.json） | `contributes.settings.ui` 自定义页 + App 自持存储（系统钥匙环 KEK + v2 信封加密，不进宿主设置表） |
| 凭据来源 | 手动粘贴 PAT | **GitHub App device flow 授权**（`ghu_` 令牌；无 PAT 通道） |
| 后端路由 | `pluginRoutes`（`/api/plugins/<id>/`） | `ctx.routes.register`（`/api/apps/<id>/routes/`） |
| 会话流卡 | 动态 route 返回整页 HTML（公钥复制卡） | **不出流内卡**：公钥的查看/复制只有设置页一处（`ui/settings.html`） |
| 外部命令 | 插件进程直接 spawn | 清单申请 `app/process.spawn` → 子进程开 `--allow-child-process` |
| GitHub 域 | gh CLI（外部二进制） | 随包 REST worker（Node 内置 fetch，见「GitHub 通道」） |
| 文件边界 | 无限制 | Node Permission Model：安装目录只读、`app-data/githana` 可写 |
| 令牌存放 | `plugin-data/<id>/config.json` 明文 | 数据目录内 v2 信封加密（`credential` 单行表以 BLOB 存密文，DEK 封在信封里、KEK 在系统钥匙环；`kind: "oauth"`），不进宿主设置表 |

`tools/actions/` 与 `tools/lib/` 的实现基本原样复用：`app.js` 把 App 运行上下文（`dataDir` / 安装目录）当作**第二个参数**喂给各 action 的 `run(input, ctx, options)`，因此实现代码零改动。
唯一的适配点：`tools/lib/exec.js` 的 `checkCwd` 对 `ERR_ACCESS_DENIED` 显式放行（隔离进程许可根之外不能 `fs.stat`，把校验交给 git 子进程）。

## 清单能力

- `app/tools.expose-to-model` — 让模型能主动调用这十个名词工具
- `app/process.spawn` — 开 `--allow-child-process`，跑外部 git 与随包的两个子进程入口（REST worker / 签名 shim）（**需要用户在安装审阅里批准**）
- `app/tasks.manage` — 宿主后台任务面，给 `githana_run(action="watch")` 与 `githana_pr(action="watch")` 的「等到终态」用（**需要用户在安装审阅里批准**）
- `app/ui.clipboard-write` — 设置页的「复制公钥」按钮
- `app/ui.open-external` — 设置页开 GitHub 验证页

**没有 `network` 声明**：那是宿主代发的通道（令牌会穿 IPC）。GitHub 请求由子进程直发，
令牌经 stdin 传给 worker，不出 App 边界（见「GitHub 通道」）。

## 设置页

只贡献**一个**设置页（`contributes.settings.ui.route = /settings.html`），不开 page 卡：
同一页里既登录 GitHub 账号、又管理签名密钥，运行环境明细收在「高级」里。页面用**宿主组件**搭
（`@hana/app-sdk/components`：`AppUiProvider` / `SettingsPage` / `SettingsSection` / `SettingRow` /
`Button` / `Collapse`），而不是手抄样式。

- 清单里 `settings` 只有 `title` + `ui`，**没有 `schema`**：令牌不是宿主设置项，App 自己持有配置
  （APPS.md 的口径是 `schema` / `ui` 至少提供一个，只留 `ui` 合法）。
- 页面只展示，不收集身份参数：Client ID 是本 App 注册的那一个（常量）；提交者名字与邮箱由已登录
  账号推导。**页面没有任何令牌输入框**：OAuth 令牌只由服务端 device flow 拿到，页面只展示
  `user_code`、验证地址与账号摘要。
- 动态读取走 App 自己的已认证路由（`/routes/settings/state`）。
- **surface 凭证**：宿迁把 App 页面挂在租约路径下（`/api/apps/<id>/ui/_surface/<token>/…`），
  页面对自己后端路由的请求不会自动带凭证，页面从自身 URL 路径里取出该 token，
  以 `X-Hana-App-Surface-Session` 头发出（查询串形态 `appSurfaceSession` 优先）。
- 主题：页面先加载组件自带样式（含 Hana 默认 token），再由 `hana-css` 注入宿主当前主题覆盖；
  宿主未注入时回退到公开的 `/api/apps/theme.css`，避免 antd 变量为空导致控件透明。

### 授权与令牌存哪里（不存宿主设置表）

凭据来源是 **GitHub App device flow 授权**（App：`githana-app` / Client ID
`Iv23li0dA1IaFVs6klAc`，固定在代码里）。流程：

1. 设置页点「用 GitHub 登录」→ `POST /routes/actions/oauth/start`；
2. 服务端经 REST worker 调 `https://github.com/login/device/code`（必须带
   `Accept: application/json`，否则回 form-encoded），把 `device_code` 留在服务端内存（key = 随机 `flowId`），
   只把 `user_code` / `verification_uri` / `interval` / `expires_in` 回给页面；
   这一步的上限比其他 REST 更紧（每次 `timeoutMs` 15s，连接失败最多 3 次尝试，worker 外层 20s）：它是用户点完按钮
   正在等的第一屏，超时要尽快变成一句可读的话，而不是一个一直转圈的按钮；
3. 页面按 `interval` 自轮询 `GET /routes/actions/oauth/poll?id=<flowId>`，服务端每次只查一次
   `access_token`；`slow_down` 会把间隔 +5s，`expired_token` / `access_denied` /
   `device_flow_disabled` 直接终止并透出可读原因。**不在服务端起长循环**（App 进程生命周期不稳定，
   长任务还会撞宿主回调超时）；进程重启 → flow 丢失，页面拿 404 后提示重新发起。

页面这一侧的三条纪律（失败要让用户看得出下一步，而不是摊一行英文原文）：

- **按错误类型给下一步**：`/oauth/start` 把超时/传输层失败归成 `code: "timeout" | "transport_error"`
  并回 504。两者提示不同：`timeout` 说明连不上 GitHub、建议检查代理/VPN 后重试；
  `transport_error` 说明连接中断，可以稍后重试。配置类错误（`device_flow_disabled` /
  `incorrect_client_credentials`）直接说重试无用，并把 App 设置页地址摆出来。
- **等待中可中断、可重来**：发起请求带 `AbortController`，「取消」立刻停；验证码过期时按钮显示
  「重新登录」，用户不必等满 15 分钟。
- **交接失败给退路**：剪贴板与开浏览器各自成败、各自回报；验证页地址始终在页面上，另配
  「重新打开」「复制地址」两个按钮。轮询遇到传输层故障会重试 3 次再判失败（授权流程本身仍在服务端
  活着，重新发起会拿到新的 flow，旧的不影响新的）。

令牌**不进** `contributes.settings`，因此不会以明文出现在 `user/preferences.json`。
它由 App 自己的加密后端写进数据目录的 `data.db`（两张表：`settings` 键值表 + `credential` 单行表）：

```
settings(key TEXT PRIMARY KEY, value TEXT /* JSON */, updated_at TEXT)
  account       → { login, name, email }（登录身份的唯一来源）
  author        → { commit, coa: [...], comment, pr }
  gpg           → { alg, fingerprint }（UID 与邮箱从公钥本身解析，不另存）
  gpg-published → { id, fingerprint, stale[] }（GitHub 侧发布状态，密钥记录之外单独一行）

credential（单行表，id = 1）
  kind | alg | cipher(BLOB) | expires_at | refresh_expires_at | needs_reauth | updated_at
```

`value` 是 JSON 文本，读写频率很低，文本在 SQLiteStudio 里直接能看、能 diff、能手改。建表在 `lib/sql/schema.sql`，各条增删改查语句在 `lib/sql/queries/`。
gitconfig 与两个 GPG 文件仍是文件，因为 git 与 gpg shim 按路径直读。

- **令牌保活**：剩余有效期不足 5 分钟时，工具/路由调用前自动用 `refresh_token` 换新
  （`POST https://github.com/login/oauth/access_token`，`grant_type=refresh_token`，
  device flow 签发的令牌刷新**不需要 client_secret**）。刷新单飞（并发调用共享同一个 Promise），
  失败 → 记 `meta.needsReauth` 并清掉进程内令牌，设置页显示「需重新授权」。
  **不降级到其它凭据**（也没有其它凭据）：失败就是失败，后续调用如实报未授权。
- **三平台同一套后端**：系统钥匙环（`@napi-rs/keyring`；Windows 凭据管理器 / macOS Keychain / Linux Secret Service）里只存一条 `hana-githana`/`kek` 的 32 字节 KEK，只用来包 DEK；每个受保护对象自带 DEK，wrapped DEK 与密文封在同一块 v2 信封里（定长头 73 字节，`lib/envelope.js`），`alg = keyring-envelope-v2`。
  钥匙环访问走 `lib/keyring.worker.mjs` 子进程（主进程在 Node 权限模型下不能加载原生 addon）。
- **不匹配就报错**：`alg` 不对时按「不是本机写的」如实报错，不当成未登录，也不自动重建密钥。
- **绝不回落明文**：没有可用后端时保存直接报错，不写明文。
- **跨平台换机行为明确**：`alg` 与钥匙环条目一起界定「这密文是本机（同一用户、同一个钥匙环）写的」；
  换平台或换用户后钥匙环不同、解不开，设置页显示「需重新授权」，而不是静默当未配置。
- **不进宿主设置表**：令牌与其它配置全由 App 自己持有，也没有明文回退；宿主设置表里的对应项与 App 无关，App 既不读也不写它。
- **Client ID 是常量**：本 App 注册的那一个，权限与发布链路都绑在它上面，不开放覆盖；
  设置页只在「高级」里展示当前值。

#### 只支持 GitHub App OAuth（没有 PAT 通道）

凭据只有一种来源：GitHub App device flow 签发的 user access token。设置页没有 PAT 输入框与保存按钮，也没有 `POST /settings/token` 端点。若数据目录里存在非 OAuth 形态的旧记录（没有 `kind: "oauth"`），它**读但不采用**——
不报错、不动文件、不参与任何调用；设置页据此提示「旧版记录」并提供显式清除入口
（`POST /routes/settings/legacy-pat/clear`）。

没有 PAT 通道也不丢能力：`gh` 认证与身份推导由 OAuth 承担；git push 的 https 认证走 App 自写的
**git remote helper**（见「远端凭据（git 传输层）」）——github.com 的远端**不回落系统凭据**，
未登录时 helper 直接给「去设置页登录」的引导；只有非 github.com 的远端才走 git 原生路径与系统凭据。
而 GPG 公钥上传需要账号级 `gpg_keys: write`，只有本 App 的 OAuth 授权能提供。

### 手动档（用户自助）

同一个设置页里另有一组手动入口：**实现只有一份**——端点直接调同一份模块本体
（`lib/gpg-keygen.js` 的 `execute`、`lib/routes/pubkey.js` 的公钥读取），不另写并行逻辑。

| 入口 | 端点 | 实现 |
|------|------|------|
| 清除旧 PAT 记录 | `POST /routes/settings/legacy-pat/clear` | `lib/secret.js` 的 `removeSecretRecord` |
| 登录（device flow） | `POST /routes/actions/oauth/start` | `lib/oauth.js` 的 `startDeviceFlow` |
| 查询登录结果（页面自轮询） | `GET /routes/actions/oauth/poll?id=<flowId>` | `lib/oauth.js` 的 `pollDeviceFlow` |
| 退出登录 | `POST /routes/actions/oauth/revoke` | `lib/oauth.js` 的 `revokeOAuth` |
| GitHub 账号信息 | `GET /routes/actions/identity` | `GET /user`（REST worker）+ `tools/lib/identity.js` 的纯函数 |
| 生成 / 轮换密钥（带二次确认） | `POST /routes/actions/keygen` | `lib/gpg-keygen.js` 的 `execute`（**Agent 工具面不提供**） |
| 查看 / 复制公钥 | `GET /routes/actions/pubkey` | `lib/routes/pubkey.js`（**Agent 工具面不提供**） |
| 补传公钥（本地有、账号没有时） | `POST /routes/actions/gpg/publish` | `lib/gpg-publish.js` |
| 从 GitHub 移除（本机密钥一并清除） | `POST /routes/actions/gpg/unpublish` | `lib/gpg-publish.js` |
| 发布状态 | `GET /routes/actions/gpg/status` | `lib/gpg-publish.js` 的 `publishedInfo` |

轮换密钥不可逆（账号上本 App 发布的那把会被替换），所以按钮先弹确认再执行。

### GPG 公钥自动发布

借 GitHub App 的 `GPG keys: write` 账号权限，密钥生成后自动把公钥上传到 GitHub 账号，
用户不必再手动粘贴。**两端始终一致**：本机有密钥就有对应公钥，反之亦然。

- **生成 = 生成 + 上传（一个动作）**：先快照密钥文件与签名接线，再生成并接线，最后上传；
  上传不成就把本地**整体退回生成前状态**。轮换时这个回滚同样成立：新钥传不上去就继续用旧钥，
  而不是把旧的先删掉。
- **移除 = 远端删除 + 本地同步清除**：远端删成功后同步清掉 `gpg.key.bin`、`.pub.asc` 与隔离
  gitconfig 里的 `user.signingkey` / `commit.gpgsign`（`user.email` / `user.name` 保留）——
  本地不该留一把账号上已经没了的密钥，那会让之后每次提交都签名失败。
- **先加后删**：轮换时先 `POST /user/gpg_keys` 传新公钥，再删旧的。GitHub 允许账号上并存多把
  公钥，先加后删让账号全程都有可用密钥；先删会留一段空窗。
- **删除前核对归属**：先 `GET /user/gpg_keys`，要求 **keyId 相等且远端 key_id 等于记录指纹
  末 16 位**，两条都成立才删。只看 keyId 不够：记录可能来自另一个账号（用户换了登录），
  那里的同号 keyId 是别人的钥匙。指纹对不上一律不动它。
- **只删自己那把**：发布状态记在 settings 表的 **`gpg-published` 行**（`{ id, fingerprint,
  stale[] }`，`uploadedAt` 取该行的 `updated_at`）；`stale[]` 存本次上传成功但旧钥没删掉的残留，
  下次发布或移除时逐条核对指纹后再试。
- **绝不**枚举账号 GPG 密钥后按名字/指纹模糊匹配批量删除——账号上有用户个人正主密钥，
  误删是事故。上传时用的 `name`（`<账号 id>+<login>@GitHana`，如 `61904116+ProjectNyaser@GitHana`）
  只作展示与人工辨认，**不参与删除匹配**：名字在 GitHub 页面上随时可改，只看名字等于把
  「删哪把」交给一个可变字符串。
- 错误映射：`403` → 「App 未授予 GPG keys: write」+ 指向 App 权限设置；`422` → 透出 GitHub
  原文 + 「该邮箱需为账号已验证邮箱」；无 OAuth 凭据 → 「需先完成 GitHub App 授权」
  （不用 PAT 尝试——PAT 通常没有 `gpg_keys` 权限）。

### 安装仍需用户手动完成

需要账号 admin 权限，App 侧无法代劳：装到 **Nyasers** 组织覆盖组织下的仓库；若要往
`liliMozi` 名下的仓库发评论/提 PR，需 **liliMozi 本人** 把 App 装到该账号。App 的访问边界是
「安装所在账号」，仅授权不安装无效。

## 构建与交付面

源码树与交付树分开：**`dist/` = App 安装目录形态**（宿主读它根下的 `manifest.json` + entry），
由 `scripts/build-app.mjs` 以**白名单**组装；`pack.mjs` 只从 `dist/` 出包。

```bash
pnpm install          # openpgp / zod / react 19.2.4 / react-dom 19.2.4 / @rspack/core / @hana/app-sdk（仓库内 tgz 快照）
pnpm run build        # 组装 dist/（先清空，再依次构建产物 + 拷静态交付件）
pnpm run build:ui     # 只构建设置页产物：ui/src/settings.jsx → dist/ui/settings.bundle.*
pnpm run build:server # 只构建服务端单入口：app.js → dist/bin/app.mjs
```

**构建产物直接落 `dist/`**（build-ui / build-server / build-entries 都写这里），没有 `build/` 中转层：
交付面就是它们的产物落点，中间那一层只会让“产物到底在哪”多一个需要判断的间接层。
注意三个 `build:*` 子命令产出的是 dist/ 的**一部分**，单独跑会与其它产物共存；
要一个完整交付树请跑 `pnpm run build`（它先清空 dist/）。

**构建期依赖不进包**：`@rspack/core` 是打包器，只在构建主机上跑，字节不进 `dist/`，
所以既不用系统上的构建工具（也就没有"构建主机得装对版本"的外部要求），
也不进第三方通知（只列**代码进交付面**的组件，见 `scripts/derive/thirdparty.mjs` 的边界）。
`openpgp` 与 `zod` 与上述不同：它们以**运行期独立库文件**（`bin/openpgp.min.mjs` /
`bin/zod.min.mjs`）随包，所以列在通知里。

**交付树是「单入口 + bin」形态**：服务端代码打成 `bin/app.mjs` 一个文件，
入口与另两个 spawn 出去的独立入口（`rest.worker.mjs` / `gpg.shim.mjs`）同层
——`bin/` 的语义就是「装到机器上要跑的东西」。三个入口**都是压缩后的单入口 ESM**
（`build-server` 打 app，`build-entries` 打另两个），形态一致。两份库文件以独立文件形态
放在同层，入口在**运行期** import 它们（不内联）：一份顶多份，也让 LGPL §4(d)(1) 有落点。
`openpgp.min.mjs` 是 `bin/` 下唯一不做压缩的（上游原件、合规要求原样）；`zod.min.mjs` 则由
`build-entries` 从 `node_modules/zod` 打成单文件（发行物本体是上百个 ESM 模块的目录树）。

```
dist/
  manifest.json  NOTICE  THIRD_PARTY_NOTICES.md
  bin/app.mjs             ← 服务端单入口（`.mjs` 自带 ESM 语义，不附 package.json）
  bin/rest.worker.mjs     ← GitHub REST 执行体（零依赖，仅用 node 全局）
  bin/gpg.shim.mjs        ← 签名 shim（OpenPGP.js 为运行期相对 import）
  bin/openpgp.min.mjs     ← OpenPGP.js 库文件（上游 dist 原样，两个入口共享）
  bin/zod.min.mjs         ← zod 库文件（build-entries 打成单文件，app.mjs 运行期共享）
  assets/
  ui/                     ← settings.html + 设置页产物（平铺）
```

**为什么打成单入口**：交付面是「装到机器上要跑的东西」，而不是「源码树的形状」。把 `index.js` +
`lib/` + `tools/` 几十个源文件原样随包，代价是交付面里混着源码、还要为了解析规则随带一个
`package.json`（没有它 Node 把 `.js` 当 CJS，入口 import 直接报错）。单入口把服务端收成一个文件，
这两样都不必再带。

**为什么叫 app 而不是 index**：单入口的名字应该回答「这是什么」——它是 App 主体，不是一份
目录下的默认页。DSHana 的入口叫 `bin/index.mjs`，但那是它**两份东西**（主体 + 受管 runtime）
之间的一层静态转发壳，用来绕开「rspack 产出的入口带数字 id、每次构建都变」。本 App 没有第二份，
也没有那层壳，直接产出主体 `app.mjs`——照搬 `index` 会把别人的补丁当成形态。

> ⚠ bundle 有一个真陷阱：**`import.meta.url` 默认会被固化成构建机的绝对路径**
> （`file:///H:/…/tools/lib/bin.js`），在用户机器上不存在。而入口位置正是工具面定位安装根的
> 根据。`build-server.mjs` 因此显式关掉这个固化（`module.parser.javascript.importMeta: false`），
> 保留运行时语义。这个坑在源码树里跑不出来（那时路径恰好是真的），只有装机后才暴露——
> 所以「产物形态的改动必须真机验收」不是口号。

**为什么是白名单而不是排除表**：源码树里多出什么，黑名单就漏什么（本地规划文档、设置页源码都很容易被
顺带打进包）。逐个点名后，要进包必须在名单里，源码树里多出什么都不影响包。

**产物目录是构建中间产物**（见 `.gitignore`）：

| 目录 | 内容 | 生成者 |
|------|------|--------|
| `dist/` | App 交付树（= 安装目录形态），**产物直接写它内部** | `scripts/build-app.mjs`（调 build-ui / build-server / build-entries） |

源码与产物不混在同一层：`ui/src/` 是源，`dist/ui/` 是进包的那一份。
**出包时 `pack.mjs` 会无条件重新组装**，所以不必记得先构建，包里那份必然等于当前源码的产物。

## 脚本组织

`scripts/` 按域分目录，共用原语在 `shared/`：

```
scripts/
  shared/          root（向上找仓库根）/ run（直跑判定）/ args（命令行）/ err-text
  derive/          派生任务表：从某个源推导、写回目标文件；apply 与 --check 二态
  dev/             本地开发循环（install-local）
  probe/           查宿主能力面（host-surface）
  *.mjs            命令面入口：fetch-vendor / build-ui / build-app / selfcheck / pack / index
  hana-app-tools/  官方作者工具的原样拷贝（收录判定见其 README）
```

**为什么有 shared**：仓库根定位、直跑判定、参数读取这几件事若各写各的很容易漂
（有的数 `..` 层数、有的只认 `--x v` 不认 `--x=v`）。收敛成一处，新增脚本只 import。

**`derive` 的口径**：凡「能推导 + 被抄了多份 + 抄漏会坏」的事实都进那张表（当前两项：主清单版本
→ `package.json#version`、实装版本 + 仓库持有的法条正文 → `THIRD_PARTY_NOTICES.md`）。只写"这个文件
该长什么样"，比较与写回由框架统一做；`--check` 只读不写，CI 用它当门禁。人不定的东西不进表
（如 `NOTICE` 的措辞——它只有仓库 URL 会漂，手改即可）。

```bash
pnpm run derive         # 全部写回
pnpm run derive:check   # 只校验（CI 门禁）
pnpm run check:all      # 构建 + 自检 + 派生门禁 + vendor 门禁
```

**开发循环**（每次都走，所以做成命令而不是 README 里的手工步骤）：

```bash
pnpm run pack --target win32-x64 --out /tmp/out
pnpm run install:local -- --zip /tmp/out/githana-v<版本>-win32-x64.zip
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

## 第三方许可

许可面只有三件（对齐 DSHana 的形态）：

| 文件 | 位置 | 内容 |
|------|------|------|
| `LICENSE` | **只在仓库**，不进包 | 本项目 MPL-2.0 全文 |
| `NOTICE` | 仓库 + 包根 | 本项目声明（受 MPL 约束 + 获取副本的地址 + 源码位置） |
| `THIRD_PARTY_NOTICES.md` | 仓库 + 包根 | 第三方组件清单 + **各自的许可正文全文** |

**包里不带 `LICENSE`，为什么合规**：MPL §3.1 的原文要求是「告知接收方源码形式受本许可约束，
**以及如何取得副本**」——不是「把副本随包带上」。这两件事由 `NOTICE` 的头两句履行（声明受 MPL
约束 + 给出 `https://mozilla.org/MPL/2.0/`）。仓库里那份 `LICENSE` 服务的是源码形式。

**一份 TPN 讲完第三方**：组件清单与各自的法条正文同处一文件，没有散装的 `licenses/` 目录。
「一份汇总 + 一目录散装」会把同一件事拆成两个落点，读的人得在两处对照。

**它入库，由 `derive` 生成**：与 DSHana 同形。「不入库、由 pack 现渲染」只适用于「包内容随 target 变」的情形；
当前无内嵌二进制、各 target 交付内容相同，因此直接入库、随交付树进包。

```bash
pnpm run derive            # 全部写回（含重生成 THIRD_PARTY_NOTICES.md）
pnpm run derive:check      # CI 门禁：拦住「改了版本/组件却忘了重生成」
```

### 它只列**本包真的分发**的组件

判据是「代码进不进交付面」，不是「是不是依赖」。当前七项：构建期内联的 `@hana/app-sdk`
(Apache-2.0) / `react` / `react-dom` / `scheduler` / `react-is` / `use-sync-external-store`（均 MIT），
与随包独立库 `openpgp`（LGPL-3.0-or-later）。

这里有个容易踩的坑：**`@hana/app-sdk` 自带一份 91 KB 的 `THIRD_PARTY_NOTICES.txt`（82 个包）**，
它描述的是 SDK 的 `app-ui.js` 产物（antd 生态全家桶）。本 App 只内联它的 `components` / `ui` 入口，
antd 一个字节都没进包——整份搬运就是陈述不成立的事实。所以那份文件只作**构建期数据源**
（取 SDK 内联的那两个包的版本），不随包、也不当通知发。

### 法条正文的来源

原文存 `scripts/derive/licenses/`（**开发件，不随包**），拼接时只 `trimEnd()`，不改正文：

- `apache-2.0.txt` / `mit-meta.txt` / `mit-zod.txt` / `lgpl-3.0.txt` / `gpl-3.0.txt` —— 由仓库持有。
  上游不提供或不随包：SDK tarball 无 Apache 正文；react 不随包；OpenPGP.js 与 zod 的库文件不自带 LICENSE 附属件。
- LGPL 与 GPL 成对：LGPL §4(b) 要求两份正文都在场（LGPL 条文引用 GPL）。
- 可与实装对齐的已核对过：`mit-meta.txt` 与 react/react-dom/scheduler 的 LICENSE 逐字节相同
  （同是 Meta 那份 1088 字节），`lgpl-3.0.txt` 与 OpenPGP.js 的 LICENSE 逐字节相同；
  `mit-zod.txt` 是 zod 的 LICENSE（Copyright (c) 2025 Colin McDonnell），正文同是标准 MIT，
  差异只在版权行。

### LGPL 组件（OpenPGP.js）的合规落点

OpenPGP.js 是包里唯一的 LGPL 组件，以**一份独立、可替换的库文件**（`bin/openpgp.min.mjs`）随包：
两个入口在**运行期**用相对路径 `import` 它，它的代码不被合并进入口。这个形态对应 LGPL §4(d)(1)。

为什么不内联：内联进 bundle 后，库与其消费者分不开，只能走 §4(d)(0) 的**重组路径**
（需要交付可重新组合的 Minimal Corresponding Source 与 Corresponding Application Code）。
独立库文件则直接满足 §4(d)(1) 的「接口兼容即可替换」。这不是合规硬性选择（两条路都合法），
而是选一条对自己与下游都更轻的路：一份库文件顶掉两份内联副本，包体更小，替换也不用重构建。

`build-app.mjs` 在每次构建时以 sha256 断言投影进 `dist/bin/` 的那份与
`node_modules/openpgp/dist/node/openpgp.min.mjs` 逐字节相同——“原样未修改”因此是可验证的事实，
不是声明。具体条款映射（§4(a)～§4(e)）写在 `THIRD_PARTY_NOTICES.md` 的 LGPL 段。

## 运行时依赖（git）

本包不内嵌任何二进制。唯一的外部可执行文件是 git，由宿主提供：

| 平台 | git 来源 | 用户要做什么 |
|------|---------|--------------|
| Windows | 宿主自带 `<HANA_ROOT>/resources/git`，已进 PATH | 无 |
| macOS / Linux | 系统 PATH 里的 git | 无 |

签名、GitHub REST 请求、App 身份换 installation token 都不需要外部二进制：签名由随包的纯 JS shim
（`bin/gpg.shim.mjs`）完成，GitHub 域与签发服务都由随包的 `bin/rest.worker.mjs` 直发（AppHost 的
Node Permission Model 会拒掉进程内 fetch 的 DNS，所以联网走补了 `--allow-net` 的 worker 子进程）。
所以 `vendor/sources.json` 的组件表为空，`vendor/bin/` 不存在也是合法状态（不是“少抓了”）。

git 的 `LICENSE.txt` 在宿主安装目录里，不由本包再带一份。构建脚本解压 tgz / zip 走
`scripts/lib/archive.mjs`（`node:zlib`），不依赖系统的 tar / unzip。

**每个组件目录只留运行时需要的文件**：落盘把上游 `remove/*` 的内容平铺到组件根，最终形态是
`vendor/bin/<平台>/<组件>/<exe>`。上游产物里那些 `share/`（man 手册）、`LICENSE`、卸载器、
`include/` 都裁掉，不靠随包拷贝转运许可文本（许可面统一走 `THIRD_PARTY_NOTICES.md`）。

**许可面不在打包期改动**：`THIRD_PARTY_NOTICES.md` 由 `derive` 生成并入库，随交付树进入暂存；
仓库里那份就是包里那份。只有当「包内容随 target 变」时，才需要 pack 现渲染 + 按组件裁剪 `licenses/`；
当前各 target 交付内容相同，所以走「入库随包」这条路。

布局与解析：

- 布局是数据：`vendor/bin/<platform>-<arch>/<component>/<exe>`（`vendor/sources.json` 声明来源与 sha256）。
  运行时二进制统一收在 `vendor/bin/` 下，与元数据分层：`sources.json` 与 SDK 快照在 `vendor/` 根，
  所以 `.gitignore` 只需一行 `/vendor/bin/`（不必用 `!` 逐条翻案）。
- 解析是代码（`tools/lib/bin.js`）：**宿主内嵌 → 随包 vendor → 系统 PATH**。
- **探活不用 fs 用 spawn**：AppHost 开了 Node Permission Model，宿主 resources 在许可根之外，
  `fs.statSync/existsSync` 一律 `ERR_ACCESS_DENIED`；但 `app/process.spawn` 开的是子进程，
  **外部命令不继承该模型**。所以判存在性的方式是「跑一次 `--version`，能起来就算有」。
  只看 `HANA_DESKTOP_RESOURCES_PATH` 的写法在 v2 里必然失效（AppHost 不传它）。
- 按需重建：`node scripts/fetch-vendor.mjs [--platform <key>] [组件…]`。
  **不点名时只拉当前平台**（`process.platform`）：开发机只需要自己的那份，其他平台是 CI 的事。
  当前 `sources.json` 组件表为空（无内嵌二进制），所以本脚本在正常仓态下是空操作；
  解压分支（targz / zip）保留供将来需要内嵌二进制时复用。
- CI：`.github/workflows/ci.yml` 三平台矩阵各自 `pnpm run check`
  （构建设置页 UI + selfcheck）；出包与发版在 `.github/workflows/release.yml`（tag `v*` 触发）。
  官方 creator 不在本仓，所以用一个零依赖的
  `scripts/selfcheck.mjs` 兜住结构门槛
  （manifest 字段与 route 文件存在性、全部服务端 JS 语法、入口与库就绪性）。

## 跨平台与市场包（只有一个包，但它是全平台的）

**App 是 Web 应用，跨平台靠运行时解析，不逐平台出包**：

```
宿主内嵌 git（<HANA_ROOT>/resources/git，spawn 探活）
  → 本平台 bin/<platform>-<arch>/（若声明了随包组件）
    → 系统 PATH（git）
```

签名、GitHub REST 与 App 身份换 installation token 都不依赖外部可执行文件（纯 JS shim + REST worker）；唯一的外部依赖是 git。除此之外没有平台分支、没有平台二进制、没有“macOS 上还差个 gpg”这类运气面。

（**仅指可执行依赖这一层**：凭据与私钥的保护在三平台上走同一条路——`@napi-rs/keyring` 系统钥匙环里的 KEK + v2 信封加密。
Linux 需要 Secret Service（或 keyutils）可用；不可用时明确报错，不降级。）

- CI 的 release 流水线**只出一个 `universal` 包**，**进市场的也只有它**。它带的东西有两类：
  `vendor/sources.json` 声明的随包组件（**当前组件表为空**），以及 `@napi-rs/keyring` 六个平台的
  预编译二进制（win32 / darwin / linux × x64 / arm64）。运行时就近解析属于自己的那份。
- 原生模块让“产物与构建机无关”不再自动成立，所以平台集由 `--target` 决定而不由构建机决定：
  `package.json` 的 `pnpm.supportedArchitectures` 声明三 os × 两 cpu，在 ubuntu runner 上就能把六份
  二进制装齐，`build-app` 再按 target 点名投进 `dist/bin/node_modules/@napi-rs/`，缺一个直接拒包。
- release 一次出七份：六个平台包（各 1.2–2.3 MiB，只带本平台的钥匙环二进制）与一个 universal
  （5.5 MiB，六份全带）。市场条目只指 universal——`index.v2.json` 的条目只有 `archive.url`
  一个地址，没有平台维度，宿主无法按机器选包；平台包作为 release 资产存在，供按机器取件、
  自建分发或手动安装的人。
- `node scripts/pack.mjs --target <platform>` 单独出一条时只留该平台的 vendor 与钥匙环二进制。
- 包体大小不在包内解决：六份钥匙环二进制未压缩共约 11 MB，universal 包 zip 后 5.5 MiB。
  宿主侧的包限制偏紧时，抬限制比裁包合理。

## 出包与市场清单

```bash
pnpm run pack  --target universal         # → releases/<id>-v<ver>-universal.zip
                                          #   + .sha256 + .entry.json（索引构建器的输入）
pnpm run index                            # → index.v2.json（市场清单）
```

- `pack.mjs` 自带最小 ZIP 写入器，**不依赖官方包工具**；官方静态校验器可用时会作为额外关卡（不可用则标 `unverified`，不假装通过）。
- `.entry.json` 不能漏：索引构建器只吃这种文件。它的 `archive.url` 写 `{{BASE_URL}}` 占位，由 `build-index.mjs` 换成真实下载基址。
- **索引的限制**：`index.v2.json` 的条目只有 `archive.url` 一个地址，**没有平台维度**，构建器按 `kind:id` 分组——所以清单只放 universal（它本身已是全平台的）；平台包（如有）作为 release 资产按名取用。选非 universal 时脚本会警告。

## 安装与更新（走发行包）

```bash
pnpm run pack --target universal   # → releases/githana-v<版本>-universal.zip（+ .sha256 / .entry.json）
```

安装：把 zip 交给宿主的安装入口（与 `.skill`、插件目录同一条安装路由），或从市场装对应的 release。
宿主会弹确认卡逐条列出申请的能力（APPS.md：安装来源 → `stageInstall` 管线），批准后落到
`<HANA_HOME>/apps/<id>/`。

没有源码镜像那一步：`pack.mjs` 自己暂存净包（末级目录名 = `manifest.id`），直接从源码目录出包；
`node_modules` 是构建期的东西，不进包。手把目录塞进 `apps/` 只是兜底，会以「未登记」出现在
市场「已安装」→「待批准」，需要在那里批准。

## 目录

下面是**源码树**。服务端那几项（`app.js` / `lib/` / `tools/`）是源码，**不进包**：
`build-server` 把它们打成单入口 `bin/app.mjs`，交付树里只有一个服务端文件。

```
manifest.json            # manifestVersion 2 + capabilities + settings（title + ui，无 schema）；entry 指向产物 bin/app.mjs
app.js                   # apply(ctx)：注册 10 个名词工具 + 3 组路由；disposer 收尾（源码，bundle 后进 bin/app.mjs）
tools/                   # 10 个名词工具入口（githana-git/-repo/-pr/-issue/-release/-run/-workflow/-cache/-label/-api）
                         #   + actions/（一个 action 一个文件，按组分子目录）
                         #   + lib/（surface / verbs / params / gh / pr / issue / repo / ci / release / label
                         #     / exec / rest / rest.worker / context / bin / remote-helper-shim
                         #     / git-remote-helper / identity / github / sign-shim）
skills/githana/SKILL.md  # 随包手册：逐 action 参数 + 什么时候用 + 能力边界与逃生门（工具描述只留路由信息）
lib/db.js                # 本地 data.db（settings 键值表 + credential 单行表）；建表在 lib/sql/
lib/prefs.js             # 署名偏好（author 行：commit / coa / comment / pr）
lib/secret.js            # 凭据加密存储（OAuth only；系统钥匙环 KEK + v2 信封）
lib/envelope.js          # 信封加密：KEK 包 DEK，密文自包含（v2）
lib/keyring.worker.mjs   # 钥匙环子进程（主进程加载不了原生 addon；随包投到 bin/keyring.worker.mjs）
lib/oauth.js             # GitHub App device flow 授权 + 令牌保活（刷新单飞）
lib/app-auth.js          # 向签发服务换 installation token（App 身份调用 GitHub API）
lib/gpg-keygen.js        # 隔离签名身份：生成/轮换密钥 + 写隔离 gitconfig（仅设置页动作）
lib/openpgp-key.js       # OpenPGP.js 密钥生成/存取（私钥密文 gpg.key.bin + 公钥 gpg.key.pub.asc）
lib/gpg-publish.js       # GPG 公钥发布/轮换（先加后删；删除前核对指纹，只动自己那把）
lib/routes/status.js     # 环境状态端点（账号状态 / 二进制版本 / REST 通道 / 公钥 / 发布状态）
lib/routes/settings.js   # 设置页数据端点（state / legacy-pat/clear）
lib/routes/actions.js    # 设置页「手动档」端点（oauth/* / keygen / gpg/* / identity / pubkey）
lib/routes/pubkey.js     # 公钥数据读取（无端点）：状态端点 / 设置页动作共用
ui/settings.html         # 设置页（contributes.settings.ui.route）：账号 + 签名密钥 + 高级明细
assets/icon.svg          # App 图标
vendor/                  # 内嵌运行时：bin/<平台>/（二进制，不入 git）+ sources.json（声明）+ hana-app-sdk/（SDK 快照）
scripts/                 # 分域：build（组装/出包）/ derive（派生同步）/ dev（本地装机）/ probe（能力面）
  shared/                #   共用原语：root（仓库根）/ run（直跑判定）/ args（命令行）/ err-text
  derive/index.mjs       #   派生任务表（版本对齐、SDK 声明同步），apply 与 --check 二态
  dev/install-local.mjs  #   把本地包装进宿主（卸载→提交→确认→等路由应答）
  probe/host-surface.mjs #   查宿主能力面（SDK 契约 / 宿主 bundle 里的字面）
```

## GitHub 通道（自写 REST，无外部二进制）

GitHub 域的请求不经 gh CLI：由随包的 `bin/rest.worker.mjs` 在子进程里用 Node 内置 `fetch` 直发。

- **为什么必须是子进程**：App 的 `apply()` 跑在 AppHost 子进程里，那个进程开了 Node Permission Model
  且没有 `--allow-net`（宿主按清单能力只给 `--allow-child-process`），进程内的 `fetch` 会被运行时拒在
  DNS 那一步（实测 `getaddrinfo ERR_ACCESS_DENIED api.github.com`）。`app/process.spawn` 授权下起的
  外部进程不继承该模型，因此能绕开该模型联网。
- **为什么 spawn 时要显式补 `--allow-net`**：Node 26 的 `--permission` 会经 **NODE_OPTIONS 传染给
  子进程**（子进程继承权限模型），而放行项不会跟着走。清 NODE_OPTIONS 无效（父进程里已生效）。
  所以 `tools/lib/rest.js` 在自己 spawn 的 argv 里显式开这扇门——它不是新增清单能力，是运行时层面
  的旗标。`--allow-net` 只在权限模型下合法（单独给会报 `ERR_MISSING_OPTION`），故按
  `process.permission` 判在不在。
- **白名单在 worker 内自查**：`--allow-net=<host>` 的收窄语法在 v26.8.1 **不生效**（实测
  `--allow-net=api.github.com` 下请求 example.com 仍成功）。运行时的门只能全开，所以 worker 把门
  收窄到 `api.github.com` / `github.com` / `uploads.github.com`（资产上传端点另在一个域），
  其余一律在发请求前拒。
- **重定向逐跳校验**：不用 `fetch(..., { redirect: "follow" })`——那等于把起始 URL 的白名单作废，
  任意一个 302 都能把请求引到别处（`/repos/{o}/{r}/tarball/x` 就 302 到 `codeload.github.com`）。
  用 `redirect: "manual"` 手工跟，**每一跳**都过白名单（另含 `codeload.github.com`、
  `release-assets.githubusercontent.com`、`objects.githubusercontent.com`，以及
  `*.blob.core.windows.net` 这条**后缀**——Azure 存储账号在子域位，精确匹配列不全），跳数上限 5；
  离开 `api.github.com` 后不带走 `Authorization`（内容域不需要凭据）。
- **二进制通道**：请求带 `file`（本地路径）→ worker 用 `fs.createReadStream` 作 fetch body 并显式带
  `Content-Length`；请求带 `toFile`（本地路径）→ 响应流式写盘，不按 UTF-8 解码、不截断。
  这两条路要读写本地文件，所以 `rest.js` 在 spawn 时按请求里的路径补 `--allow-fs-read` /
  `--allow-fs-write`（**按目录**，与 `--allow-net` 同一个门槛：只在权限模型下合法）。
  发布资产的 upload / download 与 run 的 download 走的就是它。
- **无正文响应是一等公民**：204/304/HEAD 没有 body，`res.body` 为 `null`。这类响应按
  `{ ok: true, json: null, text: "" }` 回报，不是错误——DELETE 成功（删评论 / 删分支）本来就是 204，
  当成错误会让调用方去重试一个已经成功的写操作。
- **只重试“没到服务端”的连接层错误**：DNS 失败 / 连接被拒 / 连接超时。已拿到响应后的错误
  （包括 `UND_ERR_SOCKET`、超时）不重试——那时代码可能已经生效，重试 POST 会双写。
- **一次调用一批请求**：worker 无状态，一次工具调用的全部 HTTP 请求打包成数组交给它、顺序执行、
  返回结果数组（`githana_pr(action="view")` 的「PR 详情 + reviews」正好一批）。不做长驻进程：它没有需要保留的状态，
  而长驻要背生命周期收尾。
- **令牌边界不变**：REST 侧仍只在 App 进程内存与 worker 之间流转（经 stdin 传，更不进宿主 IPC）。
  git 侧的凭据走另一条路（自写的 git remote helper 自己读 `data.db` 的 `credential` 表密文，用系统钥匙环的 KEK 拆开信封，
  见「远端凭据（git 传输层）」）：两条都不落磁盘明文、不进宿主设置表。
  OAuth 的两个端点在 `github.com` 且不校验 Authorization，给它固定占位值即可（真令牌不出这道门）。

### 与 gh CLI 的两处真实行为差异

替换 gh 不是无损换皮，这两点不藏：

1. **不做「自动推分支」**：`gh pr create` 在分支未推送时会先帮你推；REST 不会。本实现因此**显式报错
   并引导先 push**，不静默失败也不悄悄退回去。
2. **`reviewDecision` 是推导的**：那是 GraphQL 专有字段，REST 没有等价单值。由 `GET /pulls/{n}/reviews`
   的评审记录聚合出「审查状态」，输出里注明它是推导值。

### App 角标（本次改造的目标）

GitHub 的 App 角标读 `performed_via_github_app`。实测：**只有走 REST 建 PR 才写这个字段**
（`POST /repos/{o}/{r}/pulls`），走 GraphQL 的 `createPullRequest`（即 `gh pr create` 的实现路径）不写。
改用自写 REST 后角标成为稳定行为。

归因字段只在 **issue 表示**上（`GET /issues/{n}`）；`POST /pulls` 与 `GET /pulls/{n}` 的响应体**都不带**
它（实测）——UI 角标读的就是 issue 表示，所以 `githana_pr(action="create")` 完成后单独查一次。

## 提交者身份推导

`GET /user` 返回 `{ id, login, name }`（该端点**不需要任何权限**）。名字走三级链：

   显式 name 参数 → user.name → login

`login = ProjectNyaser`、`name = Nyaser` 时，隔离 gitconfig 写 `user.name = Nyaser`；
邮箱固定为 `{id}+{login}@users.noreply.github.com`。同一组纯函数（`tools/lib/identity.js` 的
`deriveNameFromUser`）同时供 `lib/gpg-keygen.js` 与 `/routes/actions/identity` 使用，
两处不会跑偏。

### 提交人与共同署名

设置页的「身份」区块按用途决定「谁来做这件事」，落在 settings 表的 `author` 行
（`{ commit, coa[], comment, pr }`）：

- 提交（`commit`）：`user`（隔离 gitconfig 里的用户，提交带 OpenPGP 签名）或 `app`（`githana-app[bot]`，
  由 GitHub 生成提交并代签，Verified）。
- 共同作者（`coa`）：`Co-authored-by` 的组合，可取 `user` / `app` / `agent`，与作者相同的项不会重复署名。
  已有的 trailer 由工具接管：抹掉后按设定重写，被丢弃的行以 warning 回传。默认 `user` + `agent`。
- 评论（`comment`）：`user` 或 `app`，决定 `githana_pr` / `githana_issue` 的 comment 以谁的名义发出，
  默认 `app`。
- 拉取请求（`pr`）：`user` 或 `app`，决定 PR 以谁的名义创建；选 `app` 时用 installation token，
  作者显示为 `githana-app[bot]`。默认 `user`。

工具调用不接受 `via` / `coAuthors`：传了会直接报参数错误，署名与身份一律跟随设置。

两个固定实体的身份与用户身份不同源：

| 实体 | name | email |
|---|---|---|
| HanaAgent | `HanaAgent` | liliMozi 注册的官方账号地址 |
| GitHana App bot | `githana-app[bot]` | `340878445+githana-app[bot]@users.noreply.github.com` |

bot 的 email 是 GitHub App 的 noreply 格式 `{bot user id}+{login}@users.noreply.github.com`；
App id 5271075、slug `githana-app`，bot user id 340878445 取自 `GET /users/githana-app[bot]`。

PR 作者的归属由设置页的「拉取请求」身份决定：选 `user` 时是已登录用户（用户令牌创建），选 `app` 时用 installation token、作者为 `githana-app[bot]`。GitHub 的 PR 作者由发请求的令牌决定。

### API 提交（Verified 的 bot 提交）

本地提交的 bot 作者无法 Verified：bot 账号不能挂签名公钥，用用户密钥签又只会是 Unverified。
GitHub 只在请求认证为 App 且不带自定义 author / committer / 签名时代签，所以在设置页选 App bot
后，commit 改走 Git Data API：

- 私钥只放在公共签发服务上：客户端默认用 `https://githana.nyase.ru`，不需要配置；服务端用用户的
  GitHub 令牌验明身份、校验他对目标仓库有 push 权限，再签发 installation token。每个用户只需把
  `githana-app` 安装到目标仓库。地址写死在 `lib/app-auth.js`；self-host 需要改那个常量并重新
  打包，然后把 `worker/` 部署到自己的 Cloudflare 账号（见 `worker/README.md`）。
- 使用公共签发服务意味着那张 GitHub 用户令牌会发送到 `githana.nyase.ru` 做身份与 push 权限校验：
  服务运营方（或服务被攻破时）可以拿它代你调用 GitHub。服务端代码就在 `worker/` 里，部署到
  自己的 Cloudflare 账号即可完全避开这个信任假设；签发地址只接受 https（回环地址除外）。
- App 需已安装到目标仓库且有 `Contents: write`；
- 本地分支必须与远端 tip 一致，否则拒绝（避免把远端历史改成分叉）；
- 变更取自 index（传 `paths` 时先 `git add`，不传就用已暂存内容），上传 blob 后以 App 身份建
  tree / commit，不传 author / committer，GitHub 自动代签；内容一律经 git 读取，不直读文件
  系统（宿主权限模型只给 App 自己的目录读写权，用户仓库不一定在里面）；
- 完成后本地分支快进（fetch + merge --ff-only）；`details.verified` 回报 GitHub 的验证结果。

`amend` / `allowEmpty` 在 API 通道不支持。代签链路在 `lib/app-auth.js`（向签发服务换 installation token，进程内缓存）；签发服务在 `worker/src/index.mjs`。客户端不需要额外共享密钥。

同一份 installation token 也用于评论与 App 身份的 PR：`githana_pr(action="comment")` 与
`githana_issue(action="comment")` 按设置页的「评论」身份发言，默认 `githana-app[bot]`；
`githana_pr(action="create")` 在「拉取请求」身份选 `app` 时同样用 installation token，作者为 `githana-app[bot]`。

## 签名隔离机制

私钥只落 `app-data/githana/gpg.key.bin`（v2 自包含信封，DEK 封在文件里、KEK 在系统钥匙环），签名/验签不碰用户个人 GPG 环，也不依赖
任何 gpg 二进制：

1. **keygen 侧**：`lib/gpg-keygen.js` 用 OpenPGP.js 现生成 ed25519 密钥，armored 私钥经信封加密
   落盘（与 OAuth 凭据同一套，见 `lib/envelope.js`）。
2. **签名侧（git）**：隔离 gitconfig 写 `user.signingkey` / `commit.gpgsign=true`；`gpg.program` **不写文件**，
   由 `buildBinEnv` 每次 spawn 按当前安装现算并用 `GIT_CONFIG_*` 注入，同时注入
   `GIT_CONFIG_GLOBAL` / `GIT_TERMINAL_PROMPT=0` 与 `GITHANA_KEY_FILE`（后者告诉 shim 密钥在哪）。
   注入的目标是一个 `.cmd` / `.sh` 包装脚本（运行期写在 dataDir 的 `.runtime-tmp`，每次 spawn
   现写，不跟密钥、凭据那些长期文件混在一起），内含现算的宿主 node 路径与
   `bin/gpg.shim.mjs`（见 `tools/lib/sign-shim.js`），因为 git 的 `gpg.program` 不接受带参的命令行。

shim 是纯 JS 的独立进程：它从 `GITHANA_KEY_FILE` 读密钥文件、按 v2 信封解开（wrapped DEK + 系统钥匙环 KEK；只读这份文件与钥匙环，不读数据库）、用 OpenPGP.js 签/验，
按 git 的接口契约把状态写到 `--status-fd`。签名前它会核对 git 传来的签名者选择
（`-bsau` 的 selector，即 `user.signingkey`）是否指向本机这把密钥（指纹 / 长短 keyID / uid / 邮箱
任一写法均可），对不上就报 `FAILURE sign` 并退 2——不让“指定的身份”与“实际签名者”不一致。
它运行期 import 同目录的 `openpgp.min.mjs`（不内联，见「第三方许可」）。

运行时注入的 `gpg.program` 不落文件（文件里的绝对路径会被安装位绑死，换布局即失效）；
GitHub 域的令牌也不落文件（REST 侧经 stdin 传给 worker；git 侧由 remote helper 自读
`data.db` 的 `credential` 表密文，用系统钥匙环的 KEK 拆开信封，见「远端凭据（git 传输层）」）。