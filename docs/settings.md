# 设置页与凭据

只贡献**一个**设置页（`contributes.settings.ui.route = /settings.html`），不开 page 卡：
同一页里既登录 GitHub 账号、又管理签名密钥，运行环境明细收在「高级」里。页面用**宿主组件**搭
（`@hana/app-sdk/components`：`AppUiProvider` / `SettingsPage` / `SettingsSection` / `SettingRow` /
`Button` / `Collapse`），而不是手抄样式。

- 清单里 `settings` 只有 `title` + `ui`，**没有 `schema`**：令牌不是宿主设置项，App 自己持有配置
  （APPS.md 的口径是 `schema` / `ui` 至少提供一个，只留 `ui` 合法）。
- 页面只展示，不收集身份参数：Client ID 是本 App 注册的那一个（常量）；提交者名字与邮箱由已登录
  账号推导。**页面没有任何令牌输入框**：OAuth 令牌只由服务端 device flow 拿到，页面只展示
  `user_code`、验证地址与账号摘要。
- 动态读取走 App 自己的已认证路由（`/routes/settings/state`、`/routes/settings/prefs`）。
- **surface 凭证**：宿主把 App 页面挂在租约路径下（`/api/apps/<id>/ui/_surface/<token>/…`），
  页面对自己后端路由的请求不会自动带凭证，页面从自身 URL 路径里取出该 token，
  以 `X-Hana-App-Surface-Session` 头发出（查询串形态 `appSurfaceSession` 优先）。
- 主题：页面先加载组件自带样式（含 Hana 默认 token），再由 `hana-css` 注入宿主当前主题覆盖；
  宿主未注入时回退到公开的 `/api/apps/theme.css`，避免 antd 变量为空导致控件透明。

## 授权：GitHub App device flow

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

### 只支持 GitHub App OAuth（没有 PAT 通道）

凭据只有一种来源：GitHub App device flow 签发的 user access token。设置页没有 PAT 输入框与保存按钮，
也没有 `POST /settings/token` 端点。若数据目录里存在非 OAuth 形态的旧记录（没有 `kind: "oauth"`），
它**读但不采用**——不报错、不动文件、不参与任何调用；设置页据此提示「旧版记录」并提供显式清除入口
（`POST /routes/settings/legacy-pat/clear`）。

没有 PAT 通道也不丢能力：`gh` 认证与身份推导由 OAuth 承担；git push 的 https 认证走自写的
**git remote helper**（见 [transport.md](transport.md)）——github.com 的远端**不回落系统凭据**，
未登录时 helper 直接给「去设置页登录」的引导；只有非 github.com 的远端才走 git 原生路径与系统凭据。
而 GPG 公钥上传需要账号级 `gpg_keys: write`，只有本 App 的 OAuth 授权能提供。

## 令牌存哪里（不存宿主设置表）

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

`value` 是 JSON 文本，读写频率很低，文本在 SQLiteStudio 里直接能看、能 diff、能手改。
建表在 `lib/sql/schema.sql`，各条增删改查语句在 `lib/sql/queries/`。
gitconfig 与两个 GPG 文件仍是文件，因为 git 与 gpg shim 按路径直读。

- **令牌保活**：剩余有效期不足 5 分钟时，工具/路由调用前自动用 `refresh_token` 换新
  （`POST https://github.com/login/oauth/access_token`，`grant_type=refresh_token`，
  device flow 签发的令牌刷新**不需要 client_secret**）。刷新单飞（并发调用共享同一个 Promise），
  失败 → 记 `meta.needsReauth` 并清掉进程内令牌，设置页显示「需重新授权」。
  **不降级到其它凭据**（也没有其它凭据）：失败就是失败，后续调用如实报未授权。
- **三平台同一套后端**：系统钥匙环（`@napi-rs/keyring`；Windows 凭据管理器 / macOS Keychain /
  Linux Secret Service）里只存一条 `hana-githana`/`kek` 的 32 字节 KEK，只用来包 DEK；每个受保护
  对象自带 DEK，wrapped DEK 与密文封在同一块 v2 信封里（定长头 73 字节，`lib/envelope.js`），
  `alg = keyring-envelope-v2`。
  钥匙环访问走 `entries/keyring.worker.mjs` 子进程（主进程在 Node 权限模型下不能加载原生 addon）。
- **不匹配就报错**：`alg` 不对时按「不是本机写的」如实报错，不当成未登录，也不自动重建密钥。
- **绝不回落明文**：没有可用后端时保存直接报错，不写明文。
- **跨平台换机行为明确**：`alg` 与钥匙环条目一起界定「这密文是本机（同一用户、同一个钥匙环）写的」；
  换平台或换用户后钥匙环不同、解不开，设置页显示「需重新授权」，而不是静默当未配置。
- **不进宿主设置表**：令牌与其它配置全由 App 自己持有，也没有明文回退；宿主设置表里的对应项与 App
  无关，App 既不读也不写它。
- **Client ID 是常量**：本 App 注册的那一个，权限与发布链路都绑在它上面，不开放覆盖；
  设置页只在「高级」里展示当前值。

## 手动档端点（用户自助）

同一个设置页里另有一组手动入口：**实现只有一份**——端点直接调同一份模块本体
（`lib/gpg-keygen.js` 的 `execute`、`lib/routes/pubkey.js` 的公钥读取），不另写并行逻辑。

| 入口 | 端点 | 实现 |
|------|------|------|
| 页面数据 | `GET /routes/settings/state` | `lib/routes/settings.js` → `lib/routes/status.js` 的 `collectStatus` |
| 署名偏好读取 / 保存 | `GET` / `POST /routes/settings/prefs` | `lib/prefs.js` 的 `readAuthorPrefs` / `saveAuthorPrefs` |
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
| 签发服务地址（只读） | `GET /routes/actions/token-issuer` | 回 `{ url }`，取自 `lib/app-auth.js` 的 `ISSUER_URL` |

签发服务地址是**写死的常量**（`lib/app-auth.js`），启动时断言必须是 `https://`，因此没有
「保存地址」的 POST 端点，也没有共享密钥；self-host 要改那个常量并重新打包。
自建步骤见 [`worker/README.md`](../worker/README.md)。

轮换密钥不可逆（账号上本 App 发布的那把会被替换），所以按钮先弹确认再执行。

## GPG 公钥自动发布

借 GitHub App 的 `GPG keys: write` 账号权限，密钥生成后自动把公钥上传到 GitHub 账号，
用户不必再手动粘贴。

「一致」要说清是哪种状态：

- **正常态**：本机密钥与账号上那把一一对应——本机有密钥就有对应公钥，反之亦然。
- **待清理态**：轮换时新钥已传上去、旧钥没删掉。那时账号上会多一把本机已经没有的公钥，它记在
  `stale[]` 里（见下文的发布状态），下次发布或移除时逐条核对指纹再试。

所以「一致」指的是目标状态，不是任一时刻的必然事实。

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

## 安装仍需用户手动完成

需要账号 admin 权限，App 侧无法代劳：装到 **Nyasers** 组织覆盖组织下的仓库；若要往
`liliMozi` 名下的仓库发评论/提 PR，需 **liliMozi 本人** 把 App 装到该账号。App 的访问边界是
「安装所在账号」，仅授权不安装无效。
