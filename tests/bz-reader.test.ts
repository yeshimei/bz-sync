import { describe, expect, it } from 'vitest'

import { ReaderAdapter, mergeReaderBook, mergeReaderBookDetailed } from '../src/core/adapters/bz-reader'
import { MemoryPort } from './helpers/memory-port'

function book(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'b1',
    meta: { title: '一本书' },
    notes: { highlights: [], excerpts: [], bookmarks: [] },
    reading: { stats: { lastReadTime: 1 }, sessions: [] },
    updatedAt: 100,
    ...overrides,
  }
}

describe('bz reader adapter', () => {
  it('detects books from the configured data dir', async () => {
    const port = new MemoryPort({
      '.obsidian/plugins/bz-reader/data.json': JSON.stringify({ dataDir: '书库/数据' }),
      '书库/数据/bz-reader.json': JSON.stringify({
        version: 1,
        schemaVersion: 4,
        prefs: { fontSize: 18 },
        books: [book(), book({ id: 'b2', meta: { title: '第二本' } })],
      }),
    })
    const sets = await new ReaderAdapter().detect(port, '.obsidian')
    expect(sets).toHaveLength(1)
    expect(sets[0]!.key).toBe('bz-reader:books')
    expect(sets[0]!.path).toBe('书库/数据/bz-reader.json')
    expect([...sets[0]!.records.keys()]).toEqual(['b1', 'b2'])
    expect(sets[0]!.labelOf?.(sets[0]!.records.get('b2'), 'b2')).toBe('第二本')
  })

  it('keeps an empty shelf as a collection so deletions can propagate', async () => {
    const port = new MemoryPort({
      'bz-reader/storage/bz-reader.json': JSON.stringify({ version: 1, schemaVersion: 4, books: [] }),
    })
    const sets = await new ReaderAdapter().detect(port, '.obsidian')
    expect(sets).toHaveLength(1)
    expect(sets[0]!.records.size).toBe(0)
  })

  it('unions highlights and thoughts by id instead of overwriting the book', () => {
    const h = (id: string, comment: string, at: number) => ({ id, text: '原文', comment, createdAt: at })
    const base = book({ notes: { highlights: [h('h1', '旧', 10)], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [h('h1', '本地', 20), h('h2', '新增', 30)], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [h('h1', '远端', 40), h('h3', '对面', 50)], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBook(base, local, remote)
    const highlights = (merged.notes as Record<string, unknown>).highlights as Array<Record<string, unknown>>
    expect(highlights.map((item) => item.id)).toEqual(['h1', 'h2', 'h3'])
    expect(highlights[0]!.comment).toBe('远端')
  })

  it('writes merged books back without dropping other top-level data', async () => {
    const port = new MemoryPort({
      '.obsidian/plugins/bz-reader/data.json': JSON.stringify({ dataDir: 'bz-reader/storage' }),
      'bz-reader/storage/bz-reader.json': JSON.stringify({
        version: 1,
        schemaVersion: 4,
        prefs: { fontSize: 18 },
        goals: { year: 30 },
        books: [book()],
      }),
    })
    const adapter = new ReaderAdapter()
    const set = (await adapter.detect(port, '.obsidian'))[0]!
    const merged = mergeReaderBook(book(), book({ meta: { title: '本地改' }, updatedAt: 200 }), book({ meta: { title: '远端改' }, updatedAt: 300 }))
    await adapter.write(port, set, new Map([['b1', merged]]), ['b1'])
    const written = JSON.parse(port.text('bz-reader/storage/bz-reader.json')) as Record<string, unknown>
    expect(written.prefs).toEqual({ fontSize: 18 })
    expect(written.goals).toEqual({ year: 30 })
    expect((written.books as Array<Record<string, unknown>>)[0]!.meta).toEqual({ title: '远端改' })
    expect(port.files.has('bz-reader/storage/bz-reader.json.bz-sync-tmp')).toBe(false)
  })
})

describe('bz reader 字段级合并与删除传播（§20/§21）', () => {
  const h = (id: string, comment: string, at: number) => ({ id, text: '原文', comment, createdAt: at })

  it('两边改不同字段 / 不同笔记：自动合并，不报冲突', () => {
    const base = book({ meta: { title: '旧' }, notes: { highlights: [h('h1', '旧', 1)], excerpts: [], bookmarks: [] } })
    const local = book({ meta: { title: '本机改' }, notes: { highlights: [h('h1', '旧', 1)], excerpts: [], bookmarks: [] } })
    const remote = book({
      meta: { title: '旧' },
      notes: { highlights: [h('h1', '旧', 1), h('h2', '对面新加', 2)], excerpts: [], bookmarks: [] },
    })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toEqual([])
    expect(merged.record.meta).toMatchObject({ title: '本机改' })
    const highlights = (merged.record.notes as Record<string, unknown>).highlights as Array<Record<string, unknown>>
    expect(highlights.map((i) => i.id)).toEqual(['h1', 'h2'])
  })

  it('同一字段两边都改且无时间戳：上报冲突，不静默覆盖', () => {
    const base = book({ meta: { title: '旧' } })
    const local = book({ meta: { title: '本机改' }, updatedAt: 1 })
    const remote = book({ meta: { title: '对面改' }, updatedAt: 1 })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toContain('meta')
    expect(merged.record.meta).toMatchObject({ title: '本机改' })
  })

  it('笔记删除跨设备传播：一边删、另一边没改就跟着删', () => {
    const base = book({ notes: { highlights: [h('h1', '旧', 1)], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [h('h1', '旧', 1)], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toEqual([])
    const highlights = (merged.record.notes as Record<string, unknown>).highlights as Array<Record<string, unknown>>
    expect(highlights).toEqual([])
  })

  it('一边删笔记、另一边改过：删除-修改冲突定位到条目叶子子路径', () => {
    const base = book({ notes: { highlights: [h('h1', '旧', 1)], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [h('h1', '对面改', 2)], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toEqual(['notes.highlights[id:id:h1]'])
  })

  it('无稳定 id 的笔记按内容指纹对齐：同内容去重，不产生重复项', () => {
    const note = { text: '划下的原文', comment: '想法' }
    const base = book({ notes: { highlights: [], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [note], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [note], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    const highlights = (merged.record.notes as Record<string, unknown>).highlights as Array<Record<string, unknown>>
    expect(highlights).toHaveLength(1)
  })
})
