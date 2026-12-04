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
