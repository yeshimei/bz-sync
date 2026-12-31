import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  _resetPatronsForTests,
  currentPatrons,
  parsePatrons,
  patronCount,
  patronDisplayName,
  refreshPatrons,
  setPatronsBackend,
  setPatronsHttp,
  type PatronsBackend,
} from '../src/data/patrons'

class MemoryBackend implements PatronsBackend {
  data: Record<string, unknown> = {}
  read(): unknown {
    return this.data
  }
  write(patch: Record<string, unknown>): void {
    Object.assign(this.data, patch)
  }
}

const NOW = 1_700_000_000_000

afterEach(() => _resetPatronsForTests())

describe('名单解析', () => {
  it('合法条目归一，customName 优先展示', () => {
    const list = parsePatrons({
      patrons: [
        { name: '张三', amount: 'patron', date: '2026-12-24', customName: '诚程' },
        { name: '李四', amount: '赞助 20', date: '2026-12-20' },
        { name: '', date: '2026-12-20' },
      ],
    })
    expect(list).toHaveLength(2)
    expect(patronDisplayName(list[0]!)).toBe('诚程')
    expect(patronDisplayName(list[1]!)).toBe('李四')
  })

  it('非对象 / 非数组返回空', () => {
    expect(parsePatrons(null)).toEqual([])
    expect(parsePatrons({ patrons: 'x' })).toEqual([])
  })

})

describe('缓存与兜底', () => {
  it('刷新成功落缓存并按日期倒序', async () => {
    const backend = new MemoryBackend()
    setPatronsBackend(backend)
    setPatronsHttp(async () =>
      JSON.stringify({
        patrons: [
          { name: 'A', date: '2026-12-20' },
          { name: 'B', date: '2026-12-24' },
        ],
      }),
    )
    const ok = await refreshPatrons({ now: NOW })
    expect(ok).toBe(true)
    const list = currentPatrons()
    expect(list[0]?.name).toBe('B')
    expect(patronCount()).toBe(2)
  })

  it('展示名重复只算一人', async () => {
    setPatronsBackend(new MemoryBackend())
    setPatronsHttp(async () =>
      JSON.stringify({
        patrons: [
          { name: 'A', date: '2026-12-20' },
          { name: 'B', customName: 'A', date: '2026-12-24' },
        ],
      }),
    )
    await refreshPatrons({ now: NOW })
    expect(patronCount()).toBe(1)
  })

  it('远程全挂回退空内置快照，状态 failed', async () => {
    setPatronsHttp(async () => null)
    expect(await refreshPatrons({ now: NOW })).toBe(false)
    expect(currentPatrons()).toEqual([])
  })

  it('24h 内不重复拉取', async () => {
    const http = vi.fn(async () => JSON.stringify({ patrons: [{ name: 'A', date: '2026-12-20' }] }))
    setPatronsHttp(http)
    await refreshPatrons({ now: NOW })
    await refreshPatrons({ now: NOW + 1000 })
    expect(http).toHaveBeenCalledTimes(1)
  })
})
