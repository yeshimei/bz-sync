/**
 * 桌面端同步服务：Node 内置 http，不引第三方依赖。
 *
 * 一个入口 POST /api，请求体是 JSON（可选 AES-GCM 信封）；鉴权只认
 * 「密钥指纹」——头里带 token 的哈希前缀，服务器按指纹找到设备再解密。
 * 这样局域网抓包看不到明文令牌，也看不到路径与内容。
 */
import { utf8Decode, utf8Encode } from '../core/bytes'
import { keyFromToken, openValue, sealValue } from '../core/crypto'
import { sha256 } from '../core/hash'
import type {
  ApiRequest,
  ErrorResponse,
  HelloResponse,
  PairLanCompleteReply,
  PairLanCompleteResponse,
  PairResponse,
} from '../core/protocol'
import { handleApiRequest, sweepApiState, type ApiContext, type ApiDeps, type PendingUpload } from './api'
import { beginPair, finishPair } from './pair-server'
import { tlsReadiness, type TlsConfig } from '../core/transport-security'
import { LanPairingStore } from './lan-pairing'
import { PairRateLimiter } from './pair-rate-limit'
import { PairSessionStore } from './pair-session'
import { ReplayCache } from './replay-cache'
import { listenWithFallback } from './listen'

/** 只声明用到的 Node http 形状；运行时由桌面端 require('http') 注入 */
interface HttpRequestLike {
  method?: string
  headers: Record<string, string | string[] | undefined>
  socket?: { remoteAddress?: string }
  on(event: 'data', cb: (chunk: Uint8Array) => void): void
  on(event: 'end', cb: () => void): void
  on(event: 'error', cb: (error: Error) => void): void
  destroy(): void
}

interface HttpResponseLike {
  writeHead(status: number, headers: Record<string, string>): void
  end(text?: string): void
}

interface HttpServerLike {
  listen(port: number, host: string, cb: () => void): void
  once(event: 'error', cb: (error: { code?: string }) => void): void
  removeListener(event: 'error', cb: (error: { code?: string }) => void): void
  address(): { port: number } | string | null
  close(cb?: () => void): void
}

interface HttpModuleLike {
  createServer(handler: (req: HttpRequestLike, res: HttpResponseLike) => void): HttpServerLike
}

interface HttpsModuleLike {
  createServer(
    options: { cert: string; key: string; passphrase?: string },
    handler: (req: HttpRequestLike, res: HttpResponseLike) => void,
  ): HttpServerLike
}

export interface ServerDeps extends ApiDeps {
  http: unknown
  /** 可选 Node https 模块（审计项 7）：配齐证书/私钥时用 wss/https 起服务。 */
  httpsModule?: unknown
  /** 可选 TLS 证书与私钥；配齐才启用 https，缺一侧回落明文 http。 */
  tls?: TlsConfig
  /** HTTP / WS 共用同一份配对会话、限速和重放缓存 */
  pairSessions?: PairSessionStore
  pairRateLimit?: PairRateLimiter
  replayCache?: ReplayCache
  /** S7 发现一键配对状态机；不传则本 server 自建一个（仅测试/独立使用） */
  lanPairing?: LanPairingStore
  /** TLS 已配齐但运行环境缺 https 模块、回落明文 http 时上报原因（可选，向后兼容）。 */
  onTlsFallback?: (reason: 'missing-tls-module') => void
}

export interface SyncServer {
  port: number
  /** 底层 http.Server，给 WebSocket 升级复用同一端口 */
  raw: unknown
  close(): void
  /** 回落明文 http 的原因；正常启用 TLS 或未配置 TLS 时缺省。 */
  tlsFallbackReason?: 'missing-tls-module'
}

const MAX_BODY = 12 * 1024 * 1024

