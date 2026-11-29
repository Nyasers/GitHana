# 工具面

宿主侧是十个名词工具，按 `gh` 的顶层组划分：`githana_git`（本地 git，自有）+ `gh` 的九个组
（`repo` / `pr` / `issue` / `release` / `run` / `workflow` / `cache` / `label`）+ 逃生门
`githana_api`。逐 action 的参数与「什么时候用」在随包手册
[`skills/githana/SKILL.md`](../skills/githana/SKILL.md)（工具描述只留路由信息，不写成长墙）。

## 与 gh 的映射规则

| gh | GitHana |
|---|---|
| `gh <组> <动词>` | `githana_<组>(action="<动词>")` |
| `gh <组> <动词> --flag` | 该 action 的参数 |
| `gh auth login` / `gh config` | 设置页（App 形态，不走工具面） |
| `gh api <endpoint>` | `githana_api(path=…)`（逃生门，gh 自己也留着它） |
| TTY 交互确认 | 审批卡 |

`action` 仅在动词数 ≥ 2 的工具上声明（单数时它只是占位，填了等于没填）；`githana_api` 因此把
`required` 从 `["action"]` 换成真正必填的 `["path"]`。

## 动词表

表由代码导出，不是手抄：`tools/githana-*.js` 的 `ACTIONS` 数组 + `tools/actions/<组>/*.js` 各文件
导出的 `command`。

| 工具 | 动词 |
|---|---|
| `githana_git` | `exec` · `commit` · `push` |
| `githana_repo` | `create` · `list` · `view` · `clone` · `fork` · `sync` · `gitignore` · `license` · `read-dir` · `read-file` |
| `githana_pr` | `create` · `list` · `view` · `status` · `diff` · `checks` · `watch` · `ready` · `merge` · `review` · `comment` · `close` · `reopen` · `revert` · `edit` · `checkout` · `lock` · `unlock` · `update-branch` |
| `githana_issue` | `create` · `list` · `view` · `status` · `edit` · `comment` · `close` · `reopen` · `delete` · `develop` · `transfer` · `lock` · `unlock` · `pin` · `unpin` |
| `githana_release` | `create` · `list` · `view` · `edit` · `delete` · `upload` · `download` · `delete-asset` · `verify` · `verify-asset` |
| `githana_run` | `list` · `view` · `watch` · `rerun` · `cancel` · `delete` · `download` |
| `githana_workflow` | `list` · `view` · `run` · `enable` · `disable` |
| `githana_cache` | `list` · `delete` |
| `githana_label` | `clone` · `create` · `edit` · `delete` · `list` |
| `githana_api` | 单动词，**不带 `action`**，必填 `path` |

`tools/actions/git/api-commit.js` 不导出 `command`：它是 `commit` 动作用 `via="api"` 时的内部实现，
不是独立动词。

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
`body` 会在同键上撞车（`tools/lib/params.js` 自陈），分词后每个工具各自一个命名空间，碰撞消失。

`githana_git` **不是** gh 的组：gh 从不管本地 commit，那张表来自 GitHana 自己。

## 路由层：`tools/lib/surface.js`

十个工具共用同一份实现，只认四类边界：

| 情形 | 结果 |
|---|---|
| 缺 action | 报错并列出本工具可用值 |
| 未知 action | 同上 |
| 走错名词（在 `githana_pr` 上发 `commit`） | 报错并**指名正确的工具**（`commit 属于 githana_git`） |
| 保留位 action | 报错说明未实现 |

跨工具的动词索引在 `tools/lib/verbs.js`，路由层从那里取「该去哪个工具」。

同一层还是**参数定义的唯一来源**：每个 action 导出自己的 zod raw shape（不含 `action`），
`surface.js` 组合成 `z.discriminatedUnion("action", …)`。那份定义长出两样产出——运行期校验
（失败返回全部 issues 的英文原文 + 一行中文引导），以及模型面的 `parameters`
（`z.toJSONSchema` 投影成平表；顶层 `oneOf` 会让宿主的参数摘要变空，所以模型面用平表）。

> 名词化的工具面不改语义：commit 的 CoA 与 OpenPGP 签名、push 的 `--force-with-lease`、
> `pr create` 缺 base 取默认分支、api 的 body / headers 透传、令牌边界，都与既有行为逐条一致。

## 服务面（给别的 App 用）

`lib/services.js` 用 `ctx.bus.handle(…)` 对外暴露两个 verb，需要清单能力 `app/services.provide`：

| verb | 载荷 | 能力 |
|---|---|---|
| `app:githana/commit` | `{ cwd, message?, paths?, allowEmpty? }` | 写一条带签名的本地提交 |
| `app:githana/git-status` | `{ cwd }` | 只读：`{ repository, branch, head, changed }` |

存在的理由：提交带**隔离 gitconfig + 随包 gpg 签名 shim + Co-authored-by**，那套东西只在本 App
的进程里成立。别的 App 想写一条带签名的提交，只有两条路——让模型自己调 `githana_git`
（多一次往返、多一次审批、还要求那个会话的工具面里有它），或者由本 App 代做。后者就是这一层。

实现直接复用工具实现的本体（`tools/actions/git/commit.js`），不另写并行逻辑，所以签名、
CoA、路径校验只有一处。

**边界：只做本地提交。** 不推送、不合并、不碰 GitHub。服务面因此拒 `via="api"`
（API 提交会移动远端分支，越过这条边界），也拒 `repo` / `branch`；未知键一律拒，不静默丢弃
（把 `amend: true` 当普通新提交是错的）。`coAuthors` 同样不接受——署名由设置页决定。

## 两个 watch 的分工

`githana_run(action="watch")` 盯一条 Actions run（`GET /actions/runs/{id}`）；
`githana_pr(action="watch")` 盯 PR head 上**全部 check-runs**（`GET /commits/{sha}/check-runs`）。
两者不重叠：GitHub App 自己注册的检查（CodeRabbit 那类，没有 workflow run）只有后者能等。
两者都不返回结论，各返回一个宿主任务句柄，结论作为任务结果送达。

## 目录形态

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

被 spawn 的四个独立进程入口不在 `tools/lib/`：它们统一在仓库根的 `entries/`，与 `bin/` 下的收件
一一对应。分层口径与已知粗糙处见 [layout.md](layout.md)。
