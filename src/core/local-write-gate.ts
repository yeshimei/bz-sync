/**
 * 本机写互斥（纯内存，不持久化，重载/重启即清空）。
 * - 出站/本地写整轮持有（enterOutbound 等待当前入站/其他出站/本地写结束，串行）；
 * - 入站写请求非阻塞 tryEnterInbound，繁忙立即返回 false（由引擎抛 busy）；
 * - 调用方必须在 finally 用对应角色 leave，异常不残留；
 * - dispose 唤醒等待者返回 false；之后入站/出站都不再进入（排队同步不得在释放后继续跑）。
 */
export class LocalWriteGate {
  private owner: 'outbound' | 'inbound' | null = null
  private readonly waiters: Array<(acquired: boolean) => void> = []
  private disposed = false

  tryEnterInbound(): boolean {
    if (this.disposed || this.owner !== null) return false
    this.owner = 'inbound'
    return true
  }

  async enterOutbound(): Promise<boolean> {
    if (this.disposed) return false
    if (this.owner === null) {
      this.owner = 'outbound'
      return true
    }
    return await new Promise<boolean>((resolve) => this.waiters.push(resolve))
  }

  leave(role: 'outbound' | 'inbound'): void {
    if (this.owner !== role) return
    if (this.disposed) {
      this.owner = null
      return
    }
    const next = this.waiters.shift()
    if (next) {
      this.owner = 'outbound'
      next(true)
      return
    }
    this.owner = null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const pending = this.waiters.splice(0)
    for (const wake of pending) wake(false)
  }
}
