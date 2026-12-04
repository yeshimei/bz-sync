/**
 * WebSocket 客户端：手机端主用长连接，桌面端也可用。
 *
 * 和 HTTP 客户端共享 BasePeerClient 的全部方法，只把「一问一答」换成帧。
 * 断线自动重连，重连后未完成的调用会明确失败，不会悄悄挂住。
 */
import { keyFromPairCode, keyFromToken, openValue, sealValue } from '../core/crypto'
import { sha256 } from '../core/hash'
import { utf8Encode } from '../core/bytes'
import { CHUNK_BYTES, type Manifest, type Platform } from '../core/types'
import { encodeWsFrame, parseWsFrame, WS_PATH, type WsFrame } from '../core/ws-protocol'
import {
  BasePeerClient,
  SyncHttpError,
  type BaseClientOptions,
  type CommitPayload,
} from './client'

export interface WsClientOptions extends BaseClientOptions {
  path?: string
  reconnect?: boolean
  onStatus?: (status: 'connecting' | 'open' | 'closed') => void
}

export interface WsPairOptions {
  address: string
  code: string
  deviceId: string
  deviceName: string
  platform: Platform
  encryption: boolean
  path?: string
  timeoutMs?: number
}

function wsEndpoint(address: string, path: string): string {
  let base = address.trim().replace(/\/+$/, '')
  if (/^https:\/\//i.test(base)) base = base.replace(/^https:/i, 'wss:')
  else if (/^http:\/\//i.test(base)) base = base.replace(/^http:/i, 'ws:')
  else if (!/^wss?:\/\//i.test(base)) base = `ws://${base}`
  return `${base}${path.startsWith('/') ? path : `/${path}`}`
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class WsPeerClient extends BasePeerClient<WsClientOptions> {
  private socket: WebSocket | null = null
  private authed = false
  private peerIdValue = ''
  private seq = 0
  private readonly pendingCalls = new Map<string, PendingCall>()
  private connectPromise: Promise<void> | null = null
  private connectResolve: (() => void) | null = null
  private connectReject: ((error: Error) => void) | null = null
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectDelay = 1_000
  private closedByUser = false

  get peerId(): string {
    return this.peerIdValue
  }

  async connect(): Promise<void> {
    if (this.authed && this.socket?.readyState === 1) return
    if (this.connectPromise) return this.connectPromise
    this.closedByUser = false
    this.opts.onStatus?.('connecting')

    this.connectPromise = new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve
      this.connectReject = reject
      this.connectTimer = setTimeout(() => this.failConnect('timeout'), this.opts.timeoutMs ?? 15_000)
      ;(this.connectTimer as unknown as { unref?: () => void }).unref?.()

      let socket: WebSocket
      try {
        socket = new WebSocket(wsEndpoint(this.opts.address, this.opts.path ?? WS_PATH))
      } catch {
        this.failConnect('network')
        return
      }
      this.socket = socket

      socket.onopen = () => {
        const key = this.opts.encryption
          ? sha256(utf8Encode(this.opts.token)).slice(0, 16)
          : this.opts.token
        socket.send(
          encodeWsFrame({
            t: 'auth',
            key,
            enc: this.opts.encryption,
            deviceId: this.opts.deviceId,
          }),
        )
      }

      socket.onmessage = (event: MessageEvent) => {
        this.onFrame(String(event.data))
      }

      socket.onerror = () => {
        this.failConnect('network')
      }

      socket.onclose = () => {
        this.authed = false
        this.peerIdValue = ''
        this.socket = null
        this.opts.onStatus?.('closed')
        this.failConnect('closed')
        if (!this.closedByUser && this.opts.reconnect !== false) this.scheduleReconnect()
      }
    }).finally(() => {
      this.connectPromise = null
    })

    return this.connectPromise
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10_000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect().catch(() => {
        /* onclose 会再次排程 */
      })
    }, delay)
    ;(this.reconnectTimer as unknown as { unref?: () => void }).unref?.()
  }

  private settleConnect(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.connectTimer = null
    const resolve = this.connectResolve
    this.connectResolve = null
    this.connectReject = null
    resolve?.()
  }

  private failConnect(code: string): void {
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.connectTimer = null
    const reject = this.connectReject
    this.connectResolve = null
    this.connectReject = null
    if (reject) reject(new SyncHttpError(code))
    this.rejectAllCalls(code)
  }

  private rejectAllCalls(code: string): void {
    for (const [, call] of this.pendingCalls) {
      clearTimeout(call.timer)
      call.reject(new SyncHttpError(code))
    }
    this.pendingCalls.clear()
  }

  private onFrame(text: string): void {
    const frame = parseWsFrame(text)
    if (!frame) return
    switch (frame.t) {
      case 'ready':
        this.authed = true
        this.peerIdValue = frame.peerId
        this.reconnectDelay = 1_000
        this.opts.onStatus?.('open')
        this.settleConnect()
        return

      case 'res': {
        const call = this.pendingCalls.get(frame.id)
        if (!call) return
        this.pendingCalls.delete(frame.id)
        clearTimeout(call.timer)
        if (!frame.ok) {
          call.reject(new SyncHttpError(frame.error || 'server-error'))
          return
        }
        const key = this.opts.encryption ? keyFromToken(this.opts.token) : null
        void openValue(frame.body, key).then(
          (value) => call.resolve(value),
          () => call.reject(new SyncHttpError('bad-envelope')),
        )
        return
      }

      case 'error':
        if (!this.authed) this.failConnect(frame.code || 'rejected')
        return

      case 'pong':
        return

      default:
        return
    }
  }

  protected async call<T>(payload: Record<string, unknown>): Promise<T> {
    await this.connect()
    const socket = this.socket
    if (!socket || socket.readyState !== 1) throw new SyncHttpError('not-connected')
    const key = this.opts.encryption ? keyFromToken(this.opts.token) : null
    const body = await sealValue(payload, key)
    const id = `w${++this.seq}`
    const timeout = this.opts.timeoutMs ?? 30_000

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id)
        reject(new SyncHttpError('timeout'))
      }, timeout)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      this.pendingCalls.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      try {
        socket.send(encodeWsFrame({ t: 'req', id, body }))
      } catch {
        this.pendingCalls.delete(id)
        clearTimeout(timer)
        reject(new SyncHttpError('network'))
      }
    })
  }

  close(): void {
    this.closedByUser = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.authed = false
    this.rejectAllCalls('closed')
    try {
      this.socket?.close()
    } catch {
      /* 已断开 */
    }
    this.socket = null
  }
}

