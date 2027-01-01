import { describe, expect, it } from 'vitest'

import { mapLimit, packIntoBatches, summarizeSettled } from '../src/platform/storage-concurrency'

describe('mapLimit（条目 11：受控并发、失败隔离、结果归位）', () => {
  it('结果按原序归位；成功值保留，失败项携带 error', async () => {
    const items = [1, 2, 3, 4, 5]
    const settled = await mapLimit(items, 3, async (item) => {
      if (item === 3) throw new Error('bad')
      return item * 10
    })
    expect(settled.map((s) => (s.ok ? s.value : undefined))).toEqual([10, 20, undefined, 40, 50])
    expect(settled[2]!.ok).toBe(false)
    expect((settled[2]!.error as Error).message).toBe('bad')
  })

  it('并发不超过上限；慢任务不阻塞整体顺序', async () => {
    let inFlight = 0
    let maxFlight = 0
    const items = Array.from({ length: 12 }, (_, i) => i)
    const settled = await mapLimit(items, 4, async (item) => {
      inFlight += 1
      maxFlight = Math.max(maxFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return item
    })
    expect(maxFlight).toBeLessThanOrEqual(4)
    expect(settled.every((s) => s.ok)).toBe(true)
    expect(settled.map((s) => s.value)).toEqual(items)
  })

  it('并发下限为 1；空输入返回空', async () => {
    const settled = await mapLimit([], 4, async () => 'x')
    expect(settled).toEqual([])
    const one = await mapLimit([7], 0, async (item) => item + 1)
    expect(one[0]!.value).toBe(8)
  })
})

describe('packIntoBatches（条目 11：记录打包，避免逐条串行）', () => {
  it('按批大小切分；整除与余数成批', () => {
    expect(packIntoBatches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
    expect(packIntoBatches([1, 2, 3], 3)).toEqual([[1, 2, 3]])
    expect(packIntoBatches([], 4)).toEqual([])
  })

  it('batchSize 非法时整组一批', () => {
    expect(packIntoBatches([1, 2, 3], 0)).toEqual([[1, 2, 3]])
  })
})

describe('summarizeSettled', () => {
  it('汇总成功/失败计数', async () => {
    const settled = await mapLimit([1, 2, 3], 2, async (item) => {
      if (item === 2) throw new Error('x')
      return item
    })
    expect(summarizeSettled(settled)).toEqual({ succeeded: 2, failed: 1 })
  })
})
