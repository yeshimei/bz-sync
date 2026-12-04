/**
 * 桌面端 WebSocket 长连接服务：挂到已有的 http.Server 上，走 /ws 升级，和 /api 共用端口。
 *
 * 不依赖 ws：社区版只下发 main.js，多一个 ws-server.js 用户在商店装不到。
 * 这里只实现同步需要的子集：RFC6455 握手、文本帧、close/ping/pong、掩码与 16/64 位长度。
 * 手机端不会加载本模块（main.ts 只在桌面端动态 import）。
 */
import { utf8Decode, utf8Encode } from '../core/bytes'
import { keyFromPairCode, keyFromToken, openValue, sealValue, timingSafeEqual } from '../core/crypto'
import type { ApiRequest, PairResponse } from '../core/protocol'
import { encodeWsFrame, parseWsFrame, WS_PATH, WS_PROTOCOL, type WsFrame, type WsPair } from '../core/ws-protocol'
import { handleApiRequest, sweepApiState, type ApiContext, type ApiDeps, type PendingUpload } from './api'

interface UpgradeRequestLike {
  url?: string
  headers: Record<string, string | string[] | undefined>
}

interface UpgradeSocketLike {
  remoteAddress?: string
  on(event: 'data', cb: (chunk: Uint8Array) => void): void
  on(event: 'close', cb: () => void): void
  on(event: 'error', cb: (error: Error) => void): void
  write(data: Uint8Array): boolean
  destroy(): void
}

interface HttpServerLike {
  on(event: 'upgrade', cb: (req: UpgradeRequestLike, socket: UpgradeSocketLike, head: Uint8Array) => void): void
  off?(event: 'upgrade', cb: (req: UpgradeRequestLike, socket: UpgradeSocketLike, head: Uint8Array) => void): void
  address(): { port: number } | string | null
  listen(port: number, host: string, cb: () => void): void
  once(event: 'error', cb: (error: { code?: string }) => void): void
  removeListener(event: 'error', cb: (error: { code?: string }) => void): void
  close(cb?: () => void): void
  closeAllConnections?(): void
}

interface HttpModuleLike {
  createServer(handler: (req: unknown, res: unknown) => void): HttpServerLike
}

export type WsServerDeps = ApiDeps

export interface WsSyncServer {
  port: number
  close(): void
}

const AUTH_TIMEOUT_MS = 10_000
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// ───────────────────────────── SHA-1 / Base64（握手用，纯 JS） ─────────────────────────────

function sha1(message: Uint8Array): Uint8Array {
  const length = message.length
  const bitLength = length * 8
  const total = ((length + 1 + 8 + 63) >> 6) << 6
  const bytes = new Uint8Array(total)
  bytes.set(message)
  bytes[length] = 0x80
  const view = new DataView(bytes.buffer)
  view.setUint32(total - 8, 0)
  view.setUint32(total - 4, bitLength >>> 0)

  let h0 = 0x67452301
  let h1 = 0xefcdab89
  let h2 = 0x98badcfe
  let h3 = 0x10325476
  let h4 = 0xc3d2e1f0
  const w = new Uint32Array(80)

  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 80; i += 1) {
      const value = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!
      w[i] = ((value << 1) | (value >>> 31)) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    for (let i = 0; i < 80; i += 1) {
      let f: number
      let k: number
      if (i < 20) {
        f = (b & c) | (~b & d)
        k = 0x5a827999
      } else if (i < 40) {
        f = b ^ c ^ d
        k = 0x6ed9eba1
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d)
        k = 0x8f1bbcdc
      } else {
        f = b ^ c ^ d
        k = 0xca62c1d6
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]!) >>> 0
      e = d
      d = c
      c = ((b << 30) | (b >>> 2)) >>> 0
      b = a
      a = temp
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
  }

  const out = new Uint8Array(20)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, h0)
  outView.setUint32(4, h1)
  outView.setUint32(8, h2)
  outView.setUint32(12, h3)
  outView.setUint32(16, h4)
  return out
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function acceptKeyOf(clientKey: string): string {
  return base64(sha1(utf8Encode(clientKey + WS_GUID)))
}