export interface WsPairResult {
  token: string
  peerId: string
  deviceId: string
  deviceName: string
  platform: Platform
}

/** 经 WebSocket 配对：二维码/六位码只在这一个明文帧里出现，响应用码派生密钥加密。 */
export async function pairWithPeerWs(opts: WsPairOptions): Promise<WsPairResult> {
  const timeout = opts.timeoutMs ?? 15_000
  const url = wsEndpoint(opts.address, opts.path ?? WS_PATH)
  const id = `p${Date.now().toString(36)}`

  return new Promise((resolve, reject) => {
    let settled = false
    let socket: WebSocket | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (error: Error | null, value?: WsPairResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        socket?.close()
      } catch {
        /* 已断开 */
      }
      if (error) reject(error)
      else if (value) resolve(value)
      else reject(new SyncHttpError('pair-rejected'))
    }

    timer = setTimeout(() => finish(new SyncHttpError('timeout')), timeout)
    ;(timer as unknown as { unref?: () => void }).unref?.()

    try {
      socket = new WebSocket(url)
    } catch {
      finish(new SyncHttpError('network'))
      return
    }

    socket.onopen = () => {
      socket?.send(
        encodeWsFrame({
          t: 'pair',
          id,
          code: opts.code,
          deviceId: opts.deviceId,
          deviceName: opts.deviceName,
          platform: opts.platform,
          enc: opts.encryption,
        }),
      )
    }

    socket.onmessage = (event: MessageEvent) => {
      const frame = parseWsFrame(String(event.data))
      if (!frame || frame.t !== 'pair' || frame.id !== id || !('ok' in frame)) return
      if (!frame.ok) {
        finish(new SyncHttpError(frame.error || 'pair-rejected'))
        return
      }
      const key = opts.encryption ? keyFromPairCode(opts.code) : null
      void openValue<{
        ok: boolean
        token: string
        peerId: string
        deviceId: string
        deviceName: string
        platform: Platform
      }>(frame.body, key).then(
        (parsed) => {
          if (!parsed.ok || !parsed.token) {
            finish(new SyncHttpError('pair-rejected'))
            return
          }
          finish(null, {
            token: parsed.token,
            peerId: parsed.peerId,
            deviceId: parsed.deviceId,
            deviceName: parsed.deviceName,
            platform: parsed.platform,
          })
        },
        () => finish(new SyncHttpError('bad-envelope')),
      )
    }

    socket.onerror = () => finish(new SyncHttpError('network'))
    socket.onclose = () => finish(new SyncHttpError('closed'))
  })
}

/** 只探测对面是不是 bz sync，不鉴权、不配对。 */
export async function helloPeerWs(opts: {
  address: string
  path?: string
  timeoutMs?: number
}): Promise<{ deviceId: string; deviceName: string; platform: Platform }> {
  const timeout = opts.timeoutMs ?? 5_000
  const url = wsEndpoint(opts.address, opts.path ?? WS_PATH)
  return new Promise((resolve, reject) => {
    let settled = false
    let socket: WebSocket | null = null
    const finish = (error: Error | null, value?: { deviceId: string; deviceName: string; platform: Platform }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket?.close()
      } catch {
        /* 已断开 */
      }
      if (error) reject(error)
      else if (value) resolve(value)
      else reject(new SyncHttpError('bad-hello'))
    }
    const timer = setTimeout(() => finish(new SyncHttpError('timeout')), timeout)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    try {
      socket = new WebSocket(url)
    } catch {
      finish(new SyncHttpError('network'))
      return
    }
    socket.onopen = () => socket?.send(encodeWsFrame({ t: 'hello' }))
    socket.onmessage = (event: MessageEvent) => {
      const frame = parseWsFrame(String(event.data))
      if (!frame || frame.t !== 'hello' || !('ok' in frame)) return
      finish(null, {
        deviceId: frame.deviceId,
        deviceName: frame.deviceName,
        platform: frame.platform,
      })
    }
    socket.onerror = () => finish(new SyncHttpError('network'))
    socket.onclose = () => finish(new SyncHttpError('closed'))
  })
}

/** 供引擎/设置页统一选择传输；HTTP 仍作为兜底保留。 */
export function makeWsClient(opts: WsClientOptions): WsPeerClient {
  return new WsPeerClient(opts)
}

export type { Manifest, CommitPayload, WsFrame }
