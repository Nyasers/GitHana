# 仓库结构

这份文档讲**分层与为什么这么分**，不列文件清单：文件会变，`ls` 也比我抄得准。
想知道某个文件干什么，看它头部注释——每个文件的第一段都写了职责与边界。

## 与 v1 插件的关键差异

| 维度 | v1 插件（`plugins/github-hanako`，不在本仓） | 本项目（App v2） |
|------|------------------------------------------|------------------|
| 工具注册 | 宿主扫描 `tools/*.js` 自动注册 | `apply(ctx)` 内逐个 `ctx.tools.register`（无前缀，名字全局唯一） |
| 设置 | `contributes.configuration`（明文进 preferences.json） | `contributes.settings.ui` 自定义页 + App 自持存储（系统钥匙环 KEK + v2 信封加密，不进宿主设置表） |
| 凭据来源 | 手动粘贴 PAT | **GitHub App device flow 授权**（`ghu_` 令牌；无 PAT 通道） |
| 后端路由 | `pluginRoutes`（`/api/plugins/<id>/`） | `ctx.routes.register`（`/api/apps/<id>/routes/`） |
| 会话流卡 | 动态 route 返回整页 HTML（公钥复制卡） | **不出流内卡**：公钥的查看/复制只有设置页一处（`ui/settings.html`） |
| 外部命令 | 插件进程直接 spawn | 清单申请 `app/process.spawn` → 子进程开 `--allow-child-process` |
| GitHub 域 | gh CLI（外部二进制） | 随包 REST worker（Node 内置 fetch，见 [transport.md](transport.md)） |
| 文件边界 | 无限制 | Node Permission Model：安装目录只读、`app-data/githana` 可写 |
| 令牌存放 | `plugin-data/<id>/config.json` 明文 | 数据目录内 v2 信封加密（`credential` 单行表以 BLOB 存密文，DEK 封在信封里、KEK 在系统钥匙环；`kind: "oauth"`），不进宿主设置表 |

迁移到 v2 时 `tools/actions/` 与 `tools/lib/` 的实现基本原样复用：`app.js` 把 App 运行上下文
（`dataDir` / 安装目录）当作**第二个参数**喂给各 action 的 `run(input, ctx, options)`，因此实现代码
零改动。唯一的适配点是 `tools/lib/exec.js` 的 `checkCwd`：对 `ERR_ACCESS_DENIED` 显式放行
（隔离进程许可根之外不能 `fs.stat`，把校验交给 git 子进程）。

## 分层

| 层 | 在哪 | 职责 | 进包吗 |
|---|---|---|---|
| 入口 | `app.js` | `apply(ctx)`：注册十个名词工具、三组后端路由、两个服务面 verb；返回 disposer | 打成 `bin/app.mjs` |
| 工具层 | `tools/` | 十个名词工具入口 + `actions/`（一个 action 一个文件）+ `lib/`（路由与参数校验、请求装配、子进程接线） | 否（并入 `bin/app.mjs`） |
| 服务端层 | `lib/` | 本地数据（`data.db` + SQL）、凭据与信封、OAuth、GPG、服务面、`routes/` | 否（并入 `bin/app.mjs`） |
| 子进程入口 | `entries/` | 被主入口 spawn 的四个独立进程：REST worker、签名 shim、git remote helper、钥匙环 worker | 是（`bin/` 下） |
| 设置页 | `ui/` | `settings.html` + `src/`（rspack 构建成 `dist/ui/`） | 是（产物） |
| 随包手册 | `skills/githana/` | `SKILL.md`（手写）+ `references/`（`derive` 生成） | 是 |
| 签发服务 | `worker/` | Cloudflare Worker，独立部署，与 App 包无关系 | 否 |
| 构建与运维 | `scripts/` | 构建、检查、发布、派生、装机、探针；按域分目录，**根不直接放脚本**，共用原语在 `shared/` | 否 |
| 文档 | `docs/` | 本目录 | 否 |

分层的三条口径：

1. **源码与交付面分开。** `app.js` / `lib/` / `tools/` / `entries/` 是源码，宿主拿到的是 `bin/app.mjs`
   加上 `bin/` 下四个入口文件。`dist/` 才是安装目录形态，见 [build.md](build.md)。
2. **服务端层与工具层分开，但共用运行上下文。** 工具层不知道数据目录在哪，`app.js` 把
   `{ dataDir, pluginDir }` 当第二个参数喂进去；两层的实现因此都能单独测。
3. **会被 spawn 的入口单独一处。** 它们既不归工具层也不归服务端层：共同点就是「会成为 `bin/` 下的
   一个文件」。放在顶层 `entries/`，四个都看得见；定位逻辑也只剩一份
   （`tools/lib/entry-paths.js` 的 `resolveEntry`，候选为安装位 `bin/` 与源码树 `entries/`）。

## 结构上已知的粗糙处

这些是事实，不是待办承诺：

- `tools/lib/` 里有一对名字极近的东西：`remote-helper-shim.js`（接线库）与 `entries/git-remote-helper.mjs`（入口本体）。分居两处是对的，光看名字却分不出来。
- `transfer.js` 与 `transfer-task.js` 不是重叠：前者是原语（路径归一化、sha256、上限常量），
  后者是任务编排，导出集交集为空。名字只差 `-task`，看不出分工。
- 「shim」有两种写法：`entries/gpg.shim.mjs`（点号）、`remote-helper-shim.js` 与 `sign-shim.js`（连字符）。

这些要改就是跨文件的路径耦合加构建脚本改动，与功能改动混在同一个 diff 里没法审，所以留作独立议题。