// ───────────────────────────── 帧编解码 ─────────────────────────────

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

function encodeFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const length = payload.length
  let headerLength = 2
  if (length > 65535) headerLength += 8
  else if (length > 125) headerLength += 2
  const out = new Uint8Array(headerLength + length)
  out[0] = 0x80 | opcode
  if (length <= 125) {
    out[1] = length
  } else if (length <= 65535) {
    out[1] = 126
    out[2] = (length >> 8) & 0xff
    out[3] = length & 0xff
  } else {
    out[1] = 127
    const high = Math.floor(length / 0x100000000)
    const low = length >>> 0
    out[2] = (high >>> 24) & 0xff
    out[3] = (high >>> 16) & 0xff
    out[4] = (high >>> 8) & 0xff
    out[5] = high & 0xff
    out[6] = (low >>> 24) & 0xff
    out[7] = (low >>> 16) & 0xff
    out[8] = (low >>> 8) & 0xff
    out[9] = low & 0xff
  }
  out.set(payload, headerLength)
  return out
}

interface DecodedFrame {
  fin: boolean
  opcode: number
  payload: Uint8Array
  consumed: number
}

function decodeFrame(buffer: Uint8Array): DecodedFrame | null {
  if (buffer.length < 2) return null
  const first = buffer[0]!
  const second = buffer[1]!
  const fin = (first & 0x80) !== 0
  const opcode = first & 0x0f
  const masked = (second & 0x80) !== 0
  let length = second & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return null
    length = (buffer[2]! << 8) | buffer[3]!
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return null
    const high =
      (buffer[2]! * 0x1000000) + (buffer[3]! << 16) + (buffer[4]! << 8) + buffer[5]!
    const low = (buffer[6]! * 0x1000000) + (buffer[7]! << 16) + (buffer[8]! << 8) + buffer[9]!
    length = high * 0x100000000 + low
    offset = 10
  }
  if (length > MAX_FRAME_BYTES) throw new Error('frame-too-large')
  if (!masked) throw new Error('client-frame-not-masked')
  if (buffer.length < offset + 4 + length) return null
  const mask = buffer.subarray(offset, offset + 4)
  offset += 4
  const payload = new Uint8Array(length)
  for (let i = 0; i < length; i += 1) payload[i] = buffer[offset + i]! ^ mask[i % 4]!
  return { fin, opcode, payload, consumed: offset + length }
}

// ───────────────────────────── 连接 ─────────────────────────────

type MessageHandler = (text: string) => void

class WireSocket {
  readyState = 1
  private raw: UpgradeSocketLike
  private buffer: Uint8Array
  private fragments: Uint8Array[] = []
  private fragmentOpcode = 0
  private messageHandler: MessageHandler | null = null
  private closeHandler: (() => void) | null = null
  private errorHandler: ((error: Error) => void) | null = null

  constructor(raw: UpgradeSocketLike, head: Uint8Array) {
    this.raw = raw
    this.buffer = head.length > 0 ? new Uint8Array(head) : new Uint8Array(0)
    raw.on('data', (chunk) => this.feed(chunk))
    raw.on('close', () => this.finish())
    raw.on('error', (error) => {
      this.errorHandler?.(error)
      this.finish()
    })
  }

  on(event: 'message', cb: MessageHandler): void
  on(event: 'close', cb: () => void): void
  on(event: 'error', cb: (error: Error) => void): void
  on(event: 'message' | 'close' | 'error', cb: MessageHandler | (() => void) | ((error: Error) => void)): void {
    if (event === 'message') this.messageHandler = cb as MessageHandler
    else if (event === 'close') this.closeHandler = cb as () => void
    else this.errorHandler = cb as (error: Error) => void
  }

  send(text: string): void {
    if (this.readyState !== 1) return
    this.raw.write(encodeFrame(0x1, utf8Encode(text)))
  }

