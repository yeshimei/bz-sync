/**
 * §20/§21 bz-reader 收口测试：
 *  - 叶子冲突路径与 record.ts fieldDiff 同一套点分+方括号段，fieldMatches 能命中；
 *  - resolveReaderBook 按叶子路径精准取舍，兄弟笔记 / 自动合并字段不被覆盖；
 *  - 无 id 条目按位置锚点 + 稳定指纹多级对齐：改批注 / 颜色不漂移，乱序不重复，
 *    删除跨设备传播，删-改冲突定位到条目。
 */
import { describe, expect, it } from 'vitest'

import {
  mergeReaderBookDetailed,
  mergeReaderBook,
  resolveReaderBook,
} from '../src/core/adapters/bz-reader'
import { fieldDiff, fieldMatches } from '../src/core/record'
import type { JsonRecord } from '../src/core/types'

function book(overrides: Record<string, unknown> = {}): JsonRecord {
  return {
    id: 'b1',
    meta: { title: '一本书' },
    notes: { highlights: [], excerpts: [], bookmarks: [] },
    reading: { stats: { lastReadTime: 1 }, sessions: [] },
    updatedAt: 100,
    ...overrides,
  }
}

/** 带时间戳的条目：两侧时间戳不同走 LWW 兜底，不报字段冲突 */
const h = (id: string, comment: string, at: number) => ({ id, text: '原文', comment, createdAt: at })
/** 无时间戳条目：两侧同叶子都改 → 走字段级冲突上报 */
const hNoTs = (id: string, comment: string) => ({ id, text: '原文', comment })

describe('§20 叶子冲突路径与 record.ts 口径一致', () => {
  it('同一条目两边改不同字段：自动合并不报冲突', () => {
    const base = book({ notes: { highlights: [h('h1', '旧', 1)], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [h('h1', '本机想法', 2)], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [h('h1', '旧', 1), h('h2', '对面新加', 3)], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toEqual([])
    const highlights = (merged.record.notes as JsonRecord).highlights as Array<JsonRecord>
    expect(highlights.map((i) => i.id)).toEqual(['h1', 'h2'])
    expect(highlights[0]!.comment).toBe('本机想法')
  })

  it('同一条目同一叶子两边都改：冲突路径为 notes.highlights[id:id:x].leaf，fieldMatches 命中', () => {
    const base = book({ notes: { highlights: [hNoTs('h1', '旧')], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [hNoTs('h1', '本机')], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [hNoTs('h1', '对面')], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toEqual(['notes.highlights[id:id:h1].comment'])

    // 与 record.ts fieldDiff 产出的段格式完全一致
    const diffs = fieldDiff(base, local, remote)
    const hit = diffs.filter((d) => fieldMatches(merged.conflicts, d.field))
    expect(hit.map((d) => d.field)).toEqual(['notes.highlights[id:id:h1].comment'])
  })

  it('resolveReaderBook 只覆盖所选叶子，兄弟笔记与自动合并字段保留', () => {
    const base = book({ notes: { highlights: [hNoTs('h1', '旧'), hNoTs('h2', '兄弟')], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [hNoTs('h1', '本机'), hNoTs('h2', '兄弟')], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [hNoTs('h1', '对面'), hNoTs('h2', '对面改兄弟')], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toContain('notes.highlights[id:id:h1].comment')

    const resolved = resolveReaderBook(base, local, remote, {
      'notes.highlights[id:id:h1].comment': 'remote',
    })
    const highlights = (resolved.notes as JsonRecord).highlights as Array<JsonRecord>
    const first = highlights.find((i) => i.id === 'h1')!
    const second = highlights.find((i) => i.id === 'h2')!
    expect(first.comment).toBe('对面')
    // 兄弟条目未被整组覆盖：h2 按自身合并结果保留（本地未改，跟随远端）
    expect(second.comment).toBe('对面改兄弟')
  })

  it('删-改冲突定位到条目段；选保留侧恢复条目，选另一侧删除条目', () => {
    const base = book({ notes: { highlights: [hNoTs('h1', '旧')], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [hNoTs('h1', '对面改')], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toEqual(['notes.highlights[id:id:h1]'])

    const keepRemote = resolveReaderBook(base, local, remote, {
      'notes.highlights[id:id:h1]': 'remote',
    })
    expect((keepRemote.notes as JsonRecord).highlights as Array<JsonRecord>).toHaveLength(1)

    const keepLocal = resolveReaderBook(base, local, remote, {
      'notes.highlights[id:id:h1]': 'local',
    })
    expect((keepLocal.notes as JsonRecord).highlights as Array<JsonRecord>).toHaveLength(0)
  })
})

describe('§21 无 id 条目多级稳定对齐', () => {
  const note = (comment: string, start = 10, end = 20): JsonRecord => ({
    text: '划下的原文',
    comment,
    start,
    end,
  })

  it('本地只改批注 / 颜色，远端未改：对齐为同一条，更新生效且不重复', () => {
    const base = book({ notes: { highlights: [note('旧想法')], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [note('新想法')], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [note('旧想法')], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toEqual([])
    const highlights = (merged.record.notes as JsonRecord).highlights as Array<JsonRecord>
    expect(highlights).toHaveLength(1)
    expect(highlights[0]!.comment).toBe('新想法')
  })

  it('两侧顺序打乱、各改不同条目：不产生重复项，也不丢修改', () => {
    const n1 = () => ({ text: '原文一', comment: '一', start: 1, end: 2 })
    const n2 = () => ({ text: '原文二', comment: '二', start: 3, end: 4 })
    const base = book({ notes: { highlights: [n1(), n2()], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [n2(), { ...n1(), comment: '本机改一' }], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [{ ...n2(), comment: '对面改二' }, n1()], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    const highlights = (merged.record.notes as JsonRecord).highlights as Array<JsonRecord>
    expect(highlights).toHaveLength(2)
    const byText = Object.fromEntries(highlights.map((i) => [i.text, i.comment]))
    expect(byText['原文一']).toBe('本机改一')
    expect(byText['原文二']).toBe('对面改二')
  })

  it('一侧删除、另一侧未改：跟随删除，不报删-改冲突', () => {
    const base = book({ notes: { highlights: [note('旧想法')], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [note('旧想法')], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    expect(merged.conflicts).toEqual([])
    expect((merged.record.notes as JsonRecord).highlights as Array<JsonRecord>).toEqual([])
  })

  it('一侧删除、另一侧改过（锚点对齐为同一条）：删-改冲突定位到条目段', () => {
    const base = book({ notes: { highlights: [note('旧想法')], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [note('对面改想法')], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBookDetailed(base, local, remote)
    // 无 id 条目退索引段
    expect(merged.conflicts).toEqual(['notes.highlights[0]'])
  })

  it('两端同时新增同一内容：指纹去重只留一份', () => {
    const base = book({ notes: { highlights: [], excerpts: [], bookmarks: [] } })
    const local = book({ notes: { highlights: [note('新想法')], excerpts: [], bookmarks: [] } })
    const remote = book({ notes: { highlights: [note('新想法')], excerpts: [], bookmarks: [] } })
    const merged = mergeReaderBook(base, local, remote)
    const highlights = (merged.notes as JsonRecord).highlights as Array<JsonRecord>
    expect(highlights).toHaveLength(1)
  })
})
