# 传输层：git 与 GitHub 两套通道

两条通道各管一半，互不共用凭据：**git 的传输层**由本 App 自写的 remote helper 接管，
**GitHub REST / GraphQL** 由随包的 `bin/rest.worker.mjs` 在子进程里直发。两条都不碰外部二进制，
也都不把令牌写到磁盘明文。

## 远端凭据（git 传输层）

访问 github.com 的 git 动作（`push` / `fetch` / `pull` / `clone` / `ls-remote`）走 **本 App 自写的
git remote helper**：git 把整条传输层交给 `git-remote-githana`（源码在 `entries/git-remote-helper.mjs`，
helper 自己解令牌、自己发 HTTPS。**git 全程不接触令牌**，也**不触达 git 的凭据子系统**——
所以本机已有系统凭据时不会有另一份先应答，push 成功后也不会有任何 helper 的 `store` 被调用。

- **取侧一次 fetch 的固定成本约 5–7 秒，不要再打它的主意**：实测同一个进程连发两次
  `GET /Nyasers/<repo>.git/info/refs?service=git-upload-pack`：首次 7.0s（握手 + 请求），
  复用连接 3.0s，闲置 6 秒后 5.7s。即握手占约 4 秒，而**即使连接是热的，一次请求也要 3 秒**
  （body 只有 3.7KB，纯 RTT）。所以把 git 传输也接进常驻 REST worker（理论上能省那 4 秒握手）
  不划算：那等于让 helper 把整个 pack 双向流转经 worker 的 IPC，push/clone 这种大流量的地方
  会先撑不住，收益上限只有几秒。提交后的本地快进因此保持“走自己的 helper 进程 + 有截止线、
  跑不完就留后台”。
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
  **不进** git 子进程的 env：helper 自己读 `data.db` 的 `credential` 表密文，用系统钥匙环的 KEK
  拆开信封（`lib/envelope.js`）——它只读这一张表和钥匙环，不读库外任何东西。
- 不改主机文件：上面那些前缀改写都走 `GIT_CONFIG_*` 机制（与 `gpg.program` 同一套注入口），
  `git remote -v` 看到的仍是原 URL。
- 注入范围是上面那五条子命令，且命令行不带 `-c` / `--config-env` / `--exec-path` / `ext::`
  这类能改写运行环境的形态：`exec` 是任意参数透传，而这些形态能把前缀改写与 `PATH` 一起换掉。
- 未登录时 helper 给出去设置页登录的引导，**不静默失败、不回落系统凭据**——github.com 的远端
  只有 App 令牌这一条路。只有**非 github.com 的远端**（GitLab / 自建 / ssh）才走 git 原生路径与
  系统凭据。
- 带 `.github/workflows/*` 改动的推送需要 `workflows: write`（已在授权集里）。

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
  `{ json: null, text: "" }` 回正文，**`ok` 仍等于 `res.ok`**（与有正文时同一条判据）：204 因此是
  `ok: true`——DELETE 成功（删评论 / 删分支）本来就是 204，当成错误会让调用方去重试一个已经成功的
  写操作；304 与「HEAD 到不存在的资源」则是 `ok: false`，那是状态码本身的结论，不是「没有正文」导致的。
- **只重试「没到服务端」的连接层错误**：DNS 失败 / 连接被拒 / 连接超时。已拿到响应后的错误
  （包括 `UND_ERR_SOCKET`、超时）不重试——那时代码可能已经生效，重试 POST 会双写。
- **一批请求一次往返；纯 JSON 的批走常驻 worker**：worker 无状态，一次工具调用的全部 HTTP 请求
  打包成数组交给它、顺序执行、返回结果数组（`githana_pr(action="view")` 的「PR 详情 + reviews」正好一批）。
  纯 JSON 的批（绝大多数）交给一个**常驻** worker 进程：它守着一条到 GitHub 的连接，批与批之间复用。
  这不是提前优化——一次 API 提交就是 ref → blob → tree → commit → 移 ref → 读回验证好几跳，
  而每跳新起一个进程就要重做一次 TCP + TLS 握手：本机实测冷启动 2.5–7.2 秒/跳，常驻后 1.1–1.3 秒/跳，
  五、六跳叠起来正好把宿主给一次工具回调的 30 秒撞穿。常驻进程惰性起、空闲 2 分钟收、崩溃即弃。
  **复用的真实窗口只有一个调用内部的几秒**：底层 undici 的 keep-alive 约 4 秒，闲置超过它，下一批
  就会重建连接并重新付握手（实测：同一进程连续请求，闲置 3 秒后首发 1.8s，闲置 5/10/20/40/80 秒后
  首发 5.4 / 12.0 / 5.4 / 6.4 / 5.9 秒，而紧随其后的第二、三次又是 1.2–2.9 秒）。所以常驻进程的
  价值在“一次调用里的多跳背套背”，而不是“跨工具调用变快”；空闲回收窗口取多少与收益无关，
  只要不把进程永久扇着就行。
  带 `file` / `toFile` 的批仍按批 spawn（本地目录放行是 spawn 时按批定的，进程起来后不再变）；
  那类批是发布资产上传/下载这种低频动作，不是一次调用里的多跳链。
- **批内并发要调用方点名**：一批请求在 worker 里默认**顺序**执行，因为同批里常有顺序依赖
  （先评论再改状态那类组合），并行会打乱副作用顺序。需要并发时由调用方显式给
  `callRest(requests, { concurrency })`（上限 8）；典型用法是把「读 ref + 上传 N 个互不相干的
  blob」并成一批并发上：十个文件的提交从十来秒降到三四个。
- **令牌边界**：REST 侧只在 App 进程内存与 worker 之间流转（经 stdin 传，不进宿主 IPC）。
  git 侧走上面那条 helper 路径。两条都不落磁盘明文、不进宿主设置表。
  OAuth 的两个端点在 `github.com` 且不校验 Authorization，给它固定占位值即可（真令牌不出这道门）。

### 与 gh CLI 的两处真实行为差异

替换 gh 不是无损换皮，这两点不藏：

1. **不做「自动推分支」**：`gh pr create` 在分支未推送时会先帮你推；REST 不会。本实现因此**显式报错
   并引导先 push**，不静默失败也不悄悄退回去。
2. **`reviewDecision` 是推导的**：那是 GraphQL 专有字段，REST 没有等价单值。由 `GET /pulls/{n}/reviews`
   的评审记录聚合出「审查状态」，输出里注明它是推导值。

### App 角标

GitHub 的 App 角标读 `performed_via_github_app`。实测：**只有走 REST 建 PR 才写这个字段**
（`POST /repos/{o}/{r}/pulls`），走 GraphQL 的 `createPullRequest`（即 `gh pr create` 的实现路径）不写。
改用自写 REST 后角标成为稳定行为。

归因字段只在 **issue 表示**上（`GET /issues/{n}`）；`POST /pulls` 与 `GET /pulls/{n}` 的响应体**都不带**
它（实测）——UI 角标读的就是 issue 表示，所以 `githana_pr(action="create")` 完成后单独查一次。
