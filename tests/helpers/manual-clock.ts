/** 引擎退避测试用的手拨时钟：只接管注入给引擎的 clock，不碰真实网络/其他 window 定时器。 */
import type { EngineClock } from '../../src/core/engine'

interface ScheduledTimer {
  at: number
  fn: () => void
}

export class ManualClock implements EngineClock {
  time: number
  randomValue = 0.5
  private timers = new Map<number, ScheduledTimer>()
  private nextId = 1

  constructor(time = 1_000_000) {
    this.time = time
  }

  now = (): number => this.time
  random = (): number => this.randomValue
  setTimeout = (fn: () => void, ms: number): number => {
    const id = this.nextId++
    this.timers.set(id, { at: this.time + ms, fn })
    return id
  }

  clearTimeout = (handle: number): void => {
    this.timers.delete(handle)
  }

  /** 当前尚未触发的定时器相对剩余毫秒（升序）。 */
  pendingDelays(): number[] {
    return [...this.timers.values()].map((timer) => timer.at - this.time).sort((a, b) => a - b)
  }

  /**
   * 把时钟拨到 time+ms，并同步触发所有到点的定时器（按到期顺序）。
   * 回调里的异步重试走真实事件循环；测试用 waitFor 等其落定后再断言下一次定时。
   */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms
    while (true) {
      let dueId: number | null = null
      let dueAt = Infinity
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < dueAt) {
          dueAt = timer.at
          dueId = id
        }
      }
      if (dueId === null) break
      const timer = this.timers.get(dueId)
      this.timers.delete(dueId)
      if (!timer) continue
      this.time = timer.at
      timer.fn()
      await Promise.resolve()
    }
    this.time = target
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