  sendPong(payload: Uint8Array): void {
    if (this.readyState !== 1) return
    this.raw.write(encodeFrame(0xa, payload))
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState !== 1) return
    this.readyState = 2
    const reasonBytes = utf8Encode(reason)
    const payload = new Uint8Array(2 + reasonBytes.length)
    payload[0] = (code >> 8) & 0xff
    payload[1] = code & 0xff
    payload.set(reasonBytes, 2)
    try {
      this.raw.write(encodeFrame(0x8, payload))
    } catch {
      /* 已断开 */
    }
    this.raw.destroy()
    this.finish()
  }

  private finish(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.closeHandler?.()
  }

  private feed(chunk: Uint8Array): void {
    if (this.readyState !== 1) return
    this.buffer = concatBytes(this.buffer, chunk)
    while (this.readyState === 1) {
      let frame: DecodedFrame | null
      try {
        frame = decodeFrame(this.buffer)
      } catch {
        this.close(1002, 'protocol-error')
        return
      }
      if (!frame) return
      this.buffer = this.buffer.subarray(frame.consumed)
      if (frame.opcode === 0x1 || frame.opcode === 0x2) {
        if (frame.fin) {
          if (frame.opcode === 0x1) this.messageHandler?.(utf8Decode(frame.payload))
          else this.close(1003, 'binary-unsupported')
        } else {
          this.fragments = [frame.payload]
          this.fragmentOpcode = frame.opcode
        }
      } else if (frame.opcode === 0x0) {
        if (this.fragmentOpcode === 0) {
          this.close(1002, 'unexpected-continuation')
          return
        }
        this.fragments.push(frame.payload)
        const total = this.fragments.reduce((sum, part) => sum + part.length, 0)
        if (total > MAX_FRAME_BYTES) {
          this.close(1009, 'message-too-large')
          return
        }
        if (frame.fin) {
          const merged = new Uint8Array(total)
          let offset = 0
          for (const part of this.fragments) {
            merged.set(part, offset)
            offset += part.length
          }
          const opcode = this.fragmentOpcode
          this.fragments = []
          this.fragmentOpcode = 0
          if (opcode === 0x1) this.messageHandler?.(utf8Decode(merged))
          else this.close(1003, 'binary-unsupported')
        }
      } else if (frame.opcode === 0x8) {
        this.close(1000, '')
      } else if (frame.opcode === 0x9) {
        this.sendPong(frame.payload)
      } else if (frame.opcode === 0xa) {
        /* pong：目前只用于保活，不需要处理 */
      } else {
        this.close(1002, 'unknown-opcode')
      }
    }
  }
}

function headerValue(req: UpgradeRequestLike, name: string): string {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] ?? '' : value ?? ''
}

function writeHandshake(socket: UpgradeSocketLike, clientKey: string): void {
  const response =
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKeyOf(clientKey)}\r\n` +
    '\r\n'
  socket.write(utf8Encode(response))
}

function rejectHandshake(socket: UpgradeSocketLike, status: number, message: string): void {
  const body = utf8Encode(message)
  const response =
    `HTTP/1.1 ${status} ${status === 400 ? 'Bad Request' : 'Upgrade Required'}\r\n` +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${body.length}\r\n` +
    'Connection: close\r\n\r\n'
  try {
    socket.write(utf8Encode(response))
    socket.write(body)
  } catch {
    /* 已断开 */
  }
  socket.destroy()
}

function pathOf(url: string | undefined): string {
  if (!url) return ''
  const cut = url.indexOf('?')
  return cut >= 0 ? url.slice(0, cut) : url
}

// ───────────────────────────── 服务端 ─────────────────────────────

interface ConnState {
  socket: WireSocket
  remote: string
  peer: { id: string; token: string } | null
  authed: boolean
  authTimer: ReturnType<typeof setTimeout> | null
}

