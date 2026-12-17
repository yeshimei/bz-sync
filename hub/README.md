# bz-sync-hub（`bz-hub/1` · H1）

bz sync 的自托管在线同步 Hub：一个**独立 Node 进程**，只保存密文 blob、加密条目（entry）与设备/邀请元数据，不做解密、不做合并。
本目录是独立包，**不会被打进 Obsidian 插件的 `main.js`**；设备端插件将来通过 `HubPeerTransport` 连接它（H3+）。

> **当前实现范围：H0 的客户端密码学原语 + H1 的 Hub 进程（建库 / 邀请 / 入网 / 设备鉴权与吊销 / FS 原子存储 / healthz）。**
> H1 还没有 blob 上传下载（H2）、head/changes/commit 与 `HubPeerTransport`（H3–H5）、WebSocket 通知/设置 UI（H6）、云端历史/GC/导出与 Docker 发布（H7）。在 H3 之前，插件设置页不会连接本服务，本服务只提供下面的 `§6.2` 管理/入网接口。

---

## 1. 要求与边界

- **Node ≥ 22**（用 `node:` 内置模块；**零 npm 运行时依赖**）。
- **单实例**：FS 存储 + 进程内 per-vault 串行锁，不支持多副本/集群。
- **TLS 由反向代理终结**（Caddy / nginx）。本进程只讲明文 HTTP；默认只绑定 `127.0.0.1`（loopback 调试）。
  绑定非 loopback 地址必须显式 `--allow-insecure-local`，并确保前面有可信 TLS 反代；公网不要把裸 HTTP 端口直接暴露。
- Hub **没有 VK，也不能解密**内容/元数据/库名；它只做鉴权、限速、CAS（H2/H3）与搬运。管理员令牌/设备令牌没有 VK 读不到内容。
- 单 blob 明文上限 64 MiB、单条 `metaC` ≤ 16 KiB、单库默认配额 5 GiB、邀请默认 10 分钟（≤ 3600 秒）、一次性。
- 邀请 secret 的短时原值存储与风险见 §8。

## 2. 构建与运行

```powershell
# 在仓库根（bz-sync worktree）
node hub/build.mjs                    # 等价于 cd hub; npm run build；产物 hub/dist/cli.mjs（gitignored，不提交）
node hub/dist/cli.mjs --version
node hub/dist/cli.mjs serve --data D:\bz-hub-data --port 8787 --host 127.0.0.1
```

`hub/dist/cli.mjs` 是单文件 ESM（`#!/usr/bin/env node`），只 import `node:` 内置模块；构建使用根 `devDependencies` 的 esbuild，`hub/package.json` 自身不装依赖。

| 参数 | 说明 |
|---|---|
| `--data <dir>` | 数据目录（必填；或 `BZ_HUB_DATA_DIR`） |
| `--port <0..65535>` | 监听端口（默认 8787；`0` = 随机空闲端口，启动日志会打印实际端口） |
| `--host <host>` | 监听地址（默认 `127.0.0.1`） |
| `--quota <bytes>` | 之后新建 vault 的默认配额（默认 5 GiB；或 `BZ_HUB_DEFAULT_QUOTA`） |
| `--allow-insecure-local` | 允许绑定非 loopback 地址（TLS 由反代终结时用） |
| `--help` / `-h`、`--version` / `-V` | 用法 / 版本 |

环境变量：`BZ_HUB_DATA_DIR`、`BZ_HUB_PORT`、`BZ_HUB_ADMIN_TOKEN`、`BZ_HUB_DEFAULT_QUOTA`、`BZ_HUB_TRUST_PROXY=1`。CLI 参数 > 环境变量 > 默认值。

### 管理员令牌

