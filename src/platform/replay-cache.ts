/** 请求重放缓存：同一 peer + nonce 在窗口内只接受一次。 */
export class ReplayCache {
  private seen = new Map<string, number>()

  constructor(
    private readonly windowMs = 5 * 60_000,
    private readonly maxEntries = 20_000,
  ) {}

  accept(peerId: string, nonce: string, timestamp: number, now = Date.now()): boolean {
    if (!peerId || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return false
    if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > this.windowMs) return false
    this.prune(now)
    const key = `${peerId}:${nonce}`
    if (this.seen.has(key)) return false
    if (this.seen.size >= this.maxEntries) return false
    this.seen.set(key, now + this.windowMs)
    return true
  }

  prune(now = Date.now()): void {
    for (const [key, expiresAt] of this.seen) {
      if (now >= expiresAt) this.seen.delete(key)
    }
  }

  size(): number {
    return this.seen.size
  }
}
