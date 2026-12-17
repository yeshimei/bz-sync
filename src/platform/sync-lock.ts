/** 服务端全局同步锁：同一时刻只允许一个 peer 做写入型同步，HTTP 与 WS 共用。 */
export class SyncLock {
  private owner: string | null = null
  private expiresAt = 0

  constructor(
    private readonly ttlMs = 2 * 60_000,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  acquire(peerId: string, now = this.nowFn()): boolean {
    if (this.owner && this.owner !== peerId && now < this.expiresAt) return false
    this.owner = peerId
    this.expiresAt = now + this.ttlMs
    return true
  }

  touch(peerId: string, now = this.nowFn()): void {
    if (this.owner !== peerId) return
    if (now >= this.expiresAt) {
      this.owner = null
      this.expiresAt = 0
      return
    }
    this.expiresAt = now + this.ttlMs
  }

  release(peerId: string): void {
    if (this.owner !== peerId) return
    this.owner = null
    this.expiresAt = 0
  }

  current(now = this.nowFn()): string | null {
    if (this.owner && now >= this.expiresAt) {
      this.owner = null
      this.expiresAt = 0
    }
    return this.owner
  }
}
