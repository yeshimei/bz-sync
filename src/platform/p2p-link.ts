/**
 * WebRTC 直连链路：把同步请求塞进 Trystero 的 DataChannel。
 *
 * 本类只负责「房间 + action + peerId↔deviceId 绑定 + 状态/日志」，
 * 不承载同步协议 op，也不承载配对逻辑；入站请求由 p2p-adapter 复用 main 的处理层。
 * 房间工厂通过注入传入，核心与测试都不直接依赖 Trystero 包。
 *
 * 审计项 6：中继候选经 RelayFallback 顺序驱动——首候选未在超时窗口内连上 peer，
 * 销毁当前房间并用下一候选 broker 重新 join；TURN 候选携带对应 ICE；连上 peer 后停止回退。
 */
import type { HttpFn } from './client'
import {
  RelayFallback,
  classifyRelayError,
  planRelayCandidates,
  toIceServers,
  type RelayCandidate,
  type RelayFailureKind,
  type TurnConfig,
} from './relay-fallback'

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
  /** 单候选未在该时间内连上 peer 则切换下一候选（默认 12_000ms；0 关闭定时回退）。 */
  relaySwitchTimeoutMs?: number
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
const DEFAULT_RELAY_SWITCH_TIMEOUT_MS = 12_000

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
  /** 审计项 6：中继候选状态机；懒创建，旧构造签名不受影响。 */
  private fallback: RelayFallback | null = null
  private relayTimer: number | null = null
  private switching = false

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
    if (!this.fallback) {
      const configuredRelays = (this.opts.relayUrls ?? []).map((url) => url.trim()).filter(Boolean)
      this.fallback = new RelayFallback(planRelayCandidates(configuredRelays, this.opts.turn))
    }
    this.establishCurrent()
  }

  /** 用当前候选 broker 建房间；先清理上一房间的订阅与连接。 */
  private establishCurrent(): void {
    if (this.closed) return
    this.tearDownRoom()
    const candidate = this.fallback?.current() ?? null
    const config = this.buildConfig(candidate)
    const room = this.join(config, this.opts.roomId)
    this.room = room
    this.phase = 'starting'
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
        this.onRelayConnected()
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
        this.switchToNext(classifyRelayError(error))
      }) ?? (() => undefined),
    )
    for (const peerId of Object.keys(room.getPeers())) this.peerIds.add(peerId)
    this.scheduleRelayTimer()
    this.emit()
  }

  /** 构建当前候选对应的 join 配置：信号 broker 只带当前候选；TURN ICE 随候选携带。 */
  private buildConfig(candidate: RelayCandidate | null): Record<string, unknown> {
    const allIce = toIceServers(this.fallback?.list() ?? [])
    const relayUrls = candidate?.kind === 'signal' ? [candidate.url] : []
    const ice = candidate?.kind === 'turn' ? toIceServers([candidate]) : allIce
    const config: Record<string, unknown> = {
      appId: this.opts.appId ?? DEFAULT_APP_ID,
      password: this.opts.password,
      relayConfig: {
        urls: relayUrls.length > 0 ? relayUrls : DEFAULT_RELAY_URLS,
        warnOnRelayFailure: false,
      },
      maxReceiveBytes: this.opts.maxReceiveBytes ?? DEFAULT_MAX_RECEIVE,
    }
    if (ice.length > 0) {
      config.iceServers = ice
      config.rtcConfig = { iceServers: ice }
      config.turnConfig = ice
    }
    return config
  }

  /** 连上 peer：停止回退定时器，在状态机里记录成功。 */
  private onRelayConnected(): void {
    this.clearRelayTimer()
    const index = this.fallback?.currentIndex ?? -1
    if (index >= 0) this.fallback?.success(index)
  }

  private scheduleRelayTimer(): void {
    this.clearRelayTimer()
    const timeoutMs = this.opts.relaySwitchTimeoutMs ?? DEFAULT_RELAY_SWITCH_TIMEOUT_MS
    if (timeoutMs <= 0 || (this.fallback?.count ?? 0) <= 1) return
    this.relayTimer = window.setTimeout(() => this.relayTimeout(), timeoutMs)
    ;(this.relayTimer as unknown as { unref?: () => void }).unref?.()
  }

  private clearRelayTimer(): void {
    if (this.relayTimer !== null) {
      window.clearTimeout(this.relayTimer)
      this.relayTimer = null
    }
  }

  /** 定时未连上 peer：记录超时并推进到下一候选。 */
  private relayTimeout(): void {
    if (this.closed || this.peerIds.size > 0) return
    this.switchToNext('timeout')
  }

  /** 记录当前候选失败，销毁旧房间并用下一候选重新 join；无候选可换则退出回退。 */
  private switchToNext(kind: RelayFailureKind): void {
    if (this.closed || this.switching) return
    if (!this.fallback) return
    const next = this.fallback.recordCurrentFailure(kind)
    if (!next) {
      this.log?.(`p2p relay fallback exhausted (${kind})`)
      this.clearRelayTimer()
      return
    }
    this.switching = true
    try {
      this.log?.(`p2p relay switch to ${next.kind} candidate`)
      this.establishCurrent()
    } finally {
      this.switching = false
    }
  }

  /** 清理当前房间的订阅、房间与动作；不触碰 peerIds / waiters。 */
  private tearDownRoom(): void {
    this.clearRelayTimer()
    for (const off of this.unsubscribe) {
      try {
        off()
      } catch {
        // 已解除
      }
    }
    this.unsubscribe = []
    try {
      this.room?.leave()
    } catch {
      // 已离开
    }
    this.room = null
    this.action = null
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
    this.clearRelayTimer()
    for (const waiter of [...this.waiters.values()]) {
      waiter.reject(new Error('p2p-closed'))
    }
    this.waiters.clear()
    this.tearDownRoom()
    this.peerIds.clear()
    this.deviceToPeer.clear()
    this.requestHandler = null
    this.fallback = null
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
