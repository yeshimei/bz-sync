import { describe, expect, it } from 'vitest'

import {
  ANNOUNCEMENT_SEEN_PATH,
  isAnnouncementSeen,
  markAnnouncementSeen,
  nextSeenIds,
  readSeenIds,
  readSeenIdsFromAdapter,
  type SeenAdapter,
} from '../src/data/announcement-seen'

class MemoryAdapter implements SeenAdapter {
  readonly files = new Map<string, string>()
  failWrite = false

  async exists(path: string): Promise<boolean> {
    return this.files.has(path)
  }

  async read(path: string): Promise<string> {
    const value = this.files.get(path)
    if (value === undefined) throw new Error('not found')
    return value
  }

  async write(path: string, data: string): Promise<void> {
    if (this.failWrite) throw new Error('write failed')
    this.files.set(path, data)
  }
}

describe('共用已读记录（纯逻辑）', () => {
  it('解析已读列表：坏输入一律当空数组', () => {
    expect(readSeenIds(undefined)).toEqual([])
    expect(readSeenIds('')).toEqual([])
    expect(readSeenIds('{bad json')).toEqual([])
    expect(readSeenIds('{"ids":"nope"}')).toEqual([])
    expect(readSeenIds('{"ids":[1,"ok",null]}')).toEqual(['ok'])
    expect(readSeenIds('{"ids":["a","b"]}')).toEqual(['a', 'b'])
  })

  it('去重追加并裁剪到最近 50 条（先进先出）', () => {
    expect(nextSeenIds(['a', 'b'], 'c')).toEqual(['a', 'b', 'c'])
    expect(nextSeenIds(['a', 'b'], 'a')).toEqual(['b', 'a'])
    const ids = Array.from({ length: 50 }, (_, i) => `id-${i}`)
    const next = nextSeenIds(ids, 'id-50')
    expect(next).toHaveLength(50)
    expect(next[0]).toBe('id-1')
    expect(next[49]).toBe('id-50')
  })

  it('判已读：共享列表命中或本插件兜底 id 命中', () => {
    expect(isAnnouncementSeen(['a', 'b'], 'a')).toBe(true)
    expect(isAnnouncementSeen(['a', 'b'], 'c')).toBe(false)
    expect(isAnnouncementSeen([], 'c', 'c')).toBe(true)
    expect(isAnnouncementSeen(['a'], 'c', 'a')).toBe(false)
  })

  it('从适配器读取：不存在 / 读失败 / 坏 JSON 都当空', async () => {
    const adapter = new MemoryAdapter()
    expect(await readSeenIdsFromAdapter(adapter)).toEqual([])

    adapter.files.set(ANNOUNCEMENT_SEEN_PATH, '{"ids":["x"]}')
    expect(await readSeenIdsFromAdapter(adapter)).toEqual(['x'])

    adapter.files.set(ANNOUNCEMENT_SEEN_PATH, 'not-json')
    expect(await readSeenIdsFromAdapter(adapter)).toEqual([])

    const broken: SeenAdapter = {
      async exists() {
        throw new Error('boom')
      },
      async read() {
        return ''
      },
      async write() {},
    }
    expect(await readSeenIdsFromAdapter(broken)).toEqual([])
  })

  it('记已读：去重追加并落盘，裁剪到 50 条', async () => {
    const adapter = new MemoryAdapter()
    const first = await markAnnouncementSeen(adapter, [], 'case-1')
    expect(first).toEqual(['case-1'])
    expect(JSON.parse(adapter.files.get(ANNOUNCEMENT_SEEN_PATH) ?? '')).toEqual({ ids: ['case-1'] })

    const second = await markAnnouncementSeen(adapter, first, 'case-2')
    expect(second).toEqual(['case-1', 'case-2'])

    // 重复写入不堆叠
    const third = await markAnnouncementSeen(adapter, second, 'case-1')
    expect(third).toEqual(['case-2', 'case-1'])
  })

  it('写共享文件失败不拦弹窗：返回旧列表，不抛错', async () => {
    const adapter = new MemoryAdapter()
    adapter.failWrite = true
    const next = await markAnnouncementSeen(adapter, ['old'], 'new')
    expect(next).toEqual(['old'])
    expect(adapter.files.size).toBe(0)
  })
})
