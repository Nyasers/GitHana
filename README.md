# GitHana（githana）

装到 Hana 上，Agent 就能像 `gh` 那样操作本地 git 与 GitHub——提交、推送、PR / issue / release /
Actions 全流程——还自带一把隔离的 OpenPGP 提交签名密钥，不碰你的个人 GPG 环。

- **形态**：Hana App v2（`manifestVersion: 2`），`apply(ctx)` 单入口注册 **10 个名词工具** + 3 组后端路由 + 2 个跨 App 服务
- **工具面**：按 `gh` 的顶层组切名词工具，`action` 是动词（`gh <组> <动词>` 的 App 形态）。`githana_api` 是 REST 逃生门
- **无外部二进制**：签名走随包的纯 JS OpenPGP.js，GitHub 请求由随包 REST worker 直发；唯一的外部可执行文件是宿主自带的 git
- **凭据不进宿主设置表**：GitHub App device flow 授权的令牌加密存 `data.db`，KEK 在系统钥匙环
- 版本见 `manifest.json`（单一事实源），`package.json` 由 `pnpm run derive` 同步

## 安装

```bash
pnpm run pack --target universal   # → releases/githana-v<版本>-universal.zip（+ .sha256 / .entry.json）
```

把 zip 交给宿主的安装入口（与 `.skill`、插件目录同一条路由），或从市场装对应的 release。宿主会弹
确认卡逐条列出申请的能力，批准后落到 `<HANA_HOME>/apps/<id>/`。

装上之后还需要一步人工操作：**把 GitHub App 安装到目标账号或组织**。App 的访问边界是「安装所在账号」，
仅授权不安装无效（细节见 [docs/settings.md](docs/settings.md#安装仍需用户手动完成)）。

## 工具面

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
| `githana_api` | 单动词，**不带 `action`**，必填 `path`（任意 REST 端点） |

映射规则：`gh <组> <动词> --flag` → `githana_<组>(action="<动词>", …)`；`gh auth` / `gh config` →
设置页；TTY 交互确认 → 审批卡。逐 action 的参数、示例与「什么时候用」在随包手册
[`skills/githana/SKILL.md`](skills/githana/SKILL.md)。

**权限决定工具面形状**：每个类型化的动词都有支撑它的已授权权限，权限不在、动词就不在（不在 zod
定义里，也不在模型面的 `action` 候选里）。缺口不靠碰壁才发现——手册的「能力边界与逃生门」逐项写明
缺哪个权限、该走哪个 REST 端点。原理见 [docs/tool-surface.md](docs/tool-surface.md)。

**GPG 不在工具面**：密钥生成与公钥查看只在设置页（生成不可逆，要用户点按钮确认）。

## 身份与署名

设置页按用途决定「谁来做这件事」，落在 `settings` 表的 `author` 行（`{ commit, coa[], comment, pr }`）：

| 用途 | 可选 | 默认 |
|---|---|---|
| 提交 | `user`（本地提交，带 OpenPGP 签名）/ `app`（GitHub 代签，Verified） | `user` |
| 共同作者 | `user` / `app` / `agent` 的组合 | `user` + `agent` |
| 评论 | `user` / `app` | `app` |
| 拉取请求 | `user` / `app` | `user` |

工具调用不接受 `via` / `coAuthors`：传了直接报参数错误，署名一律跟随设置。选 `app` 时提交走 Git Data
API（私钥在签发服务上，GitHub 代为签名，所以是 Verified）；本地分支必须与远端 tip 一致，否则拒绝。
细节见 [docs/identity.md](docs/identity.md)。

## 服务面（给别的 App 用）

`ctx.bus.handle` 暴露两个 verb，需要 `app/services.provide`：

| verb | 作用 |
|---|---|
| `app:githana/commit` | 写一条带签名的本地提交（隔离 gitconfig + 签名 shim 都在本 App 进程里） |
| `app:githana/git-status` | 只读：分支、HEAD、未提交改动数 |

只做本地提交，不推送、不合并、不碰 GitHub，所以拒 `via="api"` 与 `repo` / `branch`。

## 安装会申请哪些能力

| 能力 | 用途 |
|---|---|
| `app/tools.expose-to-model` | 让模型能调用这十个工具 |
| `app/process.spawn` | 跑外部 git 与随包的四个子进程入口（需要批准） |
| `app/tasks.manage` | `githana_run` / `githana_pr` 的 `watch` 等 CI 到终态（需要批准） |
| `app/session.start-turn` | 后台任务完成时回写结果（`watch` 的前提） |
| `app/services.provide` | 上面那两个跨 App 服务 |
| `app/ui.clipboard-write` | 设置页的「复制公钥」 |
| `app/ui.open-external` | 设置页打开 GitHub 验证页 |

**没有 `network` 声明**：那是宿主代发的通道，令牌会穿 IPC。GitHub 请求由子进程直发，令牌经 stdin
传给 worker，不出 App 边界（见 [docs/transport.md](docs/transport.md)）。

## 开发

```bash
pnpm install                # @hana/app-sdk 是仓库内的 tgz 快照
pnpm run build              # 组装 dist/（白名单交付树）
pnpm run check              # build + selfcheck + 检查缺 import + 服务边界断言
pnpm run check:all          # 上者 + 派生门禁 + vendor 门禁
pnpm run derive             # 重生成派生文件（版本、TPN、API 参考）
```

开发循环与真机验收：

```bash
pnpm run pack --target win32-x64 --out .tmp/out
pnpm run install:local -- --zip .tmp/out/githana-v<版本>-win32-x64.zip
pnpm run probe:host -- --app-bus
```

产物形态的改动必须真机验收：`import.meta.url` 会被固化成构建机路径这类坑，在源码树里跑不出来。
构建链、脚本分域与 CI 见 [docs/build.md](docs/build.md)；出包与市场见
[docs/release.md](docs/release.md)；目录分层与各层职责见 [docs/layout.md](docs/layout.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/tool-surface.md](docs/tool-surface.md) | 工具面原理：权限定边界、路由层、服务面、两个 watch 的分工 |
| [docs/transport.md](docs/transport.md) | 传输层：git remote helper（令牌不进 git）与 GitHub REST worker（逐跳白名单） |
| [docs/settings.md](docs/settings.md) | 设置页：device flow、令牌加密存储、手动档端点表、GPG 公钥发布 |
| [docs/identity.md](docs/identity.md) | 身份与签名：四类署名、API 提交、隔离签名链路 |
| [docs/build.md](docs/build.md) | 构建与交付：`dist/` 白名单、五个入口、脚本分域、CI 门禁 |
| [docs/release.md](docs/release.md) | 运行时依赖、跨平台与平台集、出包、市场清单、安装 |
| [docs/licensing.md](docs/licensing.md) | 第三方许可：组件形态分类、法条正文来源、LGPL 落点 |
| [docs/layout.md](docs/layout.md) | 分层与各层职责、与 v1 插件的差异、结构上的粗糙处 |
| [worker/README.md](worker/README.md) | 签发服务的部署、环境变量、本地运行 |
| [skills/githana/SKILL.md](skills/githana/SKILL.md) | 随包手册（模型读的那份）：逐 action 参数与边界 |

## 许可

本项目 MPL-2.0（`LICENSE` 只在仓库，包里由 `NOTICE` 履行 §3.1 的告知义务）。第三方组件的清单与
各自的法条正文全文都在 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)，它由 `derive` 从实装版本
生成、入库并随包，CI 有门禁。包里唯一的 LGPL 组件是 OpenPGP.js，以独立库文件形态运行期加载
（§4(d)(1)），理由见 [docs/licensing.md](docs/licensing.md)。
