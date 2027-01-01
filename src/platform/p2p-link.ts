/**
 * WebRTC 直连链路：把同步请求塞进 Trystero 的 DataChannel。
 *
 * 本类只负责「房间 + action + peerId↔deviceId 绑定 + 状态/日志」，
 * 不承载同步协议 op，也不承载配对逻辑；入站请求由 p2p-adapter 复用 main 的处理层。
 * 房间工厂通过注入传入，核心与测试都不直接依赖 Trystero 包。
 */
import type { HttpFn } from './client'
import { planRelayCandidates, toIceServers, type TurnConfig } from './relay-fallback'

export interface BridgeRequest {
  headers: Record<string, string>
  body: string
}

export interface BridgeResponse {
  status: number
  text: string
}

interface TrysteroAction<T, R> {
  request(payload: T, opts: { target: string; timeoutMs?: number; signal?: AbortSignal }): Promise<R>
  onRequest(handler: (payload: T, context: { userId: string; peerId: string }) => R | Promise<R>): () => void
}

interface TrysteroRoom {
  makeAction<T, R>(name: string, config?: { kind?: 'request' }): TrysteroAction<T, R>
  onPeerJoin(handler: (context: string | { peerId: string }) => void): () => void
  onPeerLeave(handler: (context: string | { peerId: string }) => void): () => void
  onError?(handler: (error: { kind?: string; message?: string }) => void): () => void
  getPeers(): Record<string, unknown>
  leave(): void
}

export type JoinRoomFn = (config: Record<string, unknown>, roomId: string) => TrysteroRoom

export interface P2pLinkOptions {
  roomId: string
  password: string
  appId?: string
  relayUrls?: string[]
  /** TURN 中继凭据（审计项 6）；作为信号 broker 失败后的兜底回退。 */
  turn?: TurnConfig
  maxReceiveBytes?: number
}

export type P2pPhase = 'idle' | 'starting' | 'waiting' | 'connected' | 'stopped'

export interface P2pLinkState {
  phase: P2pPhase
  peers: string[]
  connected: boolean
}

export const DEFAULT_APP_ID = 'bz-sync.local'
export const DEFAULT_RELAY_URLS = ['wss://broker.emqx.io:8084/mqtt']
const ACTION_NAME = 'bz-http'
const DEFAULT_MAX_RECEIVE = 128 * 1024 * 1024

interface Waiter {
  resolve: (peerId: string) => void
  reject: (error: Error) => void
  timer: number
}

function peerIdOf(context: string | { peerId: string }): string {
  return typeof context === 'string' ? context : context.peerId
}

export class P2pLink {
  private readonly opts: P2pLinkOptions
  private readonly join: JoinRoomFn
  private readonly log?: (message: string) => void
  private readonly onPeerChange?: (state: P2pLinkState) => void
  private room: TrysteroRoom | null = null
  private action: TrysteroAction<BridgeRequest, BridgeResponse> | null = null
  private readonly peerIds = new Set<string>()
  private readonly deviceToPeer = new Map<string, string>()
  private readonly waiters = new Map<number, Waiter>()
  private requestHandler: ((req: BridgeRequest) => Promise<BridgeResponse>) | null = null
  private unsubscribe: Array<() => void> = []
  private closed = false
  private phase: P2pPhase = 'idle'
  private waiterSeq = 0

  constructor(
    opts: P2pLinkOptions,
    join: JoinRoomFn,
    hooks: { log?: (message: string) => void; onPeerChange?: (state: P2pLinkState) => void } = {},
  ) {
    if (!opts.roomId) throw new Error('p2p-room-required')
    if (!opts.password) throw new Error('p2p-password-required')
    this.opts = opts
    this.join = join
    this.log = hooks.log
    this.onPeerChange = hooks.onPeerChange
  }

