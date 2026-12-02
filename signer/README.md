# TomoPet 签名服务（Cloudflare Worker）

这个文件夹不属于 TomoPet 程序本身，打包时不会带进安装包（`scripts/package-win.mjs` 只拷白名单里的文件夹）。
它是给仓库作者（你）部署一次用的：部署好以后，别的主播在 TomoPet 里只要填**身份码**就能读自己直播间的弹幕、SC、礼物、上舰和进房，不用自己去 B 站申请开发者。

## 它做什么，为什么 key 不能放进 GitHub

B 站直播开放平台的每个请求（开场 start、续期 heartbeat、关场 end）都要用开发者的 `access_key_secret` 签名。
这个 secret 一旦写进代码或安装包，任何人都能拿去冒充你的应用：乱开场次、把应用刷到限流（4009）甚至被下架，而且你没法收回。
所以 secret 只存在 Cloudflare 上，由这个 Worker 代为签名：

1. TomoPet 把 `{"op":"start","code":"身份码"}`（或续期 / 关场带的 `game_id`）发给 Worker 的 `POST /v1/sign`；
2. Worker 自己拼出要发给 B 站的请求体（`app_id` 用它自己配的，客户端给的一律不理），签好名，返回 `{ url, body, headers }`；
3. TomoPet 拿着这三样**直接**请求 B 站，弹幕也是 B 站直接推给主播的电脑。Worker 不转发任何请求。

Worker 只会签这三种固定格式的请求，不是「什么都给签」的签名机；身份码和 game_id 都先校验格式。

## 隐私

- Worker 能看到的只有：身份码、game_id、请求方的 IP（Cloudflare 本来就看得到）和可选的 TomoPet 版本号。
- 弹幕、礼物、SC 等内容**完全不经过** Worker。
- Worker 不打任何日志，`wrangler.toml` 里也把 Workers 日志（observability）关掉了。限流用的计数只在内存里存几秒到一分钟。
- 身份码算主播的私密信息：不要贴到 issue 里，封禁身份码时用 secret 存（见下文），不要写进 `wrangler.toml`。

## 准备工作

### 1. B 站开发者账号和项目

