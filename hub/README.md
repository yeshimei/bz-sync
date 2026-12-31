# bz-sync-hub（`bz-hub/1` · H1+H2+H3+H4+H5）

bz sync 的自托管在线同步 Hub：一个**独立 Node 进程**，只保存密文 blob、加密条目（entry）与设备/邀请元数据，不做解密、不做合并。
本目录是独立包，**不会被打进 Obsidian 插件的 `main.js`**；设备端插件将来通过 `HubPeerTransport` 连接它（H3+）。

> **当前实现范围：H0 的客户端密码学原语 + H1 的 Hub 进程（建库 / 邀请 / 入网 / 设备鉴权与吊销 / FS 原子存储 / healthz）+ H2 的 blob 上传/下载/续传（服务端路由 + 会话/TTL/GC/配额/字节限速，设备端 `src/platform/hub-blob-client.ts`）+ H3 的 head/commit/entries/tombstones（`GET /bz/v1/head`、`POST /bz/v1/commit`）与设备端 `HubPeerTransport implements PeerTransport`，以及 `SyncEngine.syncHubPeer(peer, transport, manual)` 最小接缝（复用现有 `runPeerSync` 规划/合并/冲突/基线逻辑；**hub peer 不写进 `settings.peers`**，基线仍走 `state.peers[hubPeerId]`）。**
> H4 已做：`POST /bz/v1/cursor` 设备游标确认、`HubPeerTransport.confirmCursor`、`confirmDeletionBatch(id, hubTransport?)`/`keepDeletionBatch(id, hubTransport?)` 及 A/B/C/离线/双删测试（见 H4 节）。H5 已做：空设备从 hub data entries 按 adapter 规则发现并写回 bz-bill/reader 集合、记录合并/冲突路径；部分覆盖见 H5 节。尚未做：WebSocket 通知/设置 UI/真机接线（H6）、云端历史/版本/恢复/导出/Docker（H7）。服务端仍**不做服务器端解密/合并**；`seq` 现在是真实 commit 序号，`tombstoneFloor` 仍恒为 0（tombstone GC 未做）。`src/main.ts` 未 import hub 客户端/服务端代码；`src/platform/hub-transport.ts` 未进 `main.js`，但 `SyncEngine` 的 `syncHubPeer` 接缝与 H3 复核的两处 engine 最小改动（agreed conflict tombstone、resolved-gated commitPending）会进入 bundle：`main.js` 从 2,014,843 → **2,047,811** 字节（H5 记录矩阵与 fix(sync) 后 fresh；无 hub 服务端/transport 代码）。`hub/dist/cli.mjs` fresh 约 101.4 KB（H4 本 checkout 实测 103,865 B；临时 worktree 可能因行尾/构建环境相差约 17B；fresh build 可运行/可 `--help`）。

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
  vaults/<vaultId>/blobs/<ab>/<blobId>   # H2 已完成的 opaque BZB1 密文（0600；按 blobId 前 2 字符分目录；原子 rename 才可见）
  vaults/<vaultId>/uploads/<uploadId>.json   # H2 上传会话元数据（0600；无 received 字段，offset 以 .part 实际长度为准）
  vaults/<vaultId>/uploads/<uploadId>.part   # H2 已收密文字节（0600；未完成时；成功后 rename 为最终 blob 并删除会话 JSON）
  tmp/                              # H0/H1 预留临时目录
