/**
 * WebSocket 客户端：同步时优先走的 WebSocket 传输，桌面端与移动端都可用；每轮同步建立、随轮关闭。
 *
 * 和 HTTP 客户端共享 BasePeerClient 的全部方法，只把「一问一答」换成帧。
 * 不保持常驻连接；单轮内失败由调用方回退 HTTP，下一轮仍先试 WebSocket。
 */
import { keyFromToken, openValue, randomHex, sealValue } from '../core/crypto'
import {
  createPairKeyPair,
  derivePairSecret,
  makePairProof,
  pairAuthKeyForCode,
  pairAuthKeyForSecret,
  pairSessionKey,
  pairTranscript,
} from '../core/pair-crypto'
import { sha256 } from '../core/hash'
import { utf8Decode, utf8Encode } from '../core/bytes'
import { type Manifest, type Platform } from '../core/types'
import { encodeWsFrame, parseWsFrame, WS_PATH, type WsFrame, type WsNotifyKind, type WsPair } from '../core/ws-protocol'
import { InFlightRegistry, ChunkReassembler, decodeChunkHeader, MESSAGE_CHUNK_THRESHOLD, splitMessageBytes } from '../core/ws-framing'
import { LockHeartbeat } from '../core/lock-heartbeat'
import { assertCredentialTransport } from '../core/transport-security'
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
  /** 收到服务端主动推送通知（审计项 1）。 */
  onNotify?: (kind: WsNotifyKind) => void
  /** 保活 ping 周期（ms）；缺省 30s。 */
  pingIntervalMs?: number
  /** 持锁续租心跳周期（ms）；缺省 30s。 */
  heartbeatIntervalMs?: number
  /** 流水线在途请求上限（审计项 2）。 */
  maxInFlight?: number
  /** 二进制分片阈值（UTF-8 字节数）；仅测试/定制覆盖，默认 256 KiB。 */
  chunkThresholdBytes?: number
}

export interface WsPairOptions {
  address: string
  code: string
  /** 二维码里的高熵秘密；有它时不再用六位码 */
  secret?: string
  deviceId: string
  deviceName: string
  platform: Platform
  encryption: boolean
  path?: string
  timeoutMs?: number
  expectedDeviceId?: string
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
  timer: number
  flightId: string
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
  private connectTimer: number | null = null
  private reconnectTimer: number | null = null
  private reconnectDelay = 1_000
  private closedByUser = false
  private keepaliveTimer: number | null = null
  private lockHeartbeat: LockHeartbeat | null = null
  private readonly inFlight: InFlightRegistry
  private readonly reassembler = new ChunkReassembler()
  private readonly chunkThreshold: number
  private chunkSeq = 0
  private subscribed = false

  constructor(opts: WsClientOptions) {
    super(opts)
    this.inFlight = new InFlightRegistry(opts.maxInFlight)
    this.chunkThreshold = opts.chunkThresholdBytes ?? MESSAGE_CHUNK_THRESHOLD
  }

  get peerId(): string {
    return this.peerIdValue
  }