1. 打开 [B 站直播开放平台](https://open-live.bilibili.com)，用你的 B 站账号登录，申请成为开发者（个人即可）。审核和发 key 的邮件一般要 3～5 个工作日。
2. 审核通过后，在开发者后台能看到（或收到邮件）**access_key_id** 和 **access_key_secret**。
3. 新建项目，拿到项目的 **app_id**（一串数字）。
   - **项目类型**：创建时就定了，之后改不了。能选「插件 / 工具」类就选它：场次超时 180 秒，同一直播间同一应用最多 5 个连接，不会和主播正在玩的其他互动玩法抢。
     只能选「互动玩法」的话也能用，但同一直播间同时只能有一个互动玩法，主播开着别的玩法时 TomoPet 会一直报「已有正在进行的场次」（7002）。
4. **上架**：项目审核上架之前，只有你自己的直播间能用（别人会报 5004 / 5011「应用还没上架」）。先用自己的直播间把下面的步骤走通，再提交上架。

### 2. Cloudflare 账号和 wrangler

- 注册一个 [Cloudflare](https://dash.cloudflare.com/sign-up) 账号，免费计划就够。
- 不用单独装 wrangler：电脑上有 Node（TomoPet 开发本来就要）就能用 `npx wrangler`，第一次会自动下载。

## 部署

> **国内主播要用，必须绑自己的域名。** `*.workers.dev` 在中国大陆经常直接打不开，而用 TomoPet 的主播大多在国内。
> 所以部署完一定要做下面第 4 步，TomoPet 里填的也是这个域名，不要填 workers.dev 地址。没有域名的话，先在 Cloudflare 上买一个或把已有域名托管过去。

下面的命令都在这个 `signer` 文件夹里运行（PowerShell 或 cmd 都行）：

```powershell
cd signer

# 1. 登录 Cloudflare（会打开浏览器让你点「允许」）
npx wrangler login

# 2. 先部署一次（这时还没有 key，签名会返回 503 not_configured）
npx wrangler deploy

# 3. 存三个密钥（每条命令会提示你粘贴值，输入时不显示；不会出现在命令历史和任何文件里）
npx wrangler secret put ACCESS_KEY_ID
npx wrangler secret put ACCESS_KEY_SECRET
npx wrangler secret put APP_ID

# 4. 绑自己的域名（国内访问必须做，见下面「国内访问」）
```

`secret put` 存完立即生效，不用再部署。部署成功后 wrangler 会打印 Worker 的地址，形如
`https://tomopet-signer.<你的子域>.workers.dev`。

> `APP_ID` 其实不算机密（它也会写进 TomoPet 的代码里），也可以写在 `wrangler.toml` 的 `[vars]` 里；用 secret 存只是为了三样放在一起，不容易漏。
> 但 `ACCESS_KEY_ID` 和 `ACCESS_KEY_SECRET` **必须**用 `secret put`，绝不能写进 `wrangler.toml`——那个文件在 GitHub 上是公开的。

### 国内访问：绑自己的域名（第 4 步）

`*.workers.dev` 在中国大陆经常连不上，只用它的话国内主播基本都会看到「签名服务连不上」。用一个托管在 Cloudflare 上的域名，绑一个子域名：

- Cloudflare 后台 → Workers & Pages → `tomopet-signer` → Settings → Domains & Routes → Add → Custom Domain，填比如 `sign.你的域名.com`；
- 或者在 `wrangler.toml` 里加 `routes = [{ pattern = "sign.你的域名.com", custom_domain = true }]` 再 `npx wrangler deploy`。

之后测试、填进 TomoPet 都用这个域名（`https://sign.你的域名.com`），不要用 workers.dev 地址。

## 测试

把下面的地址换成你绑的域名（PowerShell）：

```powershell
$signer = "https://sign.你的域名.com"

# 健康检查：应返回 ok=True, service=tomopet-signer, enabled=True, configured=True
Invoke-RestMethod "$signer/"

# 要一个开场签名（换成你自己直播间的身份码：直播姬 / 网页开播页 → 身份码）
$r = Invoke-RestMethod "$signer/v1/sign" -Method Post -ContentType "application/json" -Body '{"op":"start","code":"你的身份码"}'
$r | ConvertTo-Json
```

返回的 `body` 应该是 `{"code":"你的身份码","app_id":你的app_id}`，`headers` 里有六个 `x-bili-*` 和 `Authorization`。

想完整走一遍（真的在你的直播间开一场再关掉）：

```powershell
$h = @{}; $r.headers.PSObject.Properties | ForEach-Object { $h[$_.Name] = $_.Value }; $h["Accept"] = "application/json"
$start = Invoke-RestMethod $r.url -Method Post -ContentType "application/json" -Headers $h -Body $r.body
$start | ConvertTo-Json -Depth 5        # code 为 0 就对了；data.anchor_info 里是你的直播间

$game = $start.data.game_info.game_id
$e = Invoke-RestMethod "$signer/v1/sign" -Method Post -ContentType "application/json" -Body (@{ op = "end"; game_id = $game } | ConvertTo-Json -Compress)
$h = @{}; $e.headers.PSObject.Properties | ForEach-Object { $h[$_.Name] = $_.Value }; $h["Accept"] = "application/json"
Invoke-RestMethod $e.url -Method Post -ContentType "application/json" -Headers $h -Body $e.body
```

（Windows 自带的 PowerShell 5.1 如果报 Accept 头的错，换 PowerShell 7（`pwsh`）再跑。）

用 curl 的话（Git Bash）：

```bash
curl https://sign.你的域名.com/
curl -X POST https://sign.你的域名.com/v1/sign -H "Content-Type: application/json" -d '{"op":"start","code":"你的身份码"}'
```

常见的 B 站返回码：`4001`/`4002` key 不对（检查两个 secret 有没有贴错、多了空格）；`8002` app_id 不对；`5004`/`5011` 还没上架、只能在自己直播间用；`7007` 身份码不对。

## 接进 TomoPet 并发布

1. 打开 `core/bili-open.js`，填上签名服务的地址（app_id 不用填进程序：它只在 Worker 的 `APP_ID` 里，程序用签名服务时不发 app_id）：
   ```js
   export const DEFAULT_SIGNER_URL = 'https://sign.你的域名.com/v1/sign'; // 用绑的域名，别用 workers.dev；结尾是 /v1/sign
   ```
2. 本地跑 TomoPet，设置 →「直播」→ 签名方式选「签名服务」→ 填你的身份码 → 测试，能看到你的直播间名字就对了。
3. `npm test`，提交，`npm run package`，照常发布新版本。

## 出事了怎么办

**立刻停用签名**（被刷、key 可能泄露、B 站要求等）：把 `wrangler.toml` 里的 `DISABLED` 改成 `"true"`，然后

```powershell
npx wrangler deploy
```

几秒内生效，所有签名请求返回 `503 disabled`，TomoPet 会提示主播改用「自己的 key」。恢复就改回 `"false"` 再部署。
也可以在 Cloudflare 后台 → `tomopet-signer` → Settings → Variables 里直接改 `DISABLED`，但下次 `wrangler deploy` 会被 `wrangler.toml` 里的值覆盖回去。

**封掉某些身份码**（有人拿它乱刷）：

```powershell
npx wrangler secret put BLOCKED_CODES
# 粘贴：AAAAAAAAAAAA,BBBBBBBBBBBB    （逗号分隔；再 put 一次就是覆盖）
```

被封的身份码开场时返回 `403 code_blocked`。

**有人在刷但还不想全停**：把 `wrangler.toml` 里的 `IP_PER_MINUTE` 调低（比如 `"12"`），再 `npx wrangler deploy`。
正常一个主播一分钟只签三四次（每 20 秒续一次，偶尔重试），调到 10～12 也够用；但国内宽带常常几个人共用一个公网 IP，别调得太低。

**key 泄露了**：去 B 站开发者后台重新生成 access_key，然后重新 `npx wrangler secret put ACCESS_KEY_ID` / `ACCESS_KEY_SECRET`。

## 限流（尽力而为）

| 规则 | 默认 | 说明 |
|---|---|---|
| 同 IP 同身份码开场 | 10 秒 1 次 | |
| 同 IP 开场 | 每分钟 6 次 | |
| 同 IP 同场续期 | 8 秒 1 次 | 客户端每 20 秒续一次，出错 10 秒后重试 |
| 同 IP 同场关场 | 5 秒 1 次 | |
| 同 IP 所有签名合计 | 每分钟 30 次 | `IP_PER_MINUTE` |
| 每个实例合计 | 每秒 8 次 | `GLOBAL_PER_SECOND` |

超了返回 `429 {"error":"rate_limited","retry_after":秒}`。请求体超过 2048 字节（或读不出来）的请求也算进「同 IP 所有签名合计」，同 IP 满了以后连请求体都不读。按「IP + 身份码 / 场次」限单场频率，是因为国内很多宽带共用一个公网 IP，同一个 IP 后面可能有好几个主播。

这些计数存在每个 Worker 实例自己的内存里：Cloudflare 会在很多台机器上同时跑很多个实例，实例重启也会清零。
所以它挡得住单个人狂刷，挡不住有组织的滥用；那种情况用上面的 `DISABLED` 或 `BLOCKED_CODES`。
要调就改 `wrangler.toml` 里的 `IP_PER_MINUTE` / `GLOBAL_PER_SECOND` 再部署；发现被刷时可以先把 `IP_PER_MINUTE` 调低（见上面「出事了怎么办」）。

## 费用和免费额度

- 免费计划：每天 10 万次请求（UTC 0 点、也就是北京时间早上 8 点重置），每次请求 10 毫秒 CPU。签一次名不到 1 毫秒。
- 一个主播开着 TomoPet 直播时，大约每 20 秒签一次（续期），**每小时约 180 次**；10 万次 ≈ 每天 550 个主播小时。
- 超了额度当天剩下的请求会失败，TomoPet 显示「签名服务连不上」，主播可以先改用「自己的 key」。
  用的人多了可以升级 Workers 付费计划（每月 5 美元起，含每月 1000 万次请求）。
- Worker 不用 KV、Durable Objects 之类的存储。

## 本地开发（一般用不到）

```powershell
# 在 signer 文件夹里建一个 .dev.vars（已在 .gitignore 里，不会提交），内容：
#   ACCESS_KEY_ID=...
#   ACCESS_KEY_SECRET=...
#   APP_ID=...
npx wrangler dev
```

Worker 的测试在仓库的 `test/signer.test.mjs`，跟着 `npm test` 一起跑，不联网。

## 接口（给写客户端的人看）

```
POST /v1/sign
  {"op":"start","code":"ABCDEF123456"}  |  {"op":"heartbeat","game_id":"<uuid>"}  |  {"op":"end","game_id":"<uuid>"}
  可选请求头 X-TomoPet-Version: <版本号>

200 {"url":"https://live-open.biliapi.com/v2/app/start","body":"{\"code\":\"ABCDEF123456\",\"app_id\":1700000000000}","headers":{x-bili-*…, "Authorization":"…"}}
    → 把 body 原样 POST 到 url，头用 headers，再加 Content-Type: application/json 和 Accept: application/json，拿到就发（nonce 只能用一次，时间戳 10 分钟内有效）。
400 {"error":"bad_request|bad_op|bad_code|bad_game_id"}
403 {"error":"code_blocked"}
405 方法不对（/v1/sign 只收 POST，/ 只收 GET / HEAD）
429 {"error":"rate_limited","retry_after":N}   （同时有 Retry-After 头）
503 {"error":"disabled"} 或 {"error":"not_configured"}
404 其他路径；500 {"error":"internal"}
GET / → {"ok":true,"service":"tomopet-signer","enabled":true,"configured":true}
```

出错的 JSON 还带一句中文 `message`，方便用 curl 排查；客户端只看 `error`。