```

`vault.json` 在 H2 新增可选字段：`blobs{blobId → {blobId, ctSize, createdAt}}`（已完成 blob 元数据）与 `blobRefs{blobId → ref[]}`（持久化 GC 引用保护）。旧 H1 `vault.json` 没有这些字段 = 空。

H3 在 **同一 `vault.json`** 里新增可选字段：`entries{key → {key, rev, v, deleted, blobId|null, ctSize, metaC, updatedAt}}`（当前 head，含 tombstone）、`commits{commitId → {commitId, deviceId, seq, applied, opsHash, at}}`（幂等表）。`seq`、`entries`、`blobRefs`（head 引用）、`commits`、设备 `cursor/lastSeenAt` 都在**一次原子写**里提交：不存在「seq 涨了 entries 没变」或「commit 记录了但 entries 没写」的中间态（崩溃要么旧要么新；启动损坏 fail-closed）。H3 commit 把 `blobRefs` 的 `head:<key>` 引用按新 head 全量重建（保留非 `head:` 的 refs，供 H7 历史将来用）；被替换/删除的旧 blob 只失去 `head:` 引用，**commit 不删 blob 文件**（H2 GC 24h 宽限 + refs 决定）。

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

### H2：Blob 上传 / 下载 / 续传 API

全部需要**设备** `Authorization: Bearer <deviceToken>`（admin token 不可用）；vault 由 token 所属 vault 决定，**跨 vault 不可读写**（别的 vault 查不到你的 blob/会话 → 404）。吊销/错 token 与 H1 一致（401 `device-revoked` / 401 `unauthorized`）。`blobId` 是 43 字符 base64url（`base64url(SHA-256(envelope))`），`uploadId` 是服务端生成的 22 字符 base64url；路径参数不合法 → 400。

| 方法与路径 | 鉴权 | 请求 | 成功 |
|---|---|---|---|
| `HEAD /bz/v1/blobs/:blobId` | device | — | `200` + `Content-Length`（文件大小）+ `Content-Type: application/octet-stream` + `Accept-Ranges: bytes`（无 body）；不存在 `404`（HEAD 无 body；客户端据此上传） |
| `POST /bz/v1/blobs/:blobId/uploads` | device | JSON `{size}`（最终 envelope 的声明总字节数；非负安全整数，≤ `HUB_MAX_ENVELOPE_BYTES`） | blob 已存在 → `200 {ok:true,exists:true,blobId}`（不建会话/不占新配额）；否则**新建或幂等复用**该设备在此 blob 的活跃会话 → `201 {ok:true,uploadId,offset,chunkSize}`（`chunkSize` 恒 1 MiB） |
| `HEAD /bz/v1/blobs/:blobId/uploads/:uploadId` | device（会话所属设备） | — | `200` + 响应头 **`Upload-Offset`**（已收字节 = `.part` 实际长度）与 **`Upload-Size`**（声明总长），无 body（HEAD 语义）；不存在/已过期/不属于该设备或该 blobId → `404`（客户端重新 POST） |
| `PATCH /bz/v1/blobs/:blobId/uploads/:uploadId` | device（会话所属设备） | 原始字节 body（`Content-Type: application/octet-stream`，≤ 1 MiB）；头 `Upload-Offset: <N>` 必填；末块 `Upload-Complete: 1`（可 `0`/缺省=非末块） | 非末块 `200 {ok:true,offset}`；末块校验通过 `200 {ok:true,complete:true,blobId}`；失败见下表/下方规则 |
| `GET /bz/v1/blobs/:blobId` | device | 可选单段 `Range` | 无 Range `200` 原始密文（`Content-Length`、`Content-Type: application/octet-stream`、`Accept-Ranges: bytes`）；单段 Range `206` + `Content-Range: bytes a-b/total` + `Content-Length` |

**PATCH 规则（按顺序）**

1. 头校验：`Upload-Offset` 必须是 `\d+` 的安全整数；`Upload-Complete` 只接受 `1`/`0`/缺省；`Content-Type` 必须是 `application/octet-stream`；缺/坏 → `400 bad-request`。body 超过 1 MiB → `413 too-large`（读完丢弃，不追加）。
2. 会话校验（每 upload 串行锁内）：不存在、不属于当前设备、blobId 不匹配、已过期（空闲 ≥1h 或总 TTL ≥24h）→ `404 not-found`（过期会话与 `.part` 随即清理；客户端重新 POST）。**不暴露其他设备/其他 vault 的会话。**
3. `Upload-Offset` ≠ 当前已收（`.part` 实际长度）：`409 offset-mismatch`，错误体为 `{ok:false,error:{code:"offset-mismatch",message:"upload offset mismatch",offset:<当前已收字节>}}`（`error.offset` 可解析）；**不追加任何字节**。
4. `data.length > chunkSize` → `413 too-large`；`received + data.length > size` → `400 bad-request`；均不追加。
5. `Upload-Complete: 1`：若 `received + data.length !== size` → 删除会话 JSON 与 `.part`，`400 blob-mismatch`（不落正式 blob）；若相等 → 追加+fsync → 读 `.part` 计算 `sha256(bytes)`，与 blobId 不符 → 删除会话与 `.part`，`400 blob-mismatch`；通过 → 原子 `rename(.part → blobs/<ab>/<blobId>)`（半截永不可见）→ 写 vault blobs 元数据 → 删除会话 JSON，`200 {ok:true,complete:true,blobId}`。
6. 非末块：先追加 `.part`（写后 fsync best-effort）再原子更新会话 JSON（`updatedAt=now`）；零字节 PATCH 仅刷新 `updatedAt` 并返回当前 offset，可用于续活。总 TTL 从 `createdAt` 起算，任何活动都不延长。

**幂等/续传**：同设备+同 blobId 的活跃会话，同 `size` 再次 POST → 同一个 `uploadId`、当前 `offset`（来自 `.part` 实际长度；POST 恢复也会刷新 idle）；`size` 不同 → `409 size-mismatch`（不新建、不改会话）；不同设备各自建会话（互不可见）。blob 已存在 → `200 exists:true`（任意 size 都只回 exists，不建会话）。完成后的重复末块/旧 uploadId PATCH → `404 not-found`（客户端先 GET/HEAD 或 POST 得到 exists）；重复 POST 恒 `200 exists:true`。并发两个 PATCH 同一 upload 由每 upload 锁串行：一个按 offset 成功，另一个看到新 offset → `409 offset-mismatch`（附当前 offset），不会交错/覆盖。

**Range**：只支持单段 `bytes=a-b`、`bytes=a-`、`bytes=-n`；`a >= size`、`b >= size`、`b < a`、多段、其他单位/不可解析 → `416` + `Content-Range: bytes */<size>`，body 为 JSON `bad-request`（`message:"range not satisfiable"`）。`a-b` 的 `b` 超过文件尾按 416 处理（比 RFC 的 clamp 更严；客户端只会请求 `bytes=received-`）。Range 只省流量：设备端仍整段校验 hash 再解密。服务端 GET 目前把文件读入内存后切片（单 blob ≤64 MiB）；不做流式。

**配额（`quota-exceeded` → 413）**：准入时 `used + reserved + size > quotaBytes` 拒绝。`used` = 已完成 blob 的 `ctSize` 之和；`reserved` = 当前所有活跃上传会话的声明 `size` **全额**之和（不同设备重复上传同一 blob 会重复预留，保守但安全；完成/过期后释放）。`GET .../status` 的 `bytes` = **仅已完成 blob** 的实际密文字节（不含进行中预留）；`quota` 为库配额。配额在 POST uploads 时检查，PATCH 不重复检查；已存在 blob 的 POST 不占新配额。

**上传字节限速**：每 `(vaultId, deviceId)` 固定窗口 60s，默认 **100 MiB/窗口**（`startHubServer({uploadRateLimit})` 可配）；只对 PATCH 的原始 body 字节计数（认证后、append 前；被 429 拒绝的尝试不扣预算，offset-mismatch 等已读 body 的尝试会扣）。超限 → `429 rate-limited` + `Retry-After`（秒）+ `error.retryAfterSec`；不追加。桶随周期 sweep prune；H2 未给上传字节桶设 maxBuckets 上限（invite/enroll 有 10000 上限）。

**上传会话清理**：空闲 **1h**（`now - updatedAt >= 1h`；`updatedAt` 在成功非末块 PATCH（含零字节）和同 size 恢复 POST 时刷新）或总 TTL **24h**（`now - createdAt >= 24h`）→ 删除 `.json` + `.part`。触发：启动加载时、每次 POST/HEAD uploads（`beginUpload`/`inspectUpload` 先清理该 vault 过期会话）、PATCH 校验时、服务周期 sweep（CLI 默认 60s）与 `sweepStorage()`。重启后 `.part` 与 `.json` 仍在 → 可续传；`received` 不存元数据，**以 `.part` 实际长度为准**。启动恢复：扫描 `uploads/*.json`；JSON 损坏/字段非法/`part.length > size` → 丢弃该会话及 `.part`（临时上传状态不阻塞启动，也不当空会话复用/覆盖；客户端重新 POST）；无对应会话的 `.part`/未知临时文件删除；合法会话即使 `.part` 缺失也按 offset 0 恢复。

**Blob 元数据恢复**：启动扫描 `blobs/<ab>/<blobId>`：文件存在但元数据缺失 → 补 `ctSize` 并以启动时刻作为 `createdAt`（宽限期重新起算，安全）；元数据存在但文件缺失 → 移除元数据。完成路径先 rename 文件再写 vault 元数据（中间崩溃 → 重启补元数据）；最终 blob 只经原子 rename 可见。

**GC（H2 安全引用保护；H3 已接 head）**：只删「**无任何引用 + 无活跃上传会话引用 + 自 `createdAt` 起 ≥24h 宽限期**」的已完成 blob。受保护集合 = `vault.blobRefs` 中 ref 列表非空的 blobId ∪ 调用方传入的 `referencedBlobIds` ∪ 当前活跃上传会话的 blobId。API：`HubStore.setBlobRefs(vaultId, blobId, refs[])`（H3 commit 写 `head:<key>`；空数组移除引用；**加非空引用时会校验最终文件仍存在，若等待锁期间 GC 已删则抛 `HubStoreError('blob-missing')` 且不加 ref**）、`HubStore.gcBlobs(vaultId, {now?, referencedBlobIds?})`、`HubServer.sweepStorage()`（清理过期上传会话 + 对全部 vault GC，返回计数 `{deletedUploads, deletedBlobs, keptBlobs}`，不含路径/内容）；周期 timer 默认 60s 调 `sweepExpiredSecrets()` + `sweepStorage()`（并用同一 `now` prune 三个限速器）。**H2 不会在未检查引用的情况下全删**；H3 在 commit 时维护 `blobRefs`（`head:<key>`），GC 默认保护所有未确认无引用的 blob。**GC 的最终文件 `rm` 在 vault 锁内执行**（与 `beginUpload`/`setBlobRefs`/`commit` 串行，没有「先删元数据、放锁、再 rm」窗口）；单个 `rm` 失败 → 保留元数据、不计 `deleted`、下次 GC 重试（不抛半提交错误）；不动任何 `.part`；GC 本身不写日志（计数由调用方决定是否记录）。**`beginUpload` 的 exists 应答会刷新 `createdAt=now`**（给刚回答 exists 的旧未引用 blob 重新 24h 宽限，避免紧接着的 GC 把它删掉；代价是设备 token 可借重复 POST exists 给孤儿 blob 续命，仍受配额约束）。见 `hub-H2-review-response.md` / H3 报告附节。

**锁与并发**：上传/完成用每 upload 锁串行；完成在 upload 锁内短暂获取 vault 锁写元数据（顺序固定 upload → vault）；`beginUpload` 先清理过期会话（只取 upload 锁）再取 vault 锁；GC/周期清理取 upload 锁再取 vault 锁，**并在 vault 锁内完成最终文件删除**；GET/HEAD 读最终 blob（stat/readFile）不取锁；不会出现「持有 vault 锁再等 upload 锁」的反向顺序。blob 只在完成 rename 后对 HEAD/GET 可见；写 vault 元数据与状态读取由 vault 锁串行。上传进行中只占 `.part`，不修改最终 blob。

### H3：Head / Commit API（`entries`、`seq`、乐观锁）

设备 Bearer（admin token 不可用；vault 取自 token；跨 vault 隔离；吊销/错 token 401 同前）。`GET /head` 只读（**不改** cursor/lastSeenAt）；`POST /commit` 更新调用设备 `cursor=seq'`、`lastSeenAt=now`。

- **`GET /bz/v1/head?since=<n>&limit=<1..500>`**（`since` 缺省/0，`limit` 缺省 500）。`since=0` → 全部**当前 head** entries（含 tombstone）；`since>0` → `rev > since` 的增量；按 `rev` 升序、同 rev 按 key 稳定排序。响应 `{ok:true, seq, entries:[{key,rev,v,deleted,blobId|null,ctSize,metaC}], hasMore, nextSince, tombstoneFloor}`。`entries` 是 head 当前条目（不是历史）；`_vaultmeta` 也在 entries 里（客户端必须解它校验 VK，但不把它当文件）。`since`/`limit` 必须**各只出现一次**且为合法整数；重复参数（`?since=1&since=0`、`?limit=1&limit=1`）明确 `400 bad-request`，不静默取首个。
  - **分页不切开一个 commit 的 rev 组**：一个 commit 的所有 op 共享 `rev = seq'`；若页尾与下一条同 rev，会补全该 rev 组（所以 `limit` 是软下界；一次 commit 10000 ops 时单页可超过 limit，最多 10000 条）。这样 `since=nextSince` 不会漏同 rev 的后续条目，也不会重复；`nextSince` = 本页最后一条的 `rev`（空页 = 请求的 since）。`hasMore=false` 后客户端用响应 `seq` 作游标。`tombstoneFloor` 返回 vault 当前值（H3 恒 0；tombstone GC 未做）。
  - `since`/`limit` 必须是非负安全整数（`limit` 1..500）；非法 → `400 bad-request`。`since` 大于当前 seq → `entries:[]`、`hasMore:false`、`nextSince:since`。`entries` 不含 `updatedAt`、明文路径/内容、token/meta 明文；`blobId` tombstone 为 `null`、`ctSize:0`。
- **`POST /bz/v1/commit`**，body JSON `{commitId, ops:[...]}`，**该路由的 body 上限默认 8 MiB**（`HubServerOptions.maxCommitBodyBytes`；须为安全整数且 ≥1，否则 `startHubServer` 直接抛 `bad-max-commit-body-bytes`，NaN/Infinity/0/负数/小数不能绕过；其他 JSON 路由仍 256 KiB）；`ops.length ≤ 10000`（超 `400 too-many-ops`）；body 超 8MiB → `413 too-large`。`commitId`：16..128 个 `[A-Za-z0-9_-]`，拒绝保留键名（`400 bad-request`）。`ops` 元素形状（未知字段忽略）：
  - put：`{op:'put',key,expectRev,v,blobId,ctSize,metaC}`
  - del：`{op:'del',key,expectRev,v,metaC}`（不要求/不读取 `blobId`/`ctSize`）
  - `key`：`_vaultmeta` 或 22 个 base64url 字符（H0 伪名）；`expectRev`/`v` 非负安全整数；**`v === expectRev + 1`**（否则 400）；put 的 `blobId` 合法 43 字符 base64url；`ctSize` 非负安全整数；`metaC` 必须规范 base64url、解码 ≥30B、以 `M1` 开头（服务端只验容器格式不验密钥内容）、长度 ≤16 KiB（超 `413 too-large`，格式坏 `400 bad-request`）。
  - 同一 commit 内 key 重复 → `400 conflict-key`；put 的 blob 必须已由 H2 完整上传（否则 `400 blob-missing`）且文件大小 === `ctSize`（否则 `400 blob-mismatch`）；`op:'del'` 指向不存在 key → `400 unknown-key`（已有 tombstone 视为 stale）。
- **`_vaultmeta` 规则（H3）**：只允许在 `vault.seq===0`（还没有任何 commit）的首条非空 commit 里以 `op:'put', expectRev:0, v:1` 创建；**首条非空 commit 必须包含它**（否则 400）；**首条之后**，`_vaultmeta` 的 update/delete（expectRev>0 或 del）一律 400（H3 v1 不做库名变更，也不能删）；但对已存在的 `_vaultmeta` 再来一条 `put expectRev:0 v:1` 的创建尝试（并发 bootstrap 的后到者）按普通乐观锁归为 **`409 stale` + conflicts**，整批不应用，**不是 bad-request**（若已有 commit 却缺失 `_vaultmeta` 的旧/异常状态仍 400）；`_vaultmeta` 还必须 `rev=1, v=1`（启动校验）。空 `ops:[]` 不受此限（no-op）。H3 的 `bootstrapVaultMeta` 会先建它，并在收到 stale 后重读 state 完整校验、幂等返回 `created:false`。
  - **乐观锁/整批预检**：每条 put `expectRev===0` 要求当前 key 不存在；`expectRev>0` 要求当前存在且 `entry.rev===expectRev`（**put 可以覆盖 tombstone**：expectRev = tombstone.rev 时恢复；`expectRev>0` 但当前不存在 → stale 且 conflicts 为空）；del 要求当前存在且未 tombstone、rev 匹配且 `expectRev>0`（expectRev=0 → 400；当前 tombstone/rev 不符 → stale）。任何一条不符 → **`409 stale`，顶层 `conflicts:[{key,rev,v,deleted,blobId,ctSize,metaC}]`（当前 head 条目；缺失当前项不会出现在 conflicts）**；整批不应用（seq/head/refs/幂等表都不变），**不记录 commitId**（修正后的 ops 可复用同一 id）。
- **幂等**：`commitId` 已成功处理 → ops 规范哈希相同则 `200 {ok:true,seq:<首次>,applied:<首次>}`，不再应用/不涨 seq；ops 不同 → `409 commit-replay-mismatch`。**查找顺序**：commitId/ops 结构校验与规范哈希后、**任何状态相关校验（`_vaultmeta`/首条/重复 key/stale/blob 等）之前**先 prune 并查幂等表；因此**首条创建 `_vaultmeta` 的 commit 成功后原样重发同 id/同 ops 仍是 200 首次结果**（重启后同样），同 id 换合法不同 ops 是 409 replay-mismatch（而不是首条规则 400）；仅新 commitId 进入全量状态校验。幂等表（`commitId→{seq,applied,opsHash,at}`）与 entries/seq/refs **同一次原子写**；保留 **24h**、最多 **10000** 条（**先为本次新记录预留 1 个槽再追加**，实际峰值恒 ≤10000；超出按 `at` 最早淘汰）。同一 commitId 并发：vault 锁串行，只有一个应用，其余拿首次结果/mismatch。跨重启幂等表仍在。
  - **原子应用**：全部预检通过后 `seq' = seq+1`；所有 op 的 entry `rev=seq'`、`v=op.v`；put → `deleted:false,blobId,ctSize`；del → `{deleted:true,blobId:null,ctSize:0}`；写 `entries`、`blobRefs`（重建 `head:<key>`，保留非 head refs）、`commits`、设备 `cursor=seq'`/`lastSeenAt=now`，与 `vault.json` 一次原子写成功后才响应 `200 {ok:true,seq,applied:<ops.length>}`。**不删旧 blob 文件**（H7 历史/H2 GC 宽限）；`status.bytes` 仍统计全部已完成 blob（删除条目/删除 blob 都不自动释放配额；commit 新增引用不新增字节，只防御性检查 `used<=quota`，超则 413 `quota-exceeded`，删除不因超配额被拒）。`tombstoneFloor` 不变（0）。
  - **空 ops**：`200 {ok:true,seq:<当前>,applied:0}`；seq/head/refs/cursor 不变（幂等表记录 no-op 结果）；同一 commitId 之后换 ops → commit-replay-mismatch。设备端 transport 在 0 op 时**不发送** `/commit` 请求（正常路径由引擎不 commit 0 op）。
  - **写入顺序/锁**：commit 在 vault 锁内做全部校验+草稿修改，`mutateVault` 仅在有变化时原子写并由 `assertVaultRecord` 校验；失败不写盘/不改内存。与 H2 GC/上传/清理锁顺序见上（commit 只取 vault 锁）。

### H4：设备游标、只读确认与多设备并发/离线

- **`POST /bz/v1/cursor`**（device Bearer）：body 仅允许 `{seq}`，`seq` 必须是非负安全整数且 `seq <= vault.seq`；否则 `400 bad-request`（未知字段/类型/越界都拒）。成功 `200 {ok:true,cursor}`；vault 锁内 `cursor = max(current, seq)`，更新 `lastSeenAt=now`，与 `vault.json` 原子写。**不增加 seq，不改 entries/commits/refs/head**；并发 POST/commit 串行，cursor 只增不减；`GET /head` 仍只读（不更新 cursor）；`GET /admin/.../status` 的 `devices[].cursor` 可观察。重启后 cursor 保留；坏 token/吊销/跨 vault 与既有鉴权一致。
- **设备端 `PeerTransport.confirmCursor?(seq)`（可选）**：`runPeerSync` 在成功、`report.conflicts===0`、基线/state 已保存后 best-effort 调用，参数为本轮观察到的 `remote.rev`；失败只记日志、不影响本轮成功、不回滚基线、不自动循环重试（下一轮成功再审）。`HubPeerTransport.confirmCursor` 只在 `seq > lastConfirmedSeq` 时 POST `/cursor`；`commit` 成功时由服务端更新 cursor 并把 `lastConfirmedSeq` 记为响应 seq，随后 `confirmCursor(旧 observedSeq)` 本地短路不发请求。只读 0-op 同步因此会让 server device cursor 追平；有 ops 的 commit 已由 server 设 cursor；冲突/409/401/网络/delete-guard 不确认。`lastConfirmedSeq` 仅内存（H6 才接持久 cursor）；state 仍每次全量 head（不用 since=cursor），不要求本地 cursor 持久化。
- **删除保护的 Hub 适配**：`SyncEngine.confirmDeletionBatch(id, hubTransport?)` 与 `keepDeletionBatch(id, hubTransport?)` 增加可选 transport 参数（hub peer 不在 `settings.peers`）。`confirmDeletionBatch` 用 `hubTransport.state()` 重读远端并校验 protocol/deviceId（失败 fail-safe 保留批次），按既有重算/哈希核对/回收站/台账语义删除获批本地文件；`keepDeletionBatch` 保留本地文件、为仍被远端删除的路径排入 `pendingPush` 并标 `resolved:true`（经 H3 `commitPending` 复活 hub 条目并重置该 peer 基线）；若远端已不再是删除/已是同内容，不强行覆盖，交下一轮正常规划。缺少 transport 或身份不符时 fail-closed 保留批次。
- **并发/离线口径**：A/B/C 三个真实引擎多设备用例覆盖：不同文件并发提交都成功；离线设备保留本地编辑，回归后与 A/C 变更三方合并、拉取他人文件并提交合并结果；双删收敛；同文件不同段落 409 stale→下一轮 clean merge、同一行进冲突、resolve local/remote/merge 收敛（H3 已验）；add-add/delete-modify 不覆盖；删除保护超阈值→`delete-guard` remote batch→confirm/keep 两条路径。**本轮不实现 tombstone 清理/floor>0/强制全量对齐（H7）**，`tombstoneFloor` 仍 0；不做 WS/自动调度/UI（H6）、不做 H5 完整 bz-bill/reader 数据矩阵。

### H5：bz-bill / bz-reader 记录级数据经 Hub 同步

- Hub head 中逻辑 key 为 `d\\0<collection>\\0<recordId>` 的记录（meta 类型 `k:'d'`）经 `HubPeerTransport.putData/getData` 与 `SyncEngine.syncData` 同步，和普通文件同样加密、校验、提交、走 dataDeleted 墓碑；不把记录计入 `Manifest.files`。
- **空设备集合发现（H5 新增）**：设备本地还没有 bz-bill/reader 数据文件时，`syncData` 从 hub head 的 data 记录集合建一个 adapter 规则的空 `DataRecordSet`（账单：`bz-bill:` 的 `rules/categories/accounts/budgets/batches/changes`、`txns/YYYY-MM.jsonl`、`dropped/*.jsonl`；reader：`bz-reader:books`，路径按各自插件配置的 dataRoot/dataDir 解析），拉取记录后由 `adapter.write` 写回本地文件并 rescan，之后继续按记录 diff/合并。未知/非法 collection 不建集，安全跳过。
- **合并/冲突**：复用既有 `mergeRecord`/`mergeReaderBook`/`resolveRecord` 与 `syncData` 语义，不改 record/planner/merge3；同一账单记录不同字段自动合并，同字段冲突进冲突中心，`resolveRecordConflict` 支持按字段 mixed 选择后提交；reader 书条目按记录合并、`notes.highlights`/`excerpts`/`bookmarks` 按 id 并集、`reading` 取较新进度；删除/墓碑与重新添加（撤销）走既有 engine 路径。
- **H5 记录矩阵已测**：空设备发现 bz-bill JSONL / bz-reader 书架并写盘；两设备并发各加不同账单记录（含原有记录全保留）；同一记录不同字段自动合并；同一记录两个字段各自冲突后逐字段 mixed 解决并收敛；删除→重新添加同一 id（撤销）传播回另一设备且不再误判 delete-modify；150 条记录经 `headLimit=25` 分页 head 全量往返；fixed（`bz-bill:rules.jsonl` 等）/`dropped/*.jsonl`/reader 书架在自定义 dataRoot/dataDir 下发现写回，`bz-bill:raw/*`、非法月份、`../`、`bz-reader:other`、`bz-*:unknown` 等未知/非法 collection 安全跳过且 B 的 commit 不会删除 hub 上这些条目；reader 多书并发编辑 + 新书 + 书签/摘录并集 + 较新阅读进度保留。H3 的 record field-conflict/delete-modify/pendingPush 冲突解决测试仍保留。
- **fix(sync)（H5 测试发现）**：远端删除记录被应用后，`rescanCollection` 现在把消失的 id 从本地 `state.data` 移入 `dataDeleted`（此前留下过期哈希）；`mergeAgreement` 把已达成一致的删除同时从对端基线 `data` 中摘掉、并在记录重新出现时清掉基线 `dataDeleted`（此前基线同时留着旧哈希与墓碑，导致撤销重加被误判成 delete-modify 冲突）。

### 错误与状态码

| HTTP | `error.code` | 场景 |
|---|---|---|
| 400 | `bad-request` | JSON 畸形/空/非对象、Content-Type 非 `application/json`、字段缺失/类型或格式非法（含 `vaultId`/`inviteId`/`deviceId`/`platform`、`ttlSec`/`maxUses` 越界）、路径参数非法/编码坏 |
| 401 | `unauthorized` | 缺/错管理员令牌（admin 路由）；缺/错/已轮换掉的设备令牌（`/invites`） |
| 401 | `device-revoked` | 设备 token 对应设备已被吊销（`/invites`） |
| 403 | `invite-invalid` | enroll 的 vault 不存在、invite 不存在/不属于该 vault、或 proof 错（统一口径，避免枚举 oracle；不回显期望值） |
| 403 | `invite-expired` | 邀请 `now >= expiresAt`（同时擦除其 secret） |
| 403 | `invite-used` | 邀请已兑换过（并发同邀请的第 2+ 个也走这里） |
| 404 | `not-found` | 未知路径/路由；未知的合法 vaultId；吊销的 device 不存在；H2 上传会话不存在/过期/不属于当前设备或 blobId（PATCH/HEAD uploads） |
| 404 | `blob-missing` | H2 `GET /bz/v1/blobs/:blobId`（及其 Range）blob 不存在；HEAD blob 只有 404 无 body |
| 405 | `method-not-allowed` | 已知路径用了不支持的方法（无 CORS `OPTIONS` 预检） |
| 409 | `vault-exists` | 管理员建库时 vaultId 已存在 |
| 409 | `device-exists` | enroll 的 deviceId 已存在（**仅在 proof 正确后**才返回；含已吊销设备） |
| 409 | `offset-mismatch` | H2 PATCH 的 `Upload-Offset` 不等于服务端已收 offset；`error.offset` = 当前已收字节（不追加） |
| 409 | `size-mismatch` | H2 POST uploads 的 `size` 与同设备该 blob 的活跃会话声明 size 不同（不新建/不改会话） |
| 400 | `blob-mismatch` | H2 末块 `Upload-Complete:1` 时总长≠声明 size 或 `sha256(bytes) != blobId`（不落正式 blob，会话与 `.part` 已清理）；H3 put 的 `ctSize` 与 blob 实际大小不符 |
| 400 | `blob-missing` | H3 put 引用的 blob 未完整上传（`POST /commit`；GET blob 的 404 也是该 code） |
| 400 | `conflict-key` | H3 commit 内 `key` 重复（整批拒绝） |
| 400 | `unknown-key` | H3 `op:'del'` 指向不存在的 key（整批拒绝；已有 tombstone 为 stale） |
| 400 | `too-many-ops` | H3 commit `ops.length > 10000` |
| 409 | `stale` | H3 commit 任一条 rev 前置条件不符；顶层 `conflicts` 给当前 head 条目；整批不应用、不记录 commitId |
| 409 | `commit-replay-mismatch` | H3 同 commitId 但 ops 不同（规范哈希不符） |
| 413 | `too-large` | 请求体超过上限（默认 256 KiB；H2 PATCH body >1 MiB；H3 commit body >8 MiB；metaC >16 KiB）；读完丢弃后返回，见 L-3 |
| 413 | `quota-exceeded` | H2 POST uploads 时 `used + reserved + size > quotaBytes`（不创建会话/不占盘） |
| 429 | `rate-limited` | 每设备发邀请 5 次/分；enroll 每 IP 10 次/分；H2 上传字节每设备 100 MiB/分。响应带 `Retry-After` 头（秒）与 `error.retryAfterSec` |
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
- `tests/hub-blob.test.ts`：H2 服务端（真实 `127.0.0.1:0` HTTP）：HEAD 404→POST→多块 PATCH→完成→GET 字节一致；1 字节/0 字节/空末块；Range 206/416 与多段/越界；已存在 blob 的 POST exists 且不占空间；offset-mismatch 409 + `error.offset` 不追加；无效头/超 1MiB/超声明 size；hash 或总长不符的 `blob-mismatch` 不落 blob 且清理会话；损坏 `.part` 不转正；并发 PATCH 只一个成功；TTL 空闲 1h / 总 24h（注入时钟）；配额（used+reserved+size，边界）；上传字节限速 429 + `Retry-After` 与窗口重置；GC 宽限、persistent/external refs、活跃上传会话保护；重启后续传/GET/status；损坏/超长会话文件与孤儿 part 启动清理；跨 vault/吊销/错 token。
- `tests/hub-blob-client.test.ts`：H2 设备端封装（真实 server + 真实 fetch 适配，部分假 HTTP 注入断线）：`sealHubBlob` → envelope → `blobId` 与独立 Node `sha256` 对照 → 多块上传 → 下载 `openHubBlob` 明文一致；HEAD 命中跳过上传；服务端已收块后断网 → 重新 POST 从当前 offset 续（不重发已收块）；409 offset-mismatch 按当前 offset 重试；服务端重启后从持久化 offset 续；下载首个响应截断 → 第二请求 `Range: bytes=received-`；blob-missing / 错 VK / 篡改 / 截断 / 错误 token 的明确错误且错误 message 不含凭据/明文；`maxRetries` / `no-progress` / offset 循环有界。
- `tests/hub-h1-review.test.ts`：H1 复核回归（7 条）：M-1 真实 `runCli` 周期 sweep（`ttlSec:1`、无后续 HTTP、直接轮询 `vault.json`，短 interval 注入）；M-2 保留 id 的 register/revoke/enroll 负例、`Object.prototype` 未污染、旧 vault 恶意键 fail-closed；M-3 限速桶 prune/活跃保留/上限；M-4 坏 vault 首启不写 hub.json、修复后重启用 token 可建库；L-1 含空格/控制字符 admin token 被拒。
- `tests/hub-head-commit.test.ts`：H3 服务端（真实 HTTP）：首条 `_vaultmeta` + 文件原子 commit、head/since/rev/seq/cursor、分页不切开同 rev 组且不漏不重、无效/重复 query；stale 整批拒绝 + `conflicts` + 同一 commitId 未被消费、`_vaultmeta` 规则/首条必须创建/已存在 expectRev0 创建为 409 stale、ops 形状/保留键/duplicate/unknown-key/blob-missing/ctSize/metaC 长度与 M1 校验、8MiB commit 上限且 >256KiB 可提交；`commitId` 幂等（含**首条 bootstrap commit 同 id/同 ops 重放、重启后、同 id 异 ops mismatch**）/重启持久/24h 过期；同 key 并发一成一 stale、不同 key 都成功、同 commitId 并发只应用一次；blobRefs 更新、head 引用保护超过 24h、非 head refs 保留、删除前宽限、GC 清理；设备/admin/跨 vault 鉴权与日志脱敏；低项：maxCommitBodyBytes 非法值（NaN/Infinity/-/0/小数）、幂等表 10000→10001 峰值与最旧淘汰。**H4** 另有 `POST /bz/v1/cursor` 专项（单调/幂等/倒退/上界/越界/坏 body/重启/并发/鉴权/跨 vault/不改 head/seq）。
- `tests/hub-h3-sync.test.ts`：H3 引擎接缝 + `HubPeerTransport`（真实 hub + 真实 fetch + MemoryPort 引擎）：A 推 100 文件、空 B 分页拉全量且内容一致、`_vaultmeta` 不进 Manifest、基线与 cursor；新文件推/拉；无变化 0 提交/0 blob 重传；删除 tombstone 传到另一设备且 blob 不立即删；同文件并发 409 stale（提交窗口 barrier）→ B 失败、基线/本地内容不动 → 重试干净合并收敛；401 吊销/网络/错 VK → SyncHttpError 且基线不动；add-add 冲突保本地；record put/get/delete；hub 重启后 seq 持久、无变化不重传、后续推送正常；复核回归：pendingPush 修改变更遇远端冲突不提交（head/seq 不变、远端内容在）、pendingPush 新文件被 agreed 仍提交、未引用 staged 的 file/data put 与 delete 不泄漏、并发 bootstrap barrier（一 created:true 一 stale→created:false，两者 `vaultMeta` getter 正确且后续 state 正常）、getFile 边界。**H4**：只读确认 cursor / 写 commit 自带 cursor / 冲突不确认 / confirm 失败 best-effort 后下一轮补确认；删除保护 Hub confirm（回收站+收敛）与 keep（保留本地+resolved pending→commitPending 复活 hub 条目→A 拉回）；A/B/C 不同文件并发提交、离线 B 合并 A/C 变更、双删收敛、三设备 cursor 追平。
- `tests/hub-gc-race.test.ts`：H2 复核 GC 竞态回归（4 条，mock fs.rm 的确定性 barrier）：GC 正在删最终文件时并发 `beginUpload` 不得返回 exists 却删文件；并发 `setBlobRefs` 要么保护成功且文件在、要么 GC 已删而 ref 添加失败；exists 后 GC 不删（宽限刷新）；rm 失败保留元数据且不计 deleted。
- `tests/hub-protocol.test.ts` / `tests/hub-crypto.test.ts`：H0 契约/深链与密码学原语（H0 独立 review 后 49 条）。

## 8. 限制与未做（H4 明确边界）

- **H3 已做**：head/commit（entries/seq/乐观锁/幂等/原子整批/8MiB/10000 ops）、`_vaultmeta` 首条 commit 引导与 VK 校验、blobRefs 接 head 引用、`HubPeerTransport`（state/putFile/deleteFile/putData/commit/commitPending/download/getFile/getData/lock/unlock/ping/close/bootstrapVaultMeta）、`SyncEngine.syncHubPeer(peer, transport, manual)` 接缝（hub peer 不写 settings.peers）。H3 复核修复后，`runPeerSync` 的共享引擎改动只有两处最小接缝：① **agreed 汇总时排除 `plans` 中 action='conflict' 的本地 tombstone**（避免 delete-modify 被错误写进 `agreed[path]=''` 而删除远端修改）；② **hadPending 分支在 flushPending 后，仅当该 peer 的 pending 非空且全部带 `resolved` 标记时调用可选 `client.commitPending()`**（只让显式冲突解决落地；不改 plans/applyFilePlan/合并/plan/syncData，LAN/Ws 不实现 commitPending 零行为变化）。
- **H3 复核修复（reviewer-1/2）**：`HubPeerTransport.commit` 只提交 payload 明确列出的 files/data/dataDeleted（staged 仅作被列 key 的 blob 来源；未列出 staged 不提交，结束后清空）；冲突解决（`resolveFileConflict`/`resolveRecordConflict`）写入的 pendingPush 条目带可选 `resolved:true`（旧/手动/未标记 pending 仍走 payload 权威规划，混合队列也不调用 commitPending）；`commitPending` 仅提交当轮 staged、复用 buildOps（跳过无变化 put/已删 del、0 op 不发请求），成功清 staged/head 缓存，失败抛 SyncHttpError 且 finally 清 staged/不更新基线；`resolved` 是可选持久字段（state 序列化保留；旧 state 无字段按未 resolved 安全处理）；并发 `bootstrapVaultMeta` 由服务端对已存在 `_vaultmeta` 的 expectRev=0 创建回 409 stale、transport 重读 state 返回 `created:false`，成功创建也立即设置 `vaultMeta` getter；首条 bootstrap commit 的幂等查找移到 `_vaultmeta`/首条状态校验之前（同 id/同 ops 重放 200，异 ops 409 replay-mismatch，重启同样）；幂等表先预留槽再追加（峰值 ≤10000）；head 重复 query 参数 400；`maxCommitBodyBytes` 非法值启动即抛 `bad-max-commit-body-bytes`；EOF 空白修正。详见 `hub-H3-review-response.md`。
- **H4 已做**：`POST /bz/v1/cursor`（device Bearer、`{seq}` 非负安全整数 ≤ vault.seq、越界/多余字段 400、锁内 max(cursor,seq)+lastSeenAt、原子持久化、不 bump seq/不改 head/entries/commits/refs）；`PeerTransport.confirmCursor?` 与 `HubPeerTransport.confirmCursor`（仅只读 0-op 成功且 conflicts=0/state 保存后 best-effort；`lastConfirmedSeq` 仅内存、commit 后短路）；`confirmDeletionBatch(id, hubTransport?)` / `keepDeletionBatch(id, hubTransport?)` Hub 适配（缺 transport/身份错 fail-closed；keep 用 `resolved:true` 经 commitPending 复活并重置 peer 基线；远端已恢复/同内容不覆盖）；A/B/C 并发/离线/双删/删除保护/cursor 测试。新增 `main.js` 字节 2,036,707（含 H4 接缝）；hub dist 约 101.4KB。
- **仍然没有**：无单独 `/changes` 路由（用 `/head?since=`）；历史版本/恢复（H7）、**tombstone 清理/180 天/`tombstoneFloor>0`/陈旧游标强制全量对齐留 H7**、WebSocket 通知/设置 UI/真机接线（H6）、Docker/TLS 部署（H7）。`tombstoneFloor` 恒 0；head 条目只保留当前态（无 history）；`_vaultmeta` 只允许首条 commit 创建、之后不可更新/删除（v1 不做库名变更）；空 commit（0 op）被服务端接受为 no-op，但设备端 transport 不发送。
- **H3 transport/engine 边界**：`HubPeerTransport` 不依赖 Obsidian；HTTP 必须注入（`fetchImpl` 或 `HubBlobHttpFn`；H6 接 `requestUrl`）；`state()` 每次拉全量 head（可 `since` 分页，但不做本地增量缓存；正确性优先）；分页间若 `seq` 变化会从 0 重试最多 3 次；`commit` **只提交引擎 payload 明确列出的 files/data/dataDeleted**（staged 仅作被列 key 的 blob 来源；未列出的 staged 不进入 ops，成功/失败/0 op 后都清空本轮 staged），每次随机新 `commitId`，**不自动重试/不自动重放**（stale 由引擎下一轮重新规划；服务端幂等重放契约已测）；`commitPending` 是可选 PeerTransport 方法，仅 Hub 实现、仅由 runPeerSync 在 hadPending 且全部 pending 都是 resolved 时调用（见上）；普通本地改动不走 pendingPush，仍正常经 plan→agreed→commit 提交，不受 resolved 限制；`bootstrapVaultMeta` 并发时 loser 收到 409 stale 后重读 state 完整校验并返回 `created:false`，创建成功/幂等成功都立即设置 `vaultMeta` getter；`getData`/record 提交是 transport 级验证（完整引擎 record 适配 H5）；`hub peer` 不进 `settings.peers`，`syncAll` 不自动含 hub（H6 驱）；`state()` 空 head 返回空 Manifest（seq0；首条非空 commit 必须建 vaultmeta，transport 的 `bootstrapVaultMeta` 负责）；非空 head 缺 `_vaultmeta` → `vaultmeta-missing`；错 VK → `decrypt-failed`；add-add 等冲突仍是现有引擎本地冲突中心语义（不覆盖本地）；`main.js` 因 SyncEngine 的 syncHubPeer 与两处最小 engine 修正增加（见 H3 报告），但无 hub transport/server 代码。
- **H2 复核 GC 修复**：见上文 GC/锁段落与 `hub-H2-review-response.md`；`beginUpload` exists 会刷新宽限（孤儿 blob 可被 exists 续命，配额仍限）；`setBlobRefs` 对不存在 blob 抛 `blob-missing`；GC 持 vault 锁 rm，失败保留元数据；当前无 H7 历史引用（只有 head refs）。
- 不提供管理员 status 之外的运维接口（备份导出、配额调整、设备列表别名、Web 管理台）与 Docker/镜像/反代示例脚本；部署方式见 §1/§2 的文字（H7）。
- 不做 TLS、不自动续期证书、不做 CORS/浏览器管理台；不做多租户/账号/OAuth；不做 VK 轮换、云端历史恢复、跨设备冲突（沿用设计 v1 限制）。
- 日志默认写 stdout（结构化单行）；没有日志文件轮转；`BZ_HUB_TRUST_PROXY=1`（env，不是 CLI flag）只影响 remote 的第一跳取值与 enroll 限速 bucket，**不用于鉴权**（启用前提见 §4 的 L-2 警示）。
- 邀请/设备记录不做按时间的历史清理（已用/过期邀请记录保留用于返回 `invite-used`/`invite-expired`；只是 secret 字段会被删除）。长时间运行的数据目录体积主要随邀请/设备记录增长，v1 接受。
- 没有错误上报/指标端点；`429` 的限速状态在进程内存中，重启后清零；桶数有上限（invite/enroll 默认 10000，按窗口最早淘汰；上传字节桶随 sweep prune 但未设上限，H2 报告记录）。
- 超限请求体会被读完丢弃后 `413`（见 L-3）；反向代理应设 body 上限/超时，生产环境不要直连 Node 端口。
- **H2 具体限制**：上传会话属于创建它的设备（同 vault 其他设备不可见/不能续传）；同一 blob 可被多个设备各自上传（完成幂等，但配额按各会话声明 size 预留直到释放）；`Range` 只有单段；`GET` 把最终 blob 读入内存后切片（≤64 MiB），不流式；HEAD/GET 只信最终文件存在/大小，不做服务端 hash 复核（hash 由设备端下载时校验）；最终文件损坏/截断不会被 HEAD 判为不存在；重启恢复发现无元数据的最终文件会补元数据并把宽限期从重启时刻重新起算；上传字节桶 pruned 但未设上限；blob 路由不更新设备 `lastSeenAt`（只有 H1 的建库/注册/邀请/入网等流程更新）；H2 没有管理员 blob 管理/GC 触发 HTTP 接口，只有进程内 `sweepStorage()`/timer；未做真实 CLI 子进程 blob 冒烟（由真实 HTTP 集成测试 + H1 CLI smoke 覆盖；H2 报告如实注明）。