- **首次启动**未设置 `BZ_HUB_ADMIN_TOKEN`：进程生成 32 字节随机令牌（base64url，43 字符），**仅在启动输出里打印一次**，`hub.json` 只存它的 `sha256`；重启后不再打印、也无法从磁盘还原。请立刻离线保存。首次 `hub.json` 的写入延后到所有 vault 校验/加载成功之后：若 dataDir 里已有损坏的 vault 导致启动失败，不会留下一个没人见过明文的自动生成 hash；移除坏 vault 后重启会重新生成并打印可用令牌（也可随时用 `BZ_HUB_ADMIN_TOKEN` 指定/轮换）。
- 推荐部署时通过 `BZ_HUB_ADMIN_TOKEN` 注入：**32–4096 个可见非空白 ASCII 字符**（`0x21..0x7e`；不能含空格、制表、换行、控制字符，须能被 `Authorization: Bearer <token>` 原样携带）；不满足启动即失败。环境变量提供时以它的哈希为准并更新 `hub.json` 里旧哈希；进程不会把 env 令牌打印出来。
- 管理员令牌用于建库、注册/吊销设备、查状态；**不能**作为设备令牌跑设备接口。丢失时停服后用 `BZ_HUB_ADMIN_TOKEN` 设新值启动即可轮换（不涉及 VK/设备令牌）。

### 停止

`SIGINT` / `SIGTERM` 会优雅关闭 HTTP server 后退出。成功响应前数据已经原子落盘；响应后立即被杀掉再重启不会丢已确认的变更。

### 明文 HTTP / localhost 语义

- 默认 `--host 127.0.0.1`（或 `localhost` / `::1`）时允许直接启动，仅供**本机调试或其后本地反代**使用。
- 任何非 loopback 的 host（`0.0.0.0` / 局域网 IP / 域名）**没有 `--allow-insecure-local` 就拒绝启动**并打印原因。生产部署推荐：hub 绑 `127.0.0.1`，Caddy/nginx 在前端提供 HTTPS/WSS 并反代。
- Hub 自身不终止 TLS、不校验证书；移动端不要依赖 `requestUrl` 的宽松证书校验，也不要直连裸 HTTP。

## 3. 数据目录与备份

```
<dataDir>/
  hub.json                          # schemaVersion、adminTokenHash(sha256)、createdAt、config.defaultQuotaBytes
  vaults/<vaultId>/vault.json       # vaultId、createdAt、seq(0)、tombstoneFloor(0)、quotaBytes、status、
                                    # devices{deviceId → tokenHash/platform/createdAt/lastSeenAt/cursor/revokedAt?}
                                    # invites{inviteId → secret?(短时原值)/secretHash/createdBy/createdAt/expiresAt/maxUses/usedAt?/usedBy?}
  tmp/                              # 预留（H2+ 上传/临时）
```

- 所有 JSON 用「同目录临时文件 + fsync（best-effort）+ rename」原子写；文件 `0600`、目录 `0700`（Windows 上 chmod 失败忽略）。中断/序列化失败时旧文件保持原样。
- **JSON 损坏 / 字段非法 / `schemaVersion` 不支持 → 启动直接报错退出（fail-closed）**，不会静默重建或把坏文件当空库覆盖。
- 备份：停服后整目录打包最稳（或热备 `hub.json` + `vaults/` + `tmp/` 的一致快照）。目录里仍有 `adminTokenHash`/设备 token 哈希/短时邀请 secret，按敏感数据保管。
- 恢复：解包到新目录，`--data` 指过去启动。
- 单实例：不要同时让两个进程写同一个 dataDir（进程内锁不跨进程）。
- 文件权限在 Windows 上不等价于 POSIX `0600/0700`；Windows 上请依赖磁盘/用户目录 ACL。

## 4. 安全与隐私口径