  start(): void {
    if (this.room || this.closed) return
    this.phase = 'starting'
    const configuredRelays = (this.opts.relayUrls ?? []).map((url) => url.trim()).filter(Boolean)
    const candidates = planRelayCandidates(configuredRelays, this.opts.turn)
    const signalUrls = candidates.filter((c) => c.kind === 'signal').map((c) => c.url)
    const iceServers = toIceServers(candidates)
    const config = {
      appId: this.opts.appId ?? DEFAULT_APP_ID,
      password: this.opts.password,
      relayConfig: {
        urls: signalUrls.length > 0 ? signalUrls : DEFAULT_RELAY_URLS,
        warnOnRelayFailure: false,
      },
      ...(iceServers.length > 0 ? { iceServers } : {}),
      maxReceiveBytes: this.opts.maxReceiveBytes ?? DEFAULT_MAX_RECEIVE,
    }
    const room = this.join(config, this.opts.roomId)
    this.room = room
    this.action = room.makeAction<BridgeRequest, BridgeResponse>(ACTION_NAME, { kind: 'request' })
    this.action.onRequest(async (req) => {
      if (!this.requestHandler) return { status: 503, text: JSON.stringify({ ok: false, error: 'p2p-no-handler' }) }
      try {
        return await this.requestHandler(req)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { status: 500, text: JSON.stringify({ ok: false, error: message }) }
      }
    })
    this.unsubscribe.push(
      room.onPeerJoin((context) => {
        const peerId = peerIdOf(context)
        this.peerIds.add(peerId)
        this.settleWaiters(peerId)
        this.emit()
        this.log?.(`p2p peer join ${peerId}`)
      }),
    )
    this.unsubscribe.push(
      room.onPeerLeave((context) => {
        const peerId = peerIdOf(context)
        this.peerIds.delete(peerId)
        for (const [device, peer] of [...this.deviceToPeer]) {
          if (peer === peerId) this.deviceToPeer.delete(device)
        }
        this.emit()
        this.log?.(`p2p peer leave ${peerId}`)
      }),
    )
    this.unsubscribe.push(
      room.onError?.((error) => {
        this.log?.(`p2p room error ${error.kind || ''} ${error.message || ''}`.trim())
      }) ?? (() => undefined),
    )
    for (const peerId of Object.keys(room.getPeers())) this.peerIds.add(peerId)
    this.emit()
  }

  state(): P2pLinkState {
    return { phase: this.phase, peers: [...this.peerIds], connected: this.peerIds.size > 0 }
  }

  /**
   * 等待房间内出现对端。可被 AbortSignal 取消；close 会把挂起的 waiter 全部 settle。
   * 超时/reject 错误码：p2p-peer-timeout / p2p-cancelled / p2p-closed。
   */
  waitForPeer(timeoutMs = 15_000, signal?: AbortSignal): Promise<string> {
    this.start()
    const existing = [...this.peerIds][0]
    if (existing) return Promise.resolve(existing)
    this.phase = 'waiting'
    return new Promise((resolve, reject) => {
      const id = ++this.waiterSeq
      const cleanup = () => {
        window.clearTimeout(waiter.timer)
        this.waiters.delete(id)
      }
      const onAbort = () => {
        cleanup()
        waiter.reject(new Error('p2p-cancelled'))
      }
      const waiter: Waiter = {
        resolve: (peerId) => {
          signal?.removeEventListener('abort', onAbort)
          cleanup()
          resolve(peerId)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort)
          cleanup()
          reject(error)
        },
        timer: 0,
      }
      waiter.timer = window.setTimeout(() => waiter.reject(new Error('p2p-peer-timeout')), timeoutMs)
      this.waiters.set(id, waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  onRequest(handler: (req: BridgeRequest) => Promise<BridgeResponse>): void {
    this.requestHandler = handler
  }

  bindDevice(deviceId: string, peerId: string): void {
    if (deviceId && peerId) this.deviceToPeer.set(deviceId, peerId)
  }

  /** 按已绑定 deviceId 解析目标 peerId；未绑定且房间内也没有该 id 时 fail-closed，不回退 first。 */
  resolveTarget(deviceId: string): string {
    const mapped = this.deviceToPeer.get(deviceId)
    if (mapped) return mapped
    if (this.peerIds.has(deviceId)) return deviceId
    throw new Error('p2p-unknown-target')
  }

  async request(req: BridgeRequest, target?: string, timeoutMs = 30_000): Promise<BridgeResponse> {
    this.start()
    const action = this.action
    if (!action) throw new Error('p2p-not-joined')
    const peerId = target ?? this.resolveTarget('')
    return action.request(req, { target: peerId, timeoutMs })
  }

  /** 将 PeerClient 的 http 调用转到当前 DataChannel；地址形如 `http://p2p:<deviceId>/api`。 */
  http(): HttpFn {
    return async (req) => {
      const match = /^https?:\/\/p2p:([^/]+)\/api/.exec(req.url)
      if (!match?.[1]) throw new Error('p2p-bad-address')
      const target = this.resolveTarget(decodeURIComponent(match[1]))
      return this.request({ headers: req.headers, body: req.body }, target)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.phase = 'stopped'
    for (const waiter of [...this.waiters.values()]) {
      waiter.reject(new Error('p2p-closed'))
    }
    this.waiters.clear()
    for (const off of this.unsubscribe) {
      try {
        off()
      } catch {
        /* 已解除 */
      }
    }
    this.unsubscribe = []
    this.peerIds.clear()
    this.deviceToPeer.clear()
    this.requestHandler = null
    try {
      this.room?.leave()
    } catch {
      /* 已离开 */
    }
    this.room = null
    this.action = null
    this.emit()
  }

  private settleWaiters(peerId: string): void {
    for (const waiter of [...this.waiters.values()]) waiter.resolve(peerId)
    this.waiters.clear()
  }

  private emit(): void {
    if (this.peerIds.size > 0 && this.phase !== 'connected') this.phase = 'connected'
    this.onPeerChange?.(this.state())
  }
}
