# worker/

GitHana 令牌签发服务的 Cloudflare Workers 形态。契约与 `deploy/githana-token-server.mjs` 逐条一致：
端点、状态码、请求与响应字段、安全边界都相同，客户端察觉不到请求落在容器还是 Worker 上。
两种形态并存——容器版给 self-host，这一份给公共实例。

## 文件

| 文件 | 用途 |
|---|---|
| `src/index.mjs` | `fetch` 入口，全部逻辑 |
| `wrangler.jsonc` | 部署配置：变量、限流绑定、域名 |
| `test/issuer.test.mjs` | 契约测试，`node:test`，不需要 wrangler |

## 与容器版的差别

- 私钥来自 Worker 变量 `GITHUB_APP_KEY`，不再是只读挂载的文件。
- 令牌缓存与登录缓存是 isolate 内的：冷启动、扩容、多节点各自重建。未命中就重新签发，正确性不受影响，只是向 GitHub 多签几次。
- 限流优先用 `RATE_LIMITER` 绑定（Cloudflare 按节点分别计数）；没有绑定时回落到 isolate 内固定窗口 120 次/分钟。
- 没有监听地址、端口与信号处理。
- 环境变量去掉 `APP_KEY_FILE` / `PORT` / `BIND_HOST`，其余同名同义。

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

## 切域名

1. 先用 `*.workers.dev` 地址冒烟：`/health`、`/identity`、拿一个测试仓库真签一次 `/token`。
2. 删掉 Cloudflare Tunnel 里 `githana.nyase.ru` 那条 Public Hostname。
3. 打开 `wrangler.jsonc` 的 `routes` 段，再部署一次，证书由 Cloudflare 自动签。
4. 客户端不用改：`lib/app-auth.js` 的 `ISSUER_URL` 与 `tools/lib/rest.worker.mjs` 的 `ALLOWED_HOSTS` 都还指向同一个地址，不需要重新打包。

回滚是把 3、2 反过来，容器版与私钥文件都还在。
