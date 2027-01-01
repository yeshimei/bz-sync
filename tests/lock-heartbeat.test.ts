import { describe, expect, it, vi } from 'vitest'

import { LockHeartbeat } from '../src/core/lock-heartbeat'

interface FakeTimer {
  cb: () => void
  ms: number
  id: number
}

function makeFakeTimers() {
  const list: FakeTimer[] = []
  let seq = 0
  return {
    timers: {
      setInterval: (cb: () => void, ms: number): number => {
        seq += 1
        list.push({ cb, ms, id: seq })
        return seq
      },
      clearInterval: (id: number): void => {
        const i = list.findIndex((t) => t.id === id)
        if (i >= 0) list.splice(i, 1)
      },
    },
    fireAll: async (): Promise<void> => {
      for (const t of [...list]) await t.cb()
    },
    activeCount: () => list.length,
  }
}

describe('锁续租心跳（审计项 3）', () => {
  it('启动即续租一次，成功清零失败计数', async () => {
    const timers = makeFakeTimers()
    const renew = vi.fn().mockResolvedValue(true)
    const hb = new LockHeartbeat({ intervalMs: 30_000, renew, timers: timers.timers })
    hb.start()
    expect(renew).toHaveBeenCalledTimes(1)
    await timers.fireAll()
    expect(hb.state.failures).toBe(0)
    expect(hb.state.active).toBe(true)
    hb.stop()
  })

  it('连续失败达上限判定失联，停止心跳并回调 onExpire', async () => {
    const timers = makeFakeTimers()
    const renew = vi.fn().mockResolvedValue(false)
    const onExpire = vi.fn()
    const hb = new LockHeartbeat({
      intervalMs: 30_000,
      renew,
      maxFailures: 3,
      timers: timers.timers,
      onExpire,
    })
    hb.start() // 第 1 次失败
    await Promise.resolve()
    await Promise.resolve()
    await timers.fireAll() // 第 2 次
    await timers.fireAll() // 第 3 次 → 失联
    expect(hb.state.active).toBe(false)
    expect(hb.state.reason).toBe('lost')
    expect(onExpire).toHaveBeenCalledWith('lost', 3)
    expect(timers.activeCount()).toBe(0)
  })

  it('续租抛错按失败计数', async () => {
    const timers = makeFakeTimers()
    const renew = vi.fn().mockRejectedValue(new Error('network'))
    const hb = new LockHeartbeat({ intervalMs: 30_000, renew, maxFailures: 2, timers: timers.timers })
    hb.start()
    await timers.fireAll()
    expect(hb.state.failures).toBe(1)
    await timers.fireAll()
    expect(hb.state.active).toBe(false)
  })

  it('stop 清除定时器，不再续租；release 触发 released 回调', () => {
    const timers = makeFakeTimers()
    const renew = vi.fn().mockResolvedValue(true)
    const onStop = vi.fn()
    const hb = new LockHeartbeat({ intervalMs: 30_000, renew, timers: timers.timers, onStop })
    hb.start()
    expect(timers.activeCount()).toBe(1)
    hb.stop('released')
    expect(timers.activeCount()).toBe(0)
    expect(hb.state.active).toBe(false)
    expect(onStop).toHaveBeenCalledWith('released')
  })

  it('重复 start 不叠加定时器', async () => {
    const timers = makeFakeTimers()
    const renew = vi.fn().mockResolvedValue(true)
    const hb = new LockHeartbeat({ intervalMs: 30_000, renew, timers: timers.timers })
    hb.start()
    hb.start()
    expect(timers.activeCount()).toBe(1)
    hb.release()
  })
})