export function attachWsServer(deps: WsServerDeps, httpServer: unknown): WsSyncServer {
  const server = httpServer as HttpServerLike
  if (!server || typeof server.on !== 'function') throw new Error('http-server-unavailable')

  const conns = new Set<ConnState>()
  const pendingUploads = new Map<string, PendingUpload>()
  const peerLocks = new Map<string, number>()
  const pairAttempts = new Map<string, { count: number; resetAt: number }>()
  const PAIR_ATTEMPT_LIMIT = 10
  const PAIR_ATTEMPT_WINDOW_MS = 60_000

  const sweep = (): void => {
    sweepApiState(pendingUploads, peerLocks, Date.now())
  }
  const sweepTimer = setInterval(sweep, 60_000)
  ;(sweepTimer as unknown as { unref?: () => void }).unref?.()

  const onFrame = async (conn: ConnState, frame: WsFrame): Promise<void> => {
    switch (frame.t) {
      case 'hello':
        conn.socket.send(
          encodeWsFrame({
            t: 'hello',
            ok: true,
            protocol: WS_PROTOCOL,
            deviceId: deps.deviceId,
            deviceName: deps.deviceName(),
            platform: deps.platform,
            hasServer: true,
          }),
        )
        return

      case 'ping':
        conn.socket.send(encodeWsFrame({ t: 'pong', id: frame.id }))
        return

      case 'pair': {
        const pair = frame as WsPair
        const id = String(pair.id || '').slice(0, 64)
        const now = Date.now()
        const attempt = pairAttempts.get(conn.remote)
        if (attempt && now < attempt.resetAt && attempt.count >= PAIR_ATTEMPT_LIMIT) {
          conn.socket.send(encodeWsFrame({ t: 'pair', id, ok: false, error: 'too-many-attempts' }))
          conn.socket.close(4009, 'too-many-attempts')
          return
        }
        if (attempt && now >= attempt.resetAt) pairAttempts.delete(conn.remote)
        const current = deps.getPairCode()
        if (!id || !current.code || now > current.expiresAt) {
          conn.socket.send(encodeWsFrame({ t: 'pair', id, ok: false, error: 'pair-code-expired' }))
          return
        }
        if (!timingSafeEqual(current.code, String(pair.code || ''))) {
          const record = attempt && now < attempt.resetAt ? attempt : { count: 0, resetAt: now + PAIR_ATTEMPT_WINDOW_MS }
          record.count += 1
          pairAttempts.set(conn.remote, record)
          conn.socket.send(encodeWsFrame({ t: 'pair', id, ok: false, error: 'pair-code-wrong' }))
          return
        }
        pairAttempts.delete(conn.remote)
        const info = await deps.pair({
          deviceId: String(pair.deviceId || '').slice(0, 128),
          deviceName: String(pair.deviceName || '').slice(0, 128),
          platform: pair.platform === 'mobile' ? 'mobile' : 'desktop',
        })
        const payload: PairResponse = {
          ok: true,
          token: info.token,
          peerId: info.peerId,
          deviceId: deps.deviceId,
          deviceName: deps.deviceName(),
          platform: deps.platform,
        }
        const key = pair.enc && deps.encryption ? keyFromPairCode(current.code) : null
        conn.socket.send(encodeWsFrame({ t: 'pair', id, ok: true, body: await sealValue(payload, key) }))
        return
      }

      case 'auth': {
        if (conn.authed) {
          conn.socket.send(encodeWsFrame({ t: 'error', code: 'already-authed' }))
          return
        }
        const peer = deps.findPeerByKey(String(frame.key || ''), deps.encryption)
        if (!peer) {
          conn.socket.send(encodeWsFrame({ t: 'error', code: 'unauthorized' }))
          conn.socket.close(4001, 'unauthorized')
          return
        }
        if (frame.enc !== deps.encryption) {
          conn.socket.send(encodeWsFrame({ t: 'error', code: 'encryption-mismatch' }))
          conn.socket.close(4003, 'encryption-mismatch')
          return
        }
        conn.peer = peer
        conn.authed = true
        if (conn.authTimer) {
          clearTimeout(conn.authTimer)
          conn.authTimer = null
        }
        conn.socket.send(
          encodeWsFrame({
            t: 'ready',
            peerId: peer.id,
            deviceId: deps.deviceId,
            deviceName: deps.deviceName(),
            platform: deps.platform,
          }),
        )
        return
      }

      case 'req': {
        if (!conn.authed || !conn.peer) {
          conn.socket.send(encodeWsFrame({ t: 'res', id: frame.id, ok: false, error: 'unauthorized' }))
          conn.socket.close(4001, 'unauthorized')
          return
        }
        const key = deps.encryption ? keyFromToken(conn.peer.token) : null
        let body: ApiRequest
        try {
          body = await openValue<ApiRequest>(frame.body, key)
        } catch {
          conn.socket.send(encodeWsFrame({ t: 'res', id: frame.id, ok: false, error: 'bad-envelope' }))
          return
        }
        const ctx: ApiContext = { peerId: conn.peer.id, pending: pendingUploads, locks: peerLocks }
        try {
          const payload = await handleApiRequest(deps, ctx, body)
          conn.socket.send(encodeWsFrame({ t: 'res', id: frame.id, ok: true, body: await sealValue(payload, key) }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          deps.log?.(`ws error: ${message}`)
          conn.socket.send(encodeWsFrame({ t: 'res', id: frame.id, ok: false, error: message }))
        }
        return
      }

      default:
        conn.socket.send(encodeWsFrame({ t: 'error', code: 'unknown-frame' }))
    }
  }

  const onUpgrade = (req: UpgradeRequestLike, socket: UpgradeSocketLike, head: Uint8Array): void => {
    if (pathOf(req.url) !== WS_PATH) {
      rejectHandshake(socket, 404, 'not found')
      return
    }
    const clientKey = headerValue(req, 'sec-websocket-key')
    const upgrade = headerValue(req, 'upgrade').toLowerCase()
    if (!clientKey || upgrade !== 'websocket') {
      rejectHandshake(socket, 400, 'bad websocket handshake')
      return
    }
    writeHandshake(socket, clientKey)

    const wire = new WireSocket(socket, head)
    const conn: ConnState = {
      socket: wire,
      remote: socket.remoteAddress ?? 'unknown',
      peer: null,
      authed: false,
      authTimer: null,
    }
    conns.add(conn)
    conn.authTimer = setTimeout(() => {
      if (!conn.authed) wire.close(4008, 'auth-timeout')
    }, AUTH_TIMEOUT_MS)
    ;(conn.authTimer as unknown as { unref?: () => void }).unref?.()

    wire.on('message', (text) => {
      const frame = parseWsFrame(text)
      if (!frame) {
        wire.close(4002, 'bad-frame')
        return
      }
      void onFrame(conn, frame).catch((error: unknown) => {
        deps.log?.(`ws frame failed: ${error instanceof Error ? error.message : String(error)}`)
        wire.send(encodeWsFrame({ t: 'error', code: 'internal' }))
      })
    })

    wire.on('close', () => {
      if (conn.authTimer) clearTimeout(conn.authTimer)
      conn.authTimer = null
      conns.delete(conn)
    })

    wire.on('error', () => {
      /* close 事件会清理 */
    })
  }

  server.on('upgrade', onUpgrade)

  const address = server.address()
  const port = address && typeof address === 'object' ? address.port : 0

  return {
    port,
    close: () => {
      clearInterval(sweepTimer)
      server.off?.('upgrade', onUpgrade)
      for (const conn of conns) conn.socket.close(1001, 'server-close')
      conns.clear()
    },
  }
}

/** 测试/独立运行用：自己建 http.Server 并监听。生产用 attachWsServer。 */
export function startWsServer(deps: WsServerDeps & { http: unknown }, port: number): Promise<WsSyncServer> {
  const httpModule = deps.http as HttpModuleLike
  if (!httpModule || typeof httpModule.createServer !== 'function') {
    return Promise.reject(new Error('node-http-unavailable'))
  }
  const server = httpModule.createServer((_req, res) => {
    const response = res as { writeHead?: (status: number, headers: Record<string, string>) => void; end?: (text?: string) => void }
    response.writeHead?.(426, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' })
    response.end?.('websocket required')
  })
  const wsServer = attachWsServer(deps, server)

  return new Promise<WsSyncServer>((resolve, reject) => {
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
        resolve({
          port: actual,
          close: () => {
            wsServer.close()
            try {
              server.closeAllConnections?.()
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

/** 给设置页显示的 ws 地址。 */
export function wsAddress(host: string, port: number): string {
  const clean = host.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  return `ws://${clean}:${port}${WS_PATH}`
}
