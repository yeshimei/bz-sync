/**
 * WS 连接上限 / 空闲超时 / ping-pong 保活策略与连接台账（审计项 4）。
 *
 * 纯状态 + 纯策略计算：定时器与真正的 socket 关闭由 ws-server 接线；这里只负责：
 * - 最大连接数准入（超出拒绝新连接）；
 * - 任意入站帧刷新活跃时间；空闲超时回收；
 * - ping/pong 跟踪：发出 ping 后等待 pong，超时未回算失联；
 * - 连接移除时清台账，避免泄漏。
 * 时钟可注入，测试不依赖真实定时器。
 */

export interface WsLimitPolicy {
  /** 最大并发连接数（默认 16）。 */
  maxConnections: number
  /** 空闲超时（ms）：期间无任何入站帧即断开（默认 5 分钟）。 */
  idleTimeoutMs: number
  /** ping 间隔（ms）：空闲/保活心跳（默认 30s）。 */
  pingIntervalMs: number
  /** 发出 ping 后等待 pong 的上限（ms）；超时判失联（默认 10s）。 */
  pongTimeoutMs: number
  /** 鉴权超时（ms）：握手后未在期限内 auth 即断开（默认 10s，与既有口径一致）。 */
  authTimeoutMs: number
}

export const DEFAULT_WS_LIMITS: WsLimitPolicy = {
  maxConnections: 16,
  idleTimeoutMs: 5 * 60_000,
  pingIntervalMs: 30_000,
  pongTimeoutMs: 10_000,
  authTimeoutMs: 10_000,
}

export interface TrackedConnection {
  id: string
  /** 最近一次入站帧时间戳。 */
  lastActiveAt: number
  /** 最近一次收到 pong 时间戳；从未回 pong 为 0。 */
  lastPongAt: number
  /** 最近一次发出 ping 时间戳；未在等待 pong 为 0。 */
  lastPingAt: number
  authed: boolean
}

export type LimitCloseReason = 'connection-limit' | 'idle-timeout' | 'pong-timeout' | 'auth-timeout'

/** 归一策略：坏值回落默认，数值钳到安全区间。 */
export function normalizeWsLimits(raw: Partial<WsLimitPolicy> | undefined): WsLimitPolicy {
  const base = DEFAULT_WS_LIMITS
  const num = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
    return Math.min(max, Math.max(min, n))
  }
  return {
    maxConnections: num(raw?.maxConnections, base.maxConnections, 1, 256),
    idleTimeoutMs: num(raw?.idleTimeoutMs, base.idleTimeoutMs, 10_000, 24 * 3600_000),
    pingIntervalMs: num(raw?.pingIntervalMs, base.pingIntervalMs, 1_000, 3_600_000),
    pongTimeoutMs: num(raw?.pongTimeoutMs, base.pongTimeoutMs, 1_000, 360_000),
    authTimeoutMs: num(raw?.authTimeoutMs, base.authTimeoutMs, 1_000, 300_000),
  }
}

export class ConnectionRegistry {
  private readonly conns = new Map<string, TrackedConnection>()
  private seq = 0

  constructor(
    private readonly limitPolicy: WsLimitPolicy = DEFAULT_WS_LIMITS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get policy(): WsLimitPolicy {
    return this.limitPolicy
  }

  get size(): number {
    return this.conns.size
  }

  /** 准入：已达上限返回 false；否则登记并返回 true。 */
  add(idHint?: string): { accepted: boolean; id: string } {
    if (this.conns.size >= this.limitPolicy.maxConnections) return { accepted: false, id: '' }
    this.seq += 1
    const id = idHint ?? `c${this.seq}`
    const now = this.now()
    this.conns.set(id, { id, lastActiveAt: now, lastPongAt: 0, lastPingAt: 0, authed: false })
    return { accepted: true, id }
  }

  has(id: string): boolean {
    return this.conns.has(id)
  }

  /** 任意入站帧（含 pong）刷新活跃时间。 */
  touch(id: string): void {
    const conn = this.conns.get(id)
    if (!conn) return
    conn.lastActiveAt = this.now()
  }

  markAuthed(id: string): void {
    const conn = this.conns.get(id)
    if (conn) conn.authed = true
  }

  markPong(id: string): void {
    const conn = this.conns.get(id)
    if (!conn) return
    const now = this.now()
    conn.lastPongAt = now
    conn.lastActiveAt = now
    conn.lastPingAt = 0
  }

  markPing(id: string): void {
    const conn = this.conns.get(id)
    if (conn) conn.lastPingAt = this.now()
  }

  /** 空闲超时回收：返回超过 idleTimeoutMs 无活动的连接 id。 */
  idleTimedOut(): string[] {
    const now = this.now()
    const out: string[] = []
    for (const conn of this.conns.values()) {
      if (now - conn.lastActiveAt > this.limitPolicy.idleTimeoutMs) out.push(conn.id)
    }
    return out
  }

  /** 等待 pong 超时：已发 ping 且超过 pongTimeoutMs 未回。 */
  pongTimedOut(): string[] {
    const now = this.now()
    const out: string[] = []
    for (const conn of this.conns.values()) {
      if (conn.lastPingAt > 0 && now - conn.lastPingAt > this.limitPolicy.pongTimeoutMs) out.push(conn.id)
    }
    return out
  }

  /** 鉴权超时：未 authed 且已超过 authTimeoutMs（由接线方在加入时记录起始时间，这里用 lastActiveAt 近似）。 */
  authTimedOut(): string[] {
    const now = this.now()
    const out: string[] = []
    for (const conn of this.conns.values()) {
      if (!conn.authed && now - conn.lastActiveAt > this.limitPolicy.authTimeoutMs) out.push(conn.id)
    }
    return out
  }

  remove(id: string): void {
    this.conns.delete(id)
  }

  /** 清空全部连接（服务关闭时兜底）。 */
  drain(): string[] {
    const ids = [...this.conns.keys()]
    this.conns.clear()
    return ids
  }
}
