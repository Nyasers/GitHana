# 身份与签名

两件事分属两层：**谁来做这件事**由设置页的署名偏好决定（`settings` 表的 `author` 行），
**用什么密钥签**由隔离的签名链路决定（`lib/gpg-keygen.js` + 随包 shim）。

## 提交者身份推导

`GET /user` 返回 `{ id, login, name }`（该端点**不需要任何权限**）。名字走三级链：

   显式 name 参数 → user.name → login

`login = ProjectNyaser`、`name = Nyaser` 时，隔离 gitconfig 写 `user.name = Nyaser`；
邮箱固定为 `{id}+{login}@users.noreply.github.com`。同一组纯函数（`tools/lib/identity.js` 的
`deriveNameFromUser`）同时供 `lib/gpg-keygen.js` 与 `/routes/actions/identity` 使用，
两处不会跑偏。

## 四类署名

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

PR 作者的归属由设置页的「拉取请求」身份决定：选 `user` 时是已登录用户（用户令牌创建），选 `app` 时用
installation token、作者为 `githana-app[bot]`。GitHub 的 PR 作者由发请求的令牌决定。

## API 提交（Verified 的 bot 提交）

本地提交的 bot 作者无法 Verified：bot 账号不能挂签名公钥，用用户密钥签又只会是 Unverified。
GitHub 只在请求认证为 App 且不带自定义 author / committer / 签名时代签，所以在设置页选 App bot
后，commit 改走 Git Data API：

- 私钥只放在公共签发服务上：客户端默认用 `https://githana.nyase.ru`，不需要配置；服务端用用户的
  GitHub 令牌验明身份、校验他对目标仓库有 push 权限，再签发 installation token。每个用户只需把
  `githana-app` 安装到目标仓库。地址写死在 `lib/app-auth.js`；self-host 需要改那个常量并重新
  打包，然后把 `worker/` 部署到自己的 Cloudflare 账号（见 [`worker/README.md`](../worker/README.md)）。
- 使用公共签发服务意味着那张 GitHub 用户令牌会发送到 `githana.nyase.ru` 做身份与 push 权限校验：
  服务运营方（或服务被攻破时）可以拿它代你调用 GitHub。服务端代码就在 `worker/` 里，部署到
  自己的 Cloudflare 账号即可完全避开这个信任假设；签发地址在代码里断言必须是 `https://`，
  没有明文或回环地址的例外。
- App 需已安装到目标仓库且有 `Contents: write`；
- 本地分支必须与远端 tip 一致，否则拒绝（避免把远端历史改成分叉）；
- 变更取自 index（传 `paths` 时先 `git add`，不传就用已暂存内容），上传 blob 后以 App 身份建
  tree / commit，不传 author / committer，GitHub 自动代签；内容一律经 git 读取，不直读文件
  系统（宿主权限模型只给 App 自己的目录读写权，用户仓库不一定在里面）；
- **提交与移分支合成一笔**：实现上有两条路。常规走 GraphQL `createCommitOnBranch`（一次 mutation
  完成建提交 + 移分支，`expectedHeadOid` 原子校验父提交）；文件模式不全是 100644（可执行位 /
  符号链接）或内联内容超过 500KB 时回落 Git Data API（blob → tree → commit → 移 ref）。
  快路径不只是快：它把「提交对象建了、分支没移」那个中间态从代码里消掉了。
- 完成后本地分支快进（fetch + merge --ff-only）；`details.verified` 回报 GitHub 的验证结果。
- **耗时与“到底提交了没有”**：一次 API 提交是好几跳请求，宿主对一次工具回调只给 30 秒，
  超过就回 timeout 而 App 这边还在跑。所以：纯 JSON 的请求走常驻 REST worker（省掉每跳一次
  TLS 握手，见 [`transport.md`](transport.md)）；建提交时在“提交对象已建、分支还没移”这个窗口
  之前落一条对账记录（`app-data/githana/commit-journal/`，只记 repo / branch / parent / new），
  分支移成功就删掉。下一次调用看到远端 tip 不在本地 HEAD 上时先拿它对账：
  tip 等于记录里的新提交 → 那一条其实落了（只丢了回执），本地快进后回 `outcome: "previous-commit-landed"`；
  tip 还是 parent → 什么都没提交。回执的 `details.timings` 给出分步耗时，超过 8 秒时正文里也写一行。
