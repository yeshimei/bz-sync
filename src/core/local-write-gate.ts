/**
 * 本机写互斥（纯内存，不持久化，重载/重启即清空）。
 * - 出站同步整轮持有（enterOutbound 等待当前入站/其他出站结束，串行）；
 * - 入站写请求非阻塞 tryEnterInbound，繁忙立即返回 false（由引擎抛 busy）；
 * - 调用方必须在 finally 用对应角色 leave，异常不残留。
 */
export class LocalWriteGate {
  private owner: 'outbound' | 'inbound' | null = null
  private readonly waiters: Array<() => void> = []

  tryEnterInbound(): boolean {
    if (this.owner !== null) return false
    this.owner = 'inbound'
    return true
  }

  async enterOutbound(): Promise<void> {
    if (this.owner === null) {
      this.owner = 'outbound'
      return
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve))
  }

  leave(role: 'outbound' | 'inbound'): void {
    if (this.owner !== role) return
    const next = this.waiters.shift()
    if (next) {
      this.owner = 'outbound'
      next()
      return
    }
    this.owner = null
  }
}