- **服务端零知识**：Hub 不存 VK、不派生 key、不解析密文。`vault.json` 里只有随机 vaultId、token 哈希、设备平台/时间/游标、邀请元数据与密文大小等运营数据；不存路径/库名/笔记/记录/明文哈希。
- 设备 token 由 hub 生成（32 字节随机 base64url），**只在注册/入网响应里返回一次**，只存 `sha256`；`Authorization: Bearer <deviceToken>`。管理员令牌同理只存 `sha256`。
- 吊销立即生效（旧 token 再请求返回 `401 device-revoked`）；管理员给已存在 deviceId 重新注册会换新 token、清 `revokedAt`、把 `cursor` 归零，旧 token 立即失效。被吊销设备的已下载内容与 VK 无法收回（H1 尚无内容接口；VK 轮换 v1 不做）。
- **邀请 secret（lead 修订口径，如实披露）**：`enroll` 的证明是 `HMAC-SHA256(raw inviteSecret 32B, "bz-sync/hub/enroll/v1|"||vaultId||"|"||inviteId||"|"||deviceId)`；HMAC 验证必须持有密钥，因此 hub 在邀请有效期内**在 `vault.json`（0600）里保存 `inviteSecret` 原值**用于验证 proof，而不是只存哈希。原值只在创建邀请的响应里回显那一次；不出现在 `status`/日志/其他查询。兑换成功、过期（`now >= expiresAt`）或已用记录都会被删除 `secret` 字段（启动时、每次 vault 操作时、以及**周期 sweep** 都会清理；CLI/`runCli` 默认 60 秒 timer，`INVITE_SWEEP_INTERVAL_MS`，测试用短 interval 走真实 `runCli` 路径验证）；`secretHash`（sha256）仅作审计/去重，**不用于验证**。记录本身保留以便之后返回 `invite-used` / `invite-expired`。
  - **风险**：有效期内（默认 600 秒、最多 3600 秒）能读到 hub 数据盘/进程内存的人可以抢先兑换未使用的邀请。这与邀请链接/二维码泄露同一量级；请把数据目录当敏感目录、把邀请当一次性密码，并用私密渠道发送二维码/链接。
  - 邀请深链还会携带 **VK（恢复码）**——链接等同于「入网后可读全库的钥匙」。只展示一次、10 分钟过期、单次使用，过时/用后立即失效；不要贴到群聊或长期记录。Hub 本身既看不到 VK 也无法轮换它。
- **HTTP 安全**：无 CORS 通配（不发 `Access-Control-Allow-Origin`），`X-Content-Type-Options: nosniff`，`Cache-Control: no-store`。错误体不返回堆栈、不回显 token/secret/proof/body；JSON 请求体上限默认 256 KiB（超 `413 too-large`）。
- **原型污染防护（H1 review M-2）**：`deviceId` 除字符集/长度外，还拒绝 `.`/`..` 以及 `Object.prototype` 自带键名（`__proto__`、`constructor`、`prototype`、`toString`、`valueOf`、`hasOwnProperty`、`__defineGetter__` 等）；register/enroll 返回 `400`，revoke 保留键按不存在设备返回 `404`。所有 `devices`/`invites` 查找都先 `Object.hasOwn`（写入前已校验/生成 id），启动加载旧 `vault.json` 若含保留键直接 fail-closed（`corrupt-vault`）——不依赖单一防线。
- **日志**：默认只输出每请求一行结构化信息（时间/级别/方法/**路由模板**/状态码/耗时/远端地址/vaultId 前 8/deviceId 前 8）。不记 `Authorization`、header、body、query、token、secret、proof、完整路径或库名。
- **`BZ_HUB_TRUST_PROXY=1` 部署前提（H1 review L-2）**：只有在前面的可信反向代理**覆盖/清洗** `X-Forwarded-For`（而不是 `$proxy_add_x_forwarded_for` 这类追加）**且 hub 只监听回环/受信内网**时才可启用。启用后 remote 与 enroll IP 限速取 XFF 最左跳；若客户端可自带左值或直连 hub，就可伪造不同 IP 绕过 enroll 10 次/分并撑大限速桶。该头**绝不用于鉴权**（鉴权只用 Bearer token）。默认关闭时用 socket remoteAddress。
- **请求体/超时部署风险（H1 review L-3）**：超限 body 会被读完并丢弃（分块累计、内存有界）后才返回 `413 too-large`，不会提前断连；请在反向代理设置请求体上限与读写超时，别把 Node 端口直接暴露公网（默认只监听 loopback，非 loopback 需显式 `--allow-insecure-local` + TLS 反代）。

## 5. API 一览（`/bz/v1`，`bz-hub/1`）

请求/响应均为 UTF-8 JSON（`Content-Type: application/json; charset=utf-8`；请求体需带 `Content-Type: application/json`）。
成功体带 `ok:true`；失败体严格 `{ok:false,error:{code,message?,retryAfterSec?}}`。未知字段忽略；已知 id/字段非法 → `400 bad-request`。