- **收尾两步各有截止线**：本地快进（`git fetch` 走 remote helper，实测 5–7 秒）与读回验证都
  不是「提交成没成」的判据，所以分别给 18s / 22s 的硬截止（从调用开始算）。到点先回执：
  本地快进留到后台（分支已在远端，journal 还在，下一次提交会对账追平），验证则如实回
  「状态读不回」。宿主那 30 秒里还要扣掉它自己的调度与 RPC，所以这两个数字比 30 小得不少。

`amend` / `allowEmpty` 在 API 通道不支持。代签链路在 `lib/app-auth.js`（向签发服务换 installation
token，进程内缓存）；签发服务在 `worker/src/index.mjs`。客户端不需要额外共享密钥。

同一份 installation token 也用于评论与 App 身份的 PR：`githana_pr(action="comment")` 与
`githana_issue(action="comment")` 按设置页的「评论」身份发言，默认 `githana-app[bot]`；
`githana_pr(action="create")` 在「拉取请求」身份选 `app` 时同样用 installation token。

## 签名隔离机制

私钥只落 `app-data/githana/gpg.key.bin`（v2 自包含信封，DEK 封在文件里、KEK 在系统钥匙环），
签名/验签不碰用户个人 GPG 环，也不依赖任何 gpg 二进制：

1. **keygen 侧**：`lib/gpg-keygen.js` 用 OpenPGP.js 现生成 ed25519 密钥，armored 私钥经信封加密
   落盘（与 OAuth 凭据同一套，见 `lib/envelope.js`）。
2. **签名侧（git）**：隔离 gitconfig 写 `user.signingkey` / `commit.gpgsign=true`；`gpg.program`
   **不写文件**，由 `buildBinEnv` 每次 spawn 按当前安装现算并用 `GIT_CONFIG_*` 注入，同时注入
   `GIT_CONFIG_GLOBAL` / `GIT_TERMINAL_PROMPT=0` 与 `GITHANA_KEY_FILE`（后者告诉 shim 密钥在哪）。
   注入的目标是一个 `.cmd` / `.sh` 包装脚本（运行期写在 dataDir 的 `.runtime-tmp`，每次 spawn
   现写，不跟密钥、凭据那些长期文件混在一起），内含现算的宿主 node 路径与
   `bin/gpg.shim.mjs`（见 `tools/lib/sign-shim.js`），因为 git 的 `gpg.program` 不接受带参的命令行。

shim 是纯 JS 的独立进程：它从 `GITHANA_KEY_FILE` 读密钥文件、按 v2 信封解开（wrapped DEK + 系统
钥匙环 KEK；只读这份文件与钥匙环，不读数据库）、用 OpenPGP.js 签/验，按 git 的接口契约把状态写到
`--status-fd`。签名前它会核对 git 传来的签名者选择（`-bsau` 的 selector，即 `user.signingkey`）
是否指向本机这把密钥（指纹 / 长短 keyID / uid / 邮箱任一写法均可），对不上就报 `FAILURE sign`
并退 2——不让「指定的身份」与「实际签名者」不一致。它运行期 import 同目录的 `openpgp.min.mjs`
（不内联，见 [licensing.md](licensing.md)）。

运行时注入的 `gpg.program` 不落文件（文件里的绝对路径会被安装位绑死，换布局即失效）；
GitHub 域的令牌也不落文件（REST 侧经 stdin 传给 worker；git 侧由 remote helper 自读
`data.db` 的 `credential` 表密文，用系统钥匙环的 KEK 拆开信封，见 [transport.md](transport.md)）。
