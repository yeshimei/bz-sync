/**
 * §18 / §22 收口测试：
 *  - 原始值数组多重集并集：重复值按最大次数保留、双侧各加同值不翻倍、顺序确定、删除语义保留；
 *  - JSON 数组坏元素原文保留（preservedItems / issues），序列化按原位顺序附回，好记录不丢；
 *  - JsonDocAdapter 数组根：坏元素入 issues + preservedItems，写回原样附回。
 */
import { describe, expect, it } from 'vitest'

import { mergeJsonDoc, JsonDocAdapter, ARRAY_ROOT_KEY } from '../src/core/adapters/json-doc'
import { parseJsonArray, serializeJsonArray } from '../src/core/adapters/jsonl'
import { MemoryPort } from './helpers/memory-port'
import { utf8Decode, utf8Encode } from '../src/core/bytes'

describe('§18 原始值数组多重集并集', () => {
  it('base 1 次、local 2 次、remote 1 次：保留最大次数 2', () => {
    const res = mergeJsonDoc({ tags: ['a'] }, { tags: ['a', 'a'] }, { tags: ['a'] })
    expect(res.record.tags).toEqual(['a', 'a'])
  })

  it('两侧各自新增同一标量各 1 次：合并后只留 1 个，不翻倍', () => {
    const res = mergeJsonDoc({ tags: ['a'] }, { tags: ['a', 'b'] }, { tags: ['a', 'b'] })
    expect(res.record.tags).toEqual(['a', 'b'])
  })

  it('单侧重复新增：重复次数随该侧保留', () => {
    const res = mergeJsonDoc({ tags: ['a'] }, { tags: ['a', 'b', 'b'] }, { tags: ['a'] })
    expect(res.record.tags).toEqual(['a', 'b', 'b'])
  })

  it('顺序确定：base 首现序 → local 剩余序 → remote 剩余序', () => {
    const res = mergeJsonDoc({ tags: ['x'] }, { tags: ['x', 'y'] }, { tags: ['x', 'z', 'y'] })
    expect(res.record.tags).toEqual(['x', 'y', 'z'])
  })

  it('一侧删、另一侧相对 base 没改：跟随删除；远端新增保留', () => {
    const base = { tags: ['a', 'b'] }
    const local = { tags: ['a'] }
    const remote = { tags: ['a', 'b', 'd'] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.record.tags).toEqual(['a', 'd'])
  })

  it('两侧都删：该值消失', () => {
    const res = mergeJsonDoc({ tags: ['a', 'b'] }, { tags: ['a'] }, { tags: ['a'] })
    expect(res.record.tags).toEqual(['a'])
  })
})

describe('§22 JSON 数组坏元素保留', () => {
  const text = JSON.stringify([{ id: 'a', v: 1 }, '错位项', { v: 9 }, { id: 'b', v: 2 }])

  it('坏元素入 issues 与 preservedItems，好记录照常归位', () => {
    const parsed = parseJsonArray(text, 'id')
    expect(parsed.valid).toBe(false)
    expect([...parsed.records.keys()]).toEqual(['a', 'b'])
    expect(parsed.order).toEqual(['a', 'b'])
    expect(parsed.issues).toEqual([
      { line: 2, code: 'not-object', raw: '"错位项"' },
      { line: 3, code: 'missing-id', raw: '{"v":9}' },
    ])
    expect(parsed.preservedItems).toEqual([
      { index: 1, raw: '"错位项"' },
      { index: 2, raw: '{"v":9}' },
    ])
    expect(parsed.preserved).toEqual(['"错位项"', '{"v":9}'])
  })

  it('序列化按原位顺序附回坏元素，好记录排在前', () => {
    const parsed = parseJsonArray(text, 'id')
    const serialized = serializeJsonArray(parsed.records, parsed.order, parsed.preservedItems)
    const out = JSON.parse(serialized) as unknown[]
    expect(out).toHaveLength(4)
    expect((out[0] as Record<string, unknown>).id).toBe('a')
    expect((out[1] as Record<string, unknown>).id).toBe('b')
    expect(out[2]).toBe('错位项')
    expect(out[3]).toEqual({ v: 9 })
  })

  it('JsonDocAdapter 数组根：坏元素标记 issues / preservedItems，写回原样附回', async () => {
    const port = new MemoryPort()
    const path = 'memo/review.json'
    const raw = JSON.stringify([{ key: 'note1', title: '好' }, '坏元素'])
    await port.write(path, utf8Encode(raw))

    const adapter = new JsonDocAdapter({
      id: 'bz-review',
      label: 'review',
      listFiles: async () => [{ id: 'review', path, label: 'review' }],
      resolvePath: async () => path,
    })
    const sets = await adapter.detect(port, '.obsidian')
    expect(sets).toHaveLength(1)
    const set = sets[0]!
    expect(set.valid).toBe(false)
    expect(set.issues).toHaveLength(1)
    expect(set.preservedItems).toHaveLength(1)

    // 写回：好记录 + 附回的坏元素都在，不静默丢坏元素
    const record = set.records.get('review')!
    const records = new Map([['review', record]])
    await adapter.write(port, set, records, set.order)
    const written = JSON.parse(utf8Decode(await port.read(path))) as unknown[]
    expect(written).toHaveLength(2)
    expect((written[0] as Record<string, unknown>).key).toBe('note1')
    expect(written[1]).toBe('坏元素')
    expect(ARRAY_ROOT_KEY).toBe('$items')
  })
})
