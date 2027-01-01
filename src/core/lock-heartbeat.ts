/**
 * 锁续租心跳（审计项 3）。
 *
 * 持有同步/存储锁期间按周期续租；连续续租失败达到上限即判定失联，自动停止心跳并交由上层
 * 过期释放锁。退出 / 释放时必须停止心跳，定时器清零，不泄漏。
 *
 * 定时器与时钟可注入，测试用 fake timer / 固定时钟；生产默认走 window.setInterval。
 * 本模块不直接碰 SyncLock 实例，续租动作由 `renew` 回调完成（服务端续租 / 客户端发续租帧），
 * 保持与具体锁实现解耦。
 */

export type HeartbeatStopReason = 'stopped' | 'released' | 'lost' | 'disabled'

export interface LockHeartbeatOptions {
  /** 续租周期（ms）；应小于锁 TTL，通常为 TTL 的 1/3 ~ 1/2。 */
  intervalMs: number
  /** 执行一次续租；返回 true 表示续租成功，false 表示锁已不被持有/续租被拒。 */
  renew: () => boolean | Promise<boolean>
  /** 连续失败达到上限、判定失联时回调（已停止心跳）。 */
  onExpire?: (reason: 'lost', failures: number) => void
  /** 正常停止 / 释放时回调。 */
  onStop?: (reason: HeartbeatStopReason) => void
  /** 连续失败几次判定失联（默认 3）。 */
  maxFailures?: number
  /** 时钟注入（测试）。 */
  now?: () => number
  /** 定时器注入（测试）。 */
  timers?: {
    setInterval(cb: () => void, ms: number): number
    clearInterval(id: number): void
  }
}

export interface LockHeartbeatState {
  active: boolean
  failures: number
  lastRenewAt: number
  reason: HeartbeatStopReason | null
}

function defaultTimers(): NonNullable<LockHeartbeatOptions['timers']> {
  return {
    setInterval: (cb, ms) => window.setInterval(cb, ms),
    clearInterval: (id) => window.clearInterval(id),
  }
}

export class LockHeartbeat {
  private readonly intervalMs: number
  private readonly renew: () => boolean | Promise<boolean>
  private readonly onExpire?: (reason: 'lost', failures: number) => void
  private readonly onStop?: (reason: HeartbeatStopReason) => void
  private readonly maxFailures: number
  private readonly timers: NonNullable<LockHeartbeatOptions['timers']>
  private readonly now: () => number

  private timer: number | null = null
  private active = false
  private failures = 0
  private lastRenewAt = 0
  private reason: HeartbeatStopReason | null = null
  private renewing = false

  constructor(opts: LockHeartbeatOptions) {
    if (typeof opts.renew !== 'function') throw new Error('heartbeat-renew-required')
    this.intervalMs = Number(opts.intervalMs)
    if (!Number.isFinite(this.intervalMs) || this.intervalMs <= 0) throw new Error('heartbeat-interval-invalid')
    this.renew = opts.renew
    this.onExpire = opts.onExpire
    this.onStop = opts.onStop
    this.maxFailures = Math.max(1, Math.floor(opts.maxFailures ?? 3))
    this.timers = opts.timers ?? defaultTimers()
    this.now = opts.now ?? (() => Date.now())
  }

  get state(): LockHeartbeatState {
    return {
      active: this.active,
      failures: this.failures,
      lastRenewAt: this.lastRenewAt,
      reason: this.reason,
    }
  }

  /** 启动周期续租；重复调用不叠加定时器。 */
  start(): void {
    if (this.active) return
    this.active = true
    this.reason = null
    this.failures = 0
    this.timer = this.timers.setInterval(() => void this.tick(), this.intervalMs)
    // 启动即先续租一次，避免等到第一个周期才刷新 TTL。
    void this.tick()
  }

  /** 停止心跳（正常退出 / 释放锁）；幂等，定时器清零。 */
  stop(reason: HeartbeatStopReason = 'stopped'): void {
    if (!this.active && this.timer === null) return
    this.clearTimer()
    this.active = false
    this.reason = reason
    this.onStop?.(reason)
  }

  /** 释放语义别名：与 stop 相同，明确表达「锁已释放」。 */
  release(): void {
    this.stop('released')
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.timers.clearInterval(this.timer)
      this.timer = null
    }
  }

  private async tick(): Promise<void> {
    if (!this.active || this.renewing) return
    this.renewing = true
    try {
      let ok: boolean
      try {
        ok = await this.renew()
      } catch {
        ok = false
      }
      if (!this.active) return
      if (ok) {
        this.failures = 0
        this.lastRenewAt = this.now()
      } else {
        this.failures += 1
        if (this.failures >= this.maxFailures) {
          this.clearTimer()
          this.active = false
          this.reason = 'lost'
          this.onExpire?.('lost', this.failures)
          this.onStop?.('lost')
        }
      }
    } finally {
      this.renewing = false
    }
  }
}