  async connect(): Promise<void> {
    if (this.authed && this.socket?.readyState === 1) return
    if (this.connectPromise) return this.connectPromise
    this.closedByUser = false
    this.opts.onStatus?.('connecting')

    const endpoint = wsEndpoint(this.opts.address, this.opts.path ?? WS_PATH)
    // 审计项 14：明文非回环 WS 携带配对令牌直接阻断；回环/wss 放行
    assertCredentialTransport(endpoint)

    this.connectPromise = new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve
      this.connectReject = reject
      this.connectTimer = window.setTimeout(() => this.failConnect('timeout'), this.opts.timeoutMs ?? 15_000)
      ;(this.connectTimer as unknown as { unref?: () => void }).unref?.()

      let socket: WebSocket
      try {
        socket = new WebSocket(endpoint)
      } catch {
        this.failConnect('network')
        return
      }
      this.socket = socket
      try {
        ;(socket as unknown as { binaryType: string }).binaryType = 'arraybuffer'
      } catch {
        /* 旧宿主不支持设置二进制类型 */
      }

      socket.onopen = () => {
        const key = this.opts.encryption
          ? sha256(utf8Encode(this.opts.token)).slice(0, 16)
          : this.opts.token
        this.sendFrameText(
          encodeWsFrame({
            t: 'auth',
            key,
            enc: this.opts.encryption,
            deviceId: this.opts.deviceId,
          }),
        )
      }

      socket.onmessage = (event: MessageEvent) => {
        this.onMessage(event.data)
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

  /** 鉴权成功后订阅服务端推送并启动保活；重连 ready 后会再次执行（幂等）。 */
  private subscribeAndKeepalive(): void {
    if (this.subscribed) return
    this.subscribed = true
    try {
      this.sendFrameText(encodeWsFrame({ t: 'subscribe' }))
    } catch {
      /* 连接即将关闭 */
    }
    this.startKeepalive()
  }

  private startKeepalive(): void {
    this.stopKeepalive()
    const interval = this.opts.pingIntervalMs ?? 30_000
    this.keepaliveTimer = window.setInterval(() => {
      if (!this.authed || !this.socket || this.socket.readyState !== 1) return
      try {
        this.sendFrameText(encodeWsFrame({ t: 'ping' }))
      } catch {
        /* 下一轮保活再试 */
      }
    }, interval)
    ;(this.keepaliveTimer as unknown as { unref?: () => void }).unref?.()
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer !== null) {
      window.clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
  }

  private startLockHeartbeat(): void {
    this.stopLockHeartbeat()
    const interval = this.opts.heartbeatIntervalMs ?? 30_000
    this.lockHeartbeat = new LockHeartbeat({
      intervalMs: interval,
      renew: () =>
        this
          .call<{ ok: boolean }>({ op: 'ping' })
          .then(() => true)
          .catch(() => false),
      maxFailures: 3,
      onExpire: () => this.stopLockHeartbeat(),
    })
    this.lockHeartbeat.start()
  }

  private stopLockHeartbeat(): void {
    this.lockHeartbeat?.release()
    this.lockHeartbeat = null
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10_000)
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      void this.connect().catch(() => {
        /* onclose 会再次排程 */
      })
    }, delay)
    ;(this.reconnectTimer as unknown as { unref?: () => void }).unref?.()
  }

  private settleConnect(): void {
    if (this.connectTimer) window.clearTimeout(this.connectTimer)
    this.connectTimer = null
    const resolve = this.connectResolve
    this.connectResolve = null
    this.connectReject = null
    resolve?.()
  }

  private failConnect(code: string): void {
    if (this.connectTimer) window.clearTimeout(this.connectTimer)
    this.connectTimer = null
    const reject = this.connectReject
    this.connectResolve = null
    this.connectReject = null
    this.reassembler.clear()
    if (reject) reject(new SyncHttpError(code))
    this.rejectAllCalls(code)
    const socket = this.socket
    this.socket = null
    try {
      socket?.close()
    } catch {
      /* 已断开 */
    }
  }

  private rejectAllCalls(code: string): void {
    for (const [, call] of this.pendingCalls) {
      window.clearTimeout(call.timer)
      this.inFlight.release(call.flightId)
      call.reject(new SyncHttpError(code))
    }
    this.pendingCalls.clear()
  }

  /** 出站帧：小消息走文本帧；超过阈值走二进制分片帧（与服务端重组对齐）。 */
  private sendFrameText(text: string): void {
    const socket = this.socket
    if (!socket || socket.readyState !== 1) return
    const bytes = utf8Encode(text)
    if (bytes.length <= this.chunkThreshold) {
      socket.send(text)
      return
    }
    const messageId = `c${++this.chunkSeq}`
    for (const chunk of splitMessageBytes(bytes, messageId)) {
      socket.send(chunk)
    }
  }

  /** 入站分发：文本帧直接解析；二进制帧先识别分块头并按 messageId 重组。 */
  private onMessage(data: unknown): void {
    if (typeof data === 'string') {
      this.onFrame(data)
      return
    }
    const bytes =
      data instanceof Uint8Array
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : null
    if (!bytes) return
    const header = decodeChunkHeader(bytes)
    if (!header) return
    const result = this.reassembler.add(header, bytes.subarray(header.headerLength))
    if (result.error) {
      this.failConnect('bad-envelope')
      return
    }
    if (!result.complete || result.bytes === undefined) return
    this.onFrame(utf8Decode(result.bytes))
  }

  private onFrame(text: string): void {
    const frame = parseWsFrame(text)
    if (!frame) return
    switch (frame.t) {
      case 'ready':
        this.authed = true
        this.peerIdValue = frame.peerId
        this.reconnectDelay = 1_000
        this.subscribed = false
        this.opts.onStatus?.('open')
        this.settleConnect()
        this.subscribeAndKeepalive()
        return

      case 'notify':
        this.opts.onNotify?.(frame.kind)
        return

      case 'res': {
        const call = this.pendingCalls.get(frame.id)
        if (!call) return
        this.pendingCalls.delete(frame.id)
        window.clearTimeout(call.timer)
        this.inFlight.release(call.flightId)
        if (!frame.ok) {
          call.reject(new SyncHttpError(frame.error || 'server-error'))
          return
        }
        const key = this.opts.encryption ? keyFromToken(this.opts.token) : null
        void openValue<Record<string, unknown>>(frame.body, key).then(
          (value) => {
            const payload = value as { ok?: unknown; error?: unknown } & Record<string, unknown>
            if (payload && typeof payload === 'object' && payload.ok === false) {
              call.reject(
                new SyncHttpError(
                  typeof payload.error === 'string' && payload.error ? payload.error : 'server-error',
                  200,
                  payload,
                ),
              )
              return
            }
            call.resolve(value)
          },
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
    let flightId: string
    try {
      flightId = this.inFlight.acquire()
    } catch {
      throw new SyncHttpError('pipeline-full')
    }
    const key = this.opts.encryption ? keyFromToken(this.opts.token) : null
    const body = await sealValue(payload, key)
    const id = `w${++this.seq}`
    const nonce = randomHex(16)
    const ts = Date.now()
    const timeout = this.opts.timeoutMs ?? 30_000

    return new Promise<T>((resolve, reject) => {
      const release = (): void => this.inFlight.release(flightId)
      const timer = window.setTimeout(() => {
        this.pendingCalls.delete(id)
        release()
        reject(new SyncHttpError('timeout'))
      }, timeout)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      this.pendingCalls.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        flightId,
      })
      try {
        this.sendFrameText(encodeWsFrame({ t: 'req', id, nonce, ts, body }))
      } catch {
        this.pendingCalls.delete(id)
        window.clearTimeout(timer)
        release()
        reject(new SyncHttpError('network'))
      }
    })
  }

  close(): void {
    this.closedByUser = true
    this.stopLockHeartbeat()
    this.stopKeepalive()
    this.subscribed = false
    this.reassembler.clear()
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    if (this.connectTimer) window.clearTimeout(this.connectTimer)
    this.connectTimer = null
    this.authed = false
    const reject = this.connectReject
    this.connectResolve = null
    this.connectReject = null
    if (reject) reject(new SyncHttpError('closed'))
    this.rejectAllCalls('closed')
    this.inFlight.drain()
    try {
      this.socket?.close()
    } catch {
      /* 已断开 */
    }
    this.socket = null
  }

  get connected(): boolean {
    return this.authed && this.socket?.readyState === 1
  }

  /** 持锁期间启动续租心跳；解锁/关闭时停止（审计项 3）。 */
  override async lock(): Promise<boolean> {
    const ok = await super.lock()
    if (ok) this.startLockHeartbeat()
    return ok
  }

  override async unlock(): Promise<void> {
    this.stopLockHeartbeat()
    await super.unlock()
  }
}

