# worker/

GitHana 令牌签发服务本体，跑在 Cloudflare Workers 上。公共实例是它，self-host 也是把它
部署到自己的 Cloudflare 账号。

客户端只认 `lib/app-auth.js` 里的 `ISSUER_URL`，契约就是那条调用：`POST /token` 带用户
GitHub 令牌换 1 小时有效的 installation token；`GET /identity` 取 bot 身份；其余路径 302 到
仓库页。状态码与文案由 `src/index.mjs` 与 `test/issuer.test.mjs` 固定。

## 文件

| 文件 | 用途 |
|---|---|
| `src/index.mjs` | `fetch` 入口，全部逻辑 |
| `wrangler.jsonc` | 部署配置：变量、限流绑定、域名 |
| `test/issuer.test.mjs` | 契约测试，`node:test`，不需要 wrangler |

## 运行时的取舍

- 私钥来自 Worker 变量 `GITHUB_APP_KEY`（PEM），不是文件。
- 令牌缓存与登录缓存是 isolate 内的：冷启动、扩容、多节点各自重建。未命中就重新签发，正确性不受影响，只是向 GitHub 多签几次。
- 限流优先用 `RATE_LIMITER` 绑定（Cloudflare 按节点分别计数，不是全球严格）；没有绑定时回落到 isolate 内固定窗口 120 次/分钟。
- 没有监听地址、端口与信号处理；探针用 `GET /identity`（公开信息，不碰私钥）。

## 环境变量

| 变量 | 默认 | 用途 |
|---|---|---|
| `GITHUB_APP_KEY` | 无（必须设置） | App 私钥 PEM |
| `GITHUB_APP_ID` | `5271075` | App id，JWT 的 `iss` |
| `REQUIRE_PUSH` | `true` | 签发前校验请求者对目标仓库有 push 权限 |
| `REDIRECT_URL` | 仓库页 | 未匹配路径的 302 目标 |
| `ALLOWED_LOGINS` | 空（不限） | 允许的 GitHub 登录名，逗号分隔 |
| `ALLOWED_OWNERS` | 空（不限） | 允许的仓库 owner，逗号分隔 |
| `BOT_LOGIN` / `BOT_NAME` / `BOT_EMAIL` | `githana-app[bot]` 及其 noreply 邮箱 | bot 身份 |

## 本地

```sh
node --test worker/test/          # 契约测试，不需要网络
```

跑起来看真实运行时（wrangler 不是本仓库依赖，用 npx 临时取，只用于本地）：

```sh
npx wrangler dev -c worker/wrangler.jsonc
```

私钥写进 `worker/.dev.vars`（已在 `.gitignore` 里）。键名 `GITHUB_APP_KEY`，值是 GitHub App 设置页下载的那份 PEM，用双引号包住、保留里面的换行。

## 部署

由 Cloudflare Workers Builds 从仓库直接构建，本地不推生产：

| 面板字段 | 值 |
|---|---|
| 生产分支 | `main` |
| 根目录 | `/worker` |
| 构建命令 | 留空（这个 Worker 零依赖，没有构建步骤） |
| 部署命令 | 面板默认值 |

Worker 的打包发生在部署命令里，没有额外的构建步骤。首次部署后在面板写私钥，这一步只能人工做一次，CI 不碰：

```sh
npx wrangler secret put GITHUB_APP_KEY -c worker/wrangler.jsonc
```

preview 环境要单独再设一遍：非生产分支的预览是独立的 Worker（`<name>-<branch>`），变量不继承。

私钥大小受 5 KB/变量的限制：RSA-2048 的 PEM 约 1.7 KB，RSA-4096 约 3.2 KB，都放得下。

## 域名

`githana.nyase.ru` 由 `wrangler.jsonc` 的 `routes` 段声明为 Custom Domain，部署时 Cloudflare
自动签证书。客户端不用改：`lib/app-auth.js` 的 `ISSUER_URL` 与 `tools/lib/rest.worker.mjs` 的
`ALLOWED_HOSTS` 都指向这个地址，不需要重新打包。

换域名时要注意顺序：先把新 hostname 的 DNS 记录清空（Tunnel 的 Public Hostname 或旧记录），
再改 `routes` 部署，否则 Custom Domain 会与已有记录冲突。
