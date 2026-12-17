/** 配对失败限速：HTTP 与 WebSocket 共用同一份计数，按来源 IP 计。 */
export class PairRateLimiter {
  private attempts = new Map<string, { count: number; resetAt: number }>()

  constructor(
    private readonly limit = 10,
    private readonly windowMs = 60_000,
  ) {}

  allowed(key: string, now = Date.now()): boolean {
    const record = this.attempts.get(key)
    if (!record || now >= record.resetAt) {
      if (record) this.attempts.delete(key)
      return true
    }
    return record.count < this.limit
  }

  /**
   * 同步预占一次尝试额度：在任何 await 之前调用，立即计数/占时窗，避免并发突发都通过 allowed 检查。
   * 失败/成功是否清零由调用方决定（pair-lan-request 成功也保留预算；旧 pair 成功用 success 清零）。
   */
  begin(key: string, now = Date.now()): boolean {
    const record = this.attempts.get(key)
    if (!record || now >= record.resetAt) {
      this.attempts.set(key, { count: 1, resetAt: now + this.windowMs })
      return true
    }
    if (record.count >= this.limit) return false
    record.count += 1
    return true
  }

  /** 释放一次 begin 预占但不抹掉已有失败计数：用于成功且不应占长期预算的操作（如旧 pair-hello）。 */
  rollback(key: string, now = Date.now()): void {
    const record = this.attempts.get(key)
    if (!record) return
    if (now >= record.resetAt) {
      this.attempts.delete(key)
      return
    }
    record.count -= 1
    if (record.count <= 0) this.attempts.delete(key)
  }

  fail(key: string, now = Date.now()): void {
    const record = this.attempts.get(key)
    if (!record || now >= record.resetAt) {
      this.attempts.set(key, { count: 1, resetAt: now + this.windowMs })
      return
    }
    record.count += 1
  }

  success(key: string): void {
    this.attempts.delete(key)
  }

  prune(now = Date.now()): void {
    for (const [key, record] of this.attempts) {
      if (now >= record.resetAt) this.attempts.delete(key)
    }
  }
}