export interface WsPairResult {
  token: string
  peerId: string
  deviceId: string
  deviceName: string
  platform: Platform
}

/** 经 WebSocket 配对：先取临时 ECDH 公钥，再用六位码/二维码秘密做 HMAC 证明。 */
export async function pairWithPeerWs(opts: WsPairOptions): Promise<WsPairResult> {
  const timeout = opts.timeoutMs ?? 15_000
  const url = wsEndpoint(opts.address, opts.path ?? WS_PATH)
  const id = `p${Date.now().toString(36)}`

  return new Promise((resolve, reject) => {
    let settled = false
    let socket: WebSocket | null = null
    let timer: number | null = null
    let sessionKey: Uint8Array | null = null
    const finish = (error: Error | null, value?: WsPairResult): void => {
      if (settled) return
      settled = true
      if (timer) window.clearTimeout(timer)
      try {
        socket?.close()
      } catch {
        /* 已断开 */
      }
      if (error) reject(error)
      else if (value) resolve(value)
      else reject(new SyncHttpError('pair-rejected'))
    }

    timer = window.setTimeout(() => finish(new SyncHttpError('timeout')), timeout)
    ;(timer as unknown as { unref?: () => void }).unref?.()

    try {
      socket = new WebSocket(url)
    } catch {
      finish(new SyncHttpError('network'))
      return
    }

    socket.onopen = () => {
      socket?.send(encodeWsFrame({ t: 'pair-hello', id }))
    }

    socket.onmessage = (event: MessageEvent) => {
      const frame = parseWsFrame(String(event.data))
      if (!frame || !('id' in frame) || frame.id !== id) return

      if (frame.t === 'pair-hello') {
        if (!('ok' in frame)) return
        if (!frame.ok) {
          finish(new SyncHttpError(frame.error || 'pair-hello-failed'))
          return
        }
        if (frame.protocol !== 2) {
          finish(new SyncHttpError('pair-protocol-mismatch'))
          return
        }
        if (opts.expectedDeviceId && frame.deviceId !== opts.expectedDeviceId) {
          finish(new SyncHttpError('pair-device-mismatch'))
          return
        }
        void (async () => {
          try {
            const authMode: 'code' | 'qr' = opts.secret ? 'qr' : 'code'
            const authKey = authMode === 'qr'
              ? await pairAuthKeyForSecret(opts.secret!)
              : await pairAuthKeyForCode(opts.code)
            const keys = await createPairKeyPair()
            const transcript = pairTranscript({
              pairId: frame.pairId,
              salt: frame.salt,
              serverPublicKey: frame.publicKey,
              clientPublicKey: keys.publicKey,
              authMode,
            })
            const shared = await derivePairSecret(keys.privateKey, frame.publicKey)
            sessionKey = await pairSessionKey(shared, transcript)
            const request: WsPair = {
              t: 'pair',
              op: 'pair',
              id,
              pairId: frame.pairId,
              publicKey: keys.publicKey,
              proof: await makePairProof(authKey, transcript),
              authMode,
              deviceId: opts.deviceId,
              deviceName: opts.deviceName,
              platform: opts.platform,
              enc: opts.encryption,
            }
            socket?.send(encodeWsFrame(request))
          } catch (error) {
            finish(error instanceof Error ? error : new SyncHttpError('pair-failed'))
          }
        })()
        return
      }

      if (frame.t === 'pair') {
        if (!('ok' in frame)) return
        if (!frame.ok) {
          finish(new SyncHttpError(frame.error || 'pair-rejected'))
          return
        }
        if (!sessionKey) {
          finish(new SyncHttpError('bad-pair-state'))
          return
        }
        void openValue<{
          ok: boolean
          token: string
          peerId: string
          deviceId: string
          deviceName: string
          platform: Platform
        }>(frame.body, sessionKey).then(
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
      window.clearTimeout(timer)
      try {
        socket?.close()
      } catch {
        /* 已断开 */
      }
      if (error) reject(error)
      else if (value) resolve(value)
      else reject(new SyncHttpError('bad-hello'))
    }
    const timer = window.setTimeout(() => finish(new SyncHttpError('timeout')), timeout)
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

export type { Manifest, CommitPayload, WsFrame }