| 方法与路径 | 鉴权 | 请求 | 成功 |
|---|---|---|---|
| `GET /bz/v1/healthz` | 无 | — | `200 {ok:true,version,protocol:1,minClient}`（无任何 vault 信息） |
| `POST /bz/v1/admin/vaults` | `Bearer <admin>` | `{vaultId, device:{deviceId,platform}}` | `201 {ok:true,vaultId,seq:0,deviceToken}`；重复 `409 vault-exists` |
| `POST /bz/v1/admin/vaults/:id/devices` | admin | `{deviceId,platform}` | `200 {ok:true,deviceToken}`；同 deviceId 旧 token 作废、清吊销、cursor=0 |
| `POST /bz/v1/admin/vaults/:id/devices/:deviceId/revoke` | admin | — | `200 {ok:true}`（幂等；未知设备 `404 not-found`） |
| `GET /bz/v1/admin/vaults/:id/status` | admin | — | `200 {ok:true,seq,devices:[{deviceId,cursor,lastSeenAt,revoked}],bytes,quota}`（H2 起 `bytes` 为已完成 blob 实际字节；H1 时恒 0） |
| `POST /bz/v1/invites` | `Bearer <device>`（vault 取自 token） | `{ttlSec?,maxUses?}`；ttlSec 默认 600、整数 1..3600；maxUses 仅 `1` | `201 {ok:true,inviteId,secret,expiresAt}`（secret 只回一次；`expiresAt = now + ttlSec*1000`） |
| `POST /bz/v1/enroll` | 无（邀请证明 + IP 限速） | `{vaultId,inviteId,deviceId,platform,proof}` | `201 {ok:true,deviceId,token}`（`token` 只回一次） |

`platform` ∈ `desktop|mobile`。`vaultId` = 16 随机字节 base64url 无填充（22 字符）；`deviceId` = `[A-Za-z0-9_.:-]{1,128}` 且**不是** `.`/`..`/`Object.prototype` 保留键名（`__proto__`、`constructor`、`prototype`、`toString` 等）；`inviteId` = `[A-Za-z0-9_-]{1,128}`（服务端生成 16 字节随机 → 22 字符；同样拒绝保留键）；`deviceToken`/`secret` = 32 字节随机 base64url（43 字符）；`proof` = 43 字符 base64url。管理员令牌 = 32–4096 个可见非空白 ASCII。

### 错误与状态码

| HTTP | `error.code` | 场景 |
|---|---|---|
| 400 | `bad-request` | JSON 畸形/空/非对象、Content-Type 非 `application/json`、字段缺失/类型或格式非法（含 `vaultId`/`inviteId`/`deviceId`/`platform`、`ttlSec`/`maxUses` 越界）、路径参数非法/编码坏 |
| 401 | `unauthorized` | 缺/错管理员令牌（admin 路由）；缺/错/已轮换掉的设备令牌（`/invites`） |
| 401 | `device-revoked` | 设备 token 对应设备已被吊销（`/invites`） |
| 403 | `invite-invalid` | enroll 的 vault 不存在、invite 不存在/不属于该 vault、或 proof 错（统一口径，避免枚举 oracle；不回显期望值） |
| 403 | `invite-expired` | 邀请 `now >= expiresAt`（同时擦除其 secret） |
| 403 | `invite-used` | 邀请已兑换过（并发同邀请的第 2+ 个也走这里） |
| 404 | `not-found` | 未知路径/路由；未知的合法 vaultId；吊销的 device 不存在 |
| 405 | `method-not-allowed` | 已知路径用了不支持的方法（无 CORS `OPTIONS` 预检） |
| 409 | `vault-exists` | 管理员建库时 vaultId 已存在 |
| 409 | `device-exists` | enroll 的 deviceId 已存在（**仅在 proof 正确后**才返回；含已吊销设备） |
| 413 | `too-large` | 请求体超过上限（默认 256 KiB；读完丢弃后返回，见 L-3） |
| 429 | `rate-limited` | 每设备发邀请 5 次/分；enroll 每 IP 10 次/分。响应带 `Retry-After` 头（秒）与 `error.retryAfterSec` |
| 500 | `internal-error` | 未预期错误（不回堆栈/详情） |

**限速细节**：固定窗口；邀请按 `(vaultId, deviceId)`，认证成功后**每一次**创建尝试都计数（包括随后的 400 坏 body）；enroll 按客户端 IP，**最先检查**，所有尝试（含坏 body/错 proof）都计数。窗口从该 key 的第一次尝试起算 60 秒。`BZ_HUB_TRUST_PROXY=1` 时 enroll 的 IP 取 `X-Forwarded-For` 第一跳，否则取 socket remoteAddress（启用前提见 §4 的 L-2 警示）。限速器在周期 sweep 中 `prune(now)` 清掉过期桶；`FixedWindowRateLimiter` 默认最多 10000 个桶，建新桶前先 prune，仍满则淘汰窗口最早的桶（防止内存无限增长）。