export function readBody(req: HttpRequestLike): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let size = 0
    let oversized = false
    req.on('data', (chunk: Uint8Array) => {
      // 已超限：清空残留缓冲并忽略后续 data chunk，避免 destroy 前继续 push 放大内存。
      if (oversized) return
      size += chunk.length
      if (size > MAX_BODY) {
        oversized = true
        chunks.length = 0
        reject(new Error('body-too-large'))
        req.destroy()
        return
      }
      chunks.push(new Uint8Array(chunk))
    })
    req.on('end', () => {
      if (oversized) return
      const all = new Uint8Array(size)
      let off = 0
      for (const c of chunks) {
        all.set(c, off)
        off += c.length
      }
      resolve(utf8Decode(all))
    })
    req.on('error', reject)
  })
}

function send(res: HttpResponseLike, status: number, text: string): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    // 手机端 WebView 里的 fetch 需要 CORS 才能读响应（局域网探测 hello 的快速通道）；
    // 鉴权请求头不在 allow-headers 里，浏览器跨源带不上鉴权头，拿不到任何同步数据。
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  })
  res.end(text)
}

export function startSyncServer(deps: ServerDeps, port: number): Promise<SyncServer> {
  const httpModule = deps.http as HttpModuleLike
  if (!httpModule || typeof httpModule.createServer !== 'function') {
    return Promise.reject(new Error('node-http-unavailable'))
  }
  const tls = tlsReadiness(deps.tls)
  const httpsModule: HttpsModuleLike | undefined =
    deps.httpsModule && typeof (deps.httpsModule as HttpsModuleLike).createServer === 'function'
      ? (deps.httpsModule as HttpsModuleLike)
      : undefined
  const useTls = tls.ready && httpsModule !== undefined
  // TLS 已配齐但环境缺 https 模块 → 回落明文 http；上报原因供主流程记强告警（可选回调，旧调用不受影响）。
  const tlsFallbackReason: SyncServer['tlsFallbackReason'] =
    tls.ready && httpsModule === undefined ? 'missing-tls-module' : undefined
  if (tlsFallbackReason) deps.onTlsFallback?.('missing-tls-module')
  const pending = new Map<string, PendingUpload>()
  const locks = new Map<string, number>()
  const pairSessions = deps.pairSessions ?? new PairSessionStore()
  const pairRateLimit = deps.pairRateLimit ?? new PairRateLimiter()
  // status/cancel 轻量限速（正常请求端 0.8s 轮询约 75/min，留足余量但仍封顶）
  const lanPollRateLimit = new PairRateLimiter(600, 60_000)
  const replayCache = deps.replayCache ?? new ReplayCache()
  const lanPairing = deps.lanPairing ?? new LanPairingStore({
    ownerDeviceId: deps.deviceId,
    hasPeer: (deviceId) => deps.hasPeer?.(deviceId) ?? false,
  })
  const remoteOf = (req: HttpRequestLike): string => req.socket?.remoteAddress ?? 'unknown'
  const checkReplay = (
    peerId: string,
    nonce: string,
    timestamp: number,
  ): boolean =>
    deps.checkReplay
      ? deps.checkReplay(peerId, nonce, timestamp)
      : replayCache.accept(peerId, nonce, timestamp)

  const handler = (req: HttpRequestLike, res: HttpResponseLike): void => {
    void (async () => {
      try {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': '600',
          })
          res.end()
          return
        }
        if (req.method !== 'POST') {
          send(res, 405, JSON.stringify({ ok: false, error: 'method-not-allowed' }))
          return
        }
        const text = await readBody(req)
        let parsed: ApiRequest
        try {
          parsed = JSON.parse(text) as ApiRequest
        } catch {
          send(res, 400, JSON.stringify({ ok: false, error: 'bad-json' }))
          return
        }

        if (parsed.op === 'hello') {
          const hello: HelloResponse = {
            ok: true,
            protocol: 1,
            deviceId: deps.deviceId,
            deviceName: deps.deviceName(),
            platform: deps.platform,
            hasServer: true,
          }
          send(res, 200, JSON.stringify(hello))
          return
        }

        if (parsed.op === 'pair-hello') {
          const remote = remoteOf(req)
          if (!pairRateLimit.begin(remote)) {
            send(res, 429, JSON.stringify({ ok: false, error: 'too-many-attempts' }))
            return
          }
          const hello = await beginPair(deps, pairSessions)
          if (!hello.ok) {
            send(res, 403, JSON.stringify({ ok: false, error: hello.error }))
            return
          }
          // 旧 pair-hello 成功回退本次 begin 预占，不占长期预算也不抹掉既有 pair 失败计数；并发预占仍在 begin 生效
          pairRateLimit.rollback(remote)
          send(res, 200, JSON.stringify(hello.value))
          return
        }

        if (parsed.op === 'pair') {
          const remote = remoteOf(req)
          if (!pairRateLimit.begin(remote)) {
            send(res, 429, JSON.stringify({ ok: false, error: 'too-many-attempts' }))
            return
          }
          const paired = await finishPair(deps, pairSessions, parsed)
          if (!paired.ok) {
            send(res, 403, JSON.stringify({ ok: false, error: paired.error }))
            return
          }
          pairRateLimit.success(remote)
          send(res, 200, await sealValue(paired.payload, paired.key))
          return
        }

        // S7 发现一键配对（新 op/路由；不改变旧 pair-hello/pair、二维码/手输行为）
        if (
          parsed.op === 'pair-lan-request' ||
          parsed.op === 'pair-lan-status' ||
          parsed.op === 'pair-lan-cancel' ||
          parsed.op === 'pair-lan-complete'
        ) {
          if (!('protocol' in parsed) || parsed.protocol !== 1) {
            send(res, 400, JSON.stringify({ ok: false, error: 'pair-protocol-mismatch' }))
            return
          }
        }

        if (parsed.op === 'pair-lan-request') {
          const remote = remoteOf(req)
          if (!pairRateLimit.begin(remote)) {
            send(res, 429, JSON.stringify({ ok: false, error: 'too-many-attempts' }))
            return
          }
          // H2：请求体即使带了 code 也不读取/不使用；目标本机生成确认码，响应不含码
          const created = await lanPairing.request({
            requestId: typeof parsed.requestId === 'string' ? parsed.requestId : '',
            deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : '',
            deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : '',
            platform: parsed.platform,
            publicKey: typeof parsed.publicKey === 'string' ? parsed.publicKey : '',
          })
          if (!created.ok) {
            send(res, 403, JSON.stringify({ ok: false, error: created.error }))
            return
          }
          send(res, 200, JSON.stringify(created))
          return
        }

        if (parsed.op === 'pair-lan-status') {
          const remote = remoteOf(req)
          if (!lanPollRateLimit.begin(remote)) {
            send(res, 429, JSON.stringify({ ok: false, error: 'too-many-attempts' }))
            return
          }
          const status = lanPairing.status(typeof parsed.requestId === 'string' ? parsed.requestId : '')
          if (!status.ok) {
            send(res, 403, JSON.stringify({ ok: false, error: status.error ?? 'pair-request-missing' }))
            return
          }
          send(res, 200, JSON.stringify(status))
          return
        }

        if (parsed.op === 'pair-lan-cancel') {
          const remote = remoteOf(req)
          if (!lanPollRateLimit.begin(remote)) {
            send(res, 429, JSON.stringify({ ok: false, error: 'too-many-attempts' }))
            return
          }
          // R4：HTTP cancel 与 store 结果一致；completing 返回 403 busy，missing/expired 返回对应错误，已取消/成功幂等 ok
          const cancelled = lanPairing.cancel(typeof parsed.requestId === 'string' ? parsed.requestId : '')
          if (!cancelled.ok) {
            send(res, 403, JSON.stringify({ ok: false, error: cancelled.error }))
            return
          }
          send(res, 200, JSON.stringify({ ok: true }))
          return
        }

        if (parsed.op === 'pair-lan-complete') {
          const remote = remoteOf(req)
          if (!pairRateLimit.begin(remote)) {
            send(res, 429, JSON.stringify({ ok: false, error: 'too-many-attempts' }))
            return
          }
          const completed = await lanPairing.complete(
            typeof parsed.requestId === 'string' ? parsed.requestId : '',
            typeof parsed.proof === 'string' ? parsed.proof : '',
          )
          if (!completed.ok) {
            const failure: ErrorResponse = { ok: false, error: completed.error }
            send(res, 403, JSON.stringify(failure))
            return
          }
          try {
            const paired = await deps.pair(completed.info)
            const payload: PairResponse = {
              ok: true,
              token: paired.token,
              peerId: paired.peerId,
              deviceId: deps.deviceId,
              deviceName: deps.deviceName(),
              platform: deps.platform,
            }
            // R1：明文包装 serverProof（authKey 绑定，不含码/authKey）+ ECDH sessionKey 封装的 PairResponse
            const sealed = await sealValue(payload, completed.sessionKey)
            const success: PairLanCompleteResponse = { ok: true, serverProof: completed.serverProof, sealed }
            const reply: PairLanCompleteReply = success
            // 成功只清空当前 IP 的失败/尝试计数；请求创建预算在 pair-lan-request 中另行保留
            pairRateLimit.success(remote)
            send(res, 200, JSON.stringify(reply))
          } catch (error) {
            const message = error instanceof Error ? error.message : 'pair-failed'
            const failure: ErrorResponse = { ok: false, error: message }
            send(res, 403, JSON.stringify(failure))
          }
          return
        }

        const keyHeader = String(req.headers['x-bz-key'] || '')
        const peer = deps.findPeerByKey(keyHeader, deps.encryption)
        if (!peer) {
          // 按相反的加密模式再匹配一次：命中只说明两端「加密传输」开关不一致，不进入业务、不回显 token
          const mismatched = keyHeader !== '' && Boolean(deps.findPeerByKey(keyHeader, !deps.encryption))
          send(res, 401, JSON.stringify({ ok: false, error: mismatched ? 'encryption-mismatch' : 'unauthorized' }))
          return
        }
        const key = deps.encryption ? keyFromToken(peer.token) : null
        const nonce = String(req.headers['x-bz-nonce'] || '')
        const timestamp = Number(req.headers['x-bz-timestamp'] || 0)
        if (!checkReplay(peer.id, nonce, timestamp)) {
          send(res, 409, JSON.stringify({ ok: false, error: 'replay' }))
          return
        }
        let body: ApiRequest
        try {
          body = await openValue<ApiRequest>(text, key)
        } catch {
          send(res, 401, JSON.stringify({ ok: false, error: 'bad-envelope' }))
          return
        }

        const ctx: ApiContext = { peerId: peer.id, pending, locks }
        const reply = await handleApiRequest(deps, ctx, body)
        send(res, 200, await sealValue(reply, key))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        deps.log?.(`server error: ${message}`)
        try {
          send(res, 500, JSON.stringify({ ok: false, error: message }))
        } catch {
          /* 响应已发出 */
        }
      }
    })()
  }

  const server = useTls
    ? httpsModule!.createServer(
        { cert: deps.tls!.cert!, key: deps.tls!.key!, ...(deps.tls!.passphrase ? { passphrase: deps.tls!.passphrase } : {}) },
        handler,
      )
    : httpModule.createServer(handler)

  return listenWithFallback(server, port).then((actual) => {
    // 清理超时未完成的半截上传与过期锁
    const timer = window.setInterval(() => {
      sweepApiState(pending, locks, Date.now())
      pairSessions.prune()
      pairRateLimit.prune()
      lanPollRateLimit.prune()
      replayCache.prune()
    }, 60_000)
    return {
      port: actual,
      raw: server,
      tlsFallbackReason,
      close: () => {
        window.clearInterval(timer)
        try {
          ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
          server.close()
        } catch {
          /* 已关闭 */
        }
      },
    } satisfies SyncServer
  })
}

/** 服务器回包里的密钥指纹：sha256(token) 前 16 hex */
export function keyIdOf(token: string): string {
  return sha256(utf8Encode(token)).slice(0, 16)
}
