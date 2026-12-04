/**
 * 桌面端同步服务：Node 内置 http，不引第三方依赖。
 *
 * 一个入口 POST /api，请求体是 JSON（可选 AES-GCM 信封）；鉴权只认
 * 「密钥指纹」——头里带 token 的哈希前缀，服务器按指纹找到设备再解密。
 * 这样局域网抓包看不到明文令牌，也看不到路径与内容。
 */
import { utf8Decode, utf8Encode } from '../core/bytes'
import { keyFromPairCode, keyFromToken, openValue, sealValue, timingSafeEqual } from '../core/crypto'
import { sha256 } from '../core/hash'
import type { ApiRequest, HelloResponse, PairResponse } from '../core/protocol'
import { handleApiRequest, sweepApiState, type ApiContext, type ApiDeps, type PendingUpload } from './api'

/** 只声明用到的 Node http 形状；运行时由桌面端 require('http') 注入 */
interface HttpRequestLike {
  method?: string
  headers: Record<string, string | string[] | undefined>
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

export interface ServerDeps extends ApiDeps {
  http: unknown
  acquireLock(peerId: string): boolean
  releaseLock(peerId: string): void
}

export interface SyncServer {
  port: number
  /** 底层 http.Server，给 WebSocket 升级复用同一端口 */
  raw: unknown
  close(): void
}

const MAX_BODY = 12 * 1024 * 1024

function readBody(req: HttpRequestLike): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let size = 0
    req.on('data', (chunk: Uint8Array) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body-too-large'))
        req.destroy()
        return
      }
      chunks.push(new Uint8Array(chunk))
    })
    req.on('end', () => {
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
  })
  res.end(text)
}

export function startSyncServer(deps: ServerDeps, port: number): Promise<SyncServer> {
  const httpModule = deps.http as HttpModuleLike
  if (!httpModule || typeof httpModule.createServer !== 'function') {
    return Promise.reject(new Error('node-http-unavailable'))
  }
  const pending = new Map<string, PendingUpload>()
  const locks = new Map<string, number>()

  const server = httpModule.createServer((req: HttpRequestLike, res: HttpResponseLike) => {
    void (async () => {
      try {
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

        if (parsed.op === 'pair') {
          const now = Date.now()
          const current = deps.getPairCode()
          if (!current.code || now > current.expiresAt) {
            send(res, 403, JSON.stringify({ ok: false, error: 'pair-code-expired' }))
            return
          }
          if (!timingSafeEqual(current.code, String(parsed.code || ''))) {
            send(res, 403, JSON.stringify({ ok: false, error: 'pair-code-wrong' }))
            return
          }
          const info = await deps.pair({
            deviceId: String(parsed.deviceId || ''),
            deviceName: String(parsed.deviceName || ''),
            platform: parsed.platform === 'mobile' ? 'mobile' : 'desktop',
          })
          const payload: PairResponse = {
            ok: true,
            token: info.token,
            peerId: info.peerId,
            deviceId: deps.deviceId,
            deviceName: deps.deviceName(),
            platform: deps.platform,
          }
          const key = parsed.enc && deps.encryption ? keyFromPairCode(current.code) : null
          send(res, 200, await sealValue(payload, key))
          return
        }

        const keyHeader = String(req.headers['x-bz-key'] || '')
        const peer = deps.findPeerByKey(keyHeader, deps.encryption)
        if (!peer) {
          send(res, 401, JSON.stringify({ ok: false, error: 'unauthorized' }))
          return
        }
        const key = deps.encryption ? keyFromToken(peer.token) : null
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
  })

  return new Promise<SyncServer>((resolve, reject) => {
    let attempt = 0
    const tryListen = (candidate: number): void => {
      const onError = (error: { code?: string }): void => {
        if (error.code === 'EADDRINUSE' && attempt < 5) {
          attempt += 1
          tryListen(candidate + 1)
          return
        }
        reject(new Error(error.code ? `listen-failed: ${error.code}` : 'listen-failed'))
      }
      server.once('error', onError)
      server.listen(candidate, '0.0.0.0', () => {
        server.removeListener('error', onError)
        const address = server.address()
        const actual = address && typeof address === 'object' ? address.port : candidate
        // 清理超时未完成的半截上传与过期锁
        const timer = window.setInterval(() => {
          sweepApiState(pending, locks, Date.now())
        }, 60_000)
        resolve({
          port: actual,
          raw: server,
          close: () => {
            window.clearInterval(timer)
            try {
              ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
              server.close()
            } catch {
              /* 已关闭 */
            }
          },
        })
      })
    }
    tryListen(port)
  })
}

/** 服务器地址列表（给设置页显示；手机连电脑就填 局域网IP:端口） */
export function lanAddresses(networkInterfaces: () => Record<string, Array<{ family: string; address: string; internal: boolean }> | undefined>): string[] {
  const out: string[] = []
  const nets = networkInterfaces() ?? {}
  for (const entries of Object.values(nets)) {
    for (const net of entries ?? []) {
      if (net.internal) continue
      if (net.family !== 'IPv4' && net.family !== '4') continue
      out.push(net.address)
    }
  }
  return out
}

/** 服务器回包里的密钥指纹：sha256(token) 前 16 hex */
export function keyIdOf(token: string): string {
  return sha256(utf8Encode(token)).slice(0, 16)
}