**enroll 的判定顺序**（在 vault 锁内）：vault/invite 存在性 → 已用 `invite-used` → 过期 `invite-expired` → 恒定时间校验 proof（错 → `invite-invalid`）→ 设备已存在 `device-exists` → 成功（标记 `usedAt`/`usedBy`、删除 `secret`、登记设备并生成新 token）。所以错 proof 不会消耗邀请、也不会暴露设备是否存在；邀请过期/已用的 secret 在响应前已删除。
**设备重新注册（管理员路由）**：同一 `deviceId` 生成新 token（旧 token 作废）、清掉 `revokedAt`、`cursor` 重置为 0；若该 deviceId 之后走 enroll，仍会得到 `device-exists`（恢复/再入网走管理员路由）。

### 匿名/未知路由

- 未知路径 → `404 {ok:false,error:{code:'not-found',message:'route not found'}}`；已知路径错方法 → `405 ... code:'method-not-allowed'`。
- 没有 CORS 通配头；不接受跨源浏览器预检。认证只看 `Authorization: Bearer`，不看 `Origin`。

## 6. curl 流程（本机调试）

窗口 A：启动 hub。

```powershell
$env:BZ_HUB_ADMIN_TOKEN = '请替换为至少 32 字符的高熵管理员令牌'
node hub/dist/cli.mjs serve --data D:\bz-hub-data --port 8787 --host 127.0.0.1
```

窗口 B（PowerShell；把 `$admin`、`$owner`、`$inviteSecret` 换成上一步的真实值——不要写进脚本文件/仓库）：

```powershell
$base = 'http://127.0.0.1:8787/bz/v1'
$admin = '...'
$vaultId = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(16)).TrimEnd('=').Replace('+','-').Replace('/','_')

# 1) healthz
curl.exe -s "$base/healthz"
# {"ok":true,"version":"0.1.0","protocol":1,"minClient":"0.1.0"}

# 2) 管理员建库（首台设备 deviceId=desktop-a）
curl.exe -s -X POST "$base/admin/vaults" -H "Authorization: Bearer $admin" -H "Content-Type: application/json" `
  -d "{`"vaultId`":`"$vaultId`",`"device`":{`"deviceId`":`"desktop-a`",`"platform`":`"desktop`"}}"
# 201 {"ok":true,"vaultId":"...","seq":0,"deviceToken":"<ownerToken>"}

# 3) 设备发邀请（secret 只在这里返回一次）
$owner = '<ownerToken>'
curl.exe -s -X POST "$base/invites" -H "Authorization: Bearer $owner" -H "Content-Type: application/json" -d '{}'
# 201 {"ok":true,"inviteId":"...","secret":"...","expiresAt":<ms>}

# 4) 新设备计算 proof 并 enroll（secret 取上一步响应，只放环境变量/内存）
$env:INVITE_SECRET = '<inviteSecret>'; $env:VAULT_ID = $vaultId; $env:INVITE_ID = '<inviteId>'; $env:DEVICE_ID = 'phone-b'
$proof = node -e "const {createHmac}=require('node:crypto');console.log(createHmac('sha256',Buffer.from(process.env.INVITE_SECRET,'base64url')).update('bz-sync/hub/enroll/v1|'+process.env.VAULT_ID+'|'+process.env.INVITE_ID+'|'+process.env.DEVICE_ID).digest('base64url'))"
curl.exe -s -X POST "$base/enroll" -H "Content-Type: application/json" `
  -d "{`"vaultId`":`"$vaultId`",`"inviteId`":`"<inviteId>`",`"deviceId`":`"phone-b`",`"platform`":`"mobile`",`"proof`":`"$proof`"}"
# 201 {"ok":true,"deviceId":"phone-b","token":"<phoneToken>"}

# 5) 管理员状态
curl.exe -s "$base/admin/vaults/$vaultId/status" -H "Authorization: Bearer $admin"
# 200 {"ok":true,"seq":0,"devices":[{"deviceId":"desktop-a","cursor":0,"lastSeenAt":...,"revoked":false},...],"bytes":0,"quota":5368709120}

# 6) 吊销（幂等）
curl.exe -s -X POST "$base/admin/vaults/$vaultId/devices/phone-b/revoke" -H "Authorization: Bearer $admin"
# 200 {"ok":true}
# 之后 phoneToken 访问 POST /invites → 401 {"ok":false,"error":{"code":"device-revoked"}}
```

（`curl.exe -s` 会按 PowerShell 引号规则接收 `-d`；JSON 里的双引号用反引号转义。生产环境把 `$base` 换成反代后的 `https://<host>[/prefix]/bz/v1`。）

## 7. 测试与验证（开发）

在仓库根：

```powershell
npm run typecheck                                   # 根 tsconfig（src + tests，含 tests 引用的 hub/src 模块）
npm test                                            # vitest：含 tests/hub-cli.test.ts、hub-smoke.test.ts 等
node esbuild.config.mjs once                       # 插件产物（hub 代码不进 main.js，字节应不变）
cd hub; npm run typecheck; cd ..
node hub/build.mjs                                  # hub/dist/cli.mjs
node scripts/lint-obsidian.mjs                     # 只扫插件 src；hub/ 是 Node 包不涉 UI（新代码 0 error/无新增 warning）
```

- `tests/hub-auth.test.ts`：令牌哈希/生成、恒定时间比较、设备 id 校验、固定窗口限速。
- `tests/hub-store.test.ts`：目录布局、原子写、0600/0700（非 Windows）、损坏 JSON fail-closed、并发串行、secret 清理与重启。
- `tests/hub-h1.test.ts`：真实 `127.0.0.1:0` HTTP `fetch` —— healthz、建库（含并发）、注册/吊销/状态、邀请（含 5 次/分限速）、enroll（H0 proof + 独立 Node HMAC 对照、错 proof/过期/已用/device-exists、并发恰 1 成功、IP 10 次/分与 trustProxy）、404/405/413、日志脱敏、重启持久化、周期/操作清理。
- `tests/hub-cli.test.ts`：参数/环境变量解析、loopback 语义、管理员令牌仅打印一次、env 令牌不回显。
- `tests/hub-smoke.test.ts`：`execFileSync` 构建后用 `child_process.spawn` 真起 `hub/dist/cli.mjs`（`--port 0`）：healthz → admin 建库 → invite → enroll → status → kill → 同 dataDir 重启 → status 与设备 token 仍在。
- `tests/hub-protocol.test.ts` / `tests/hub-crypto.test.ts`：H0 契约/深链与密码学原语（H0 独立 review 后 49 条）。

## 8. 限制与未做（H1 明确边界）

- **没有** `/head`、`/changes`、`/commit`、blob 上传/下载/续传、cursor 更新、WebSocket 通知（H2–H6）。`seq` 恒为 0、`tombstoneFloor` 恒为 0、`bytes` 恒为 0；`vault.json` 里预留了这些字段但没有 entries/blobs/upload/history 目录。
- 不提供管理员 status 之外的运维接口（备份导出、配额调整、设备列表别名、Web 管理台）与 Docker/镜像/反代示例脚本；部署方式见 §1/§2 的文字（H7）。
- 不做 TLS、不自动续期证书、不做 CORS/浏览器管理台；不做多租户/账号/OAuth；不做 VK 轮换、云端历史恢复、GC、跨设备冲突（沿用设计 v1 限制）。
- 日志默认写 stdout（结构化单行）；没有日志文件轮转；`BZ_HUB_TRUST_PROXY=1`（env，不是 CLI flag）只影响 remote 的第一跳取值与 enroll 限速 bucket，**不用于鉴权**（启用前提见 §4 的 L-2 警示）。
- 邀请/设备记录不做按时间的历史清理（已用/过期邀请记录保留用于返回 `invite-used`/`invite-expired`；只是 secret 字段会被删除）。长时间运行的数据目录体积主要随邀请/设备记录增长，v1 接受。
- 没有错误上报/指标端点；`429` 的限速状态在进程内存中，重启后清零；桶数有上限（invite/enroll 默认 10000，按窗口最早淘汰；上传字节桶随 sweep prune 但未设上限，H2 报告记录）。
- 超限请求体会被读完丢弃后 `413`（见 L-3）；反向代理应设 body 上限/超时，生产环境不要直连 Node 端口。
