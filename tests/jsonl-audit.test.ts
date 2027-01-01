import { describe, expect, it } from 'vitest'

import { parseJsonl, parseJsonArray, serializeJsonl, serializeJsonArray } from '../src/core/adapters/jsonl'

describe('JSONL 解析容错（§22）', () => {
  it('干净文件：记录与顺序照常归位', () => {
    const rows = [
      JSON.stringify({ id: 'a', note: '甲' }),
      JSON.stringify({ id: 'b', note: '乙' }),
    ].join('\n') + '\n'
    const parsed = parseJsonl(rows, 'id')
    expect(parsed.valid).toBe(true)
    expect(parsed.error).toBeUndefined()
    expect([...parsed.records.keys()]).toEqual(['a', 'b'])
    expect(parsed.preserved).toEqual([])
    expect(serializeJsonl(parsed.records, parsed.order)).toBe(rows)
  })

  it('坏 JSON 行跳过，其余记录保留，不让一坏行拖垮整文件', () => {
    const rows = [
      JSON.stringify({ id: 'a', note: '甲' }),
      '{不是合法 JSON',
      JSON.stringify({ id: 'b', note: '乙' }),
    ].join('\n') + '\n'
    const parsed = parseJsonl(rows, 'id')
    expect(parsed.valid).toBe(false)
    expect(parsed.error).toBe('bad-json-line-2')
    expect([...parsed.records.keys()]).toEqual(['a', 'b'])
    expect(parsed.issues).toHaveLength(1)
    expect(parsed.issues[0]!.code).toBe('bad-json')
    expect(parsed.issues[0]!.line).toBe(2)
    // 坏行原文保留，写回时不丢
    expect(parsed.preserved).toEqual(['{不是合法 JSON'])
  })

  it('非对象行 / 缺身份字段行分别归类跳过', () => {
    const rows = [
      JSON.stringify({ id: 'a', note: '甲' }),
      '[1,2,3]',
      JSON.stringify({ note: '没有 id' }),
      JSON.stringify({ id: 'c', note: '丙' }),
    ].join('\n') + '\n'
    const parsed = parseJsonl(rows, 'id')
    expect(parsed.valid).toBe(false)
    expect([...parsed.records.keys()]).toEqual(['a', 'c'])
    const codes = parsed.issues.map((i) => i.code)
    expect(codes).toEqual(['not-object', 'missing-id'])
    expect(parsed.preserved).toHaveLength(2)
  })

  it('写回时保留被跳过的原始行，不静默丢数据', () => {
    const rows = [
      JSON.stringify({ id: 'a', note: '甲' }),
      '// 手工备注行',
    ].join('\n') + '\n'
    const parsed = parseJsonl(rows, 'id')
    const text = serializeJsonl(parsed.records, parsed.order, parsed.preserved)
    expect(text).toContain('"id":"a"')
    expect(text).toContain('// 手工备注行')
  })

  it('整份文件坏 JSON：只读标记，不产出记录', () => {
    const parsed = parseJsonArray('{not an array', 'id')
    expect(parsed.valid).toBe(false)
    expect(parsed.error).toBe('bad-json')
    expect(parsed.records.size).toBe(0)
  })

  it('JSON 数组：坏条目跳过，好条目保留；非数组整文件标记', () => {
    const parsed = parseJsonArray(
      JSON.stringify([{ id: 'a', v: 1 }, '错位项', { v: 9 }, { id: 'b', v: 2 }]),
      'id',
    )
    expect(parsed.valid).toBe(false)
    expect([...parsed.records.keys()]).toEqual(['a', 'b'])
    expect(parsed.issues.map((i) => i.code)).toEqual(['not-object', 'missing-id'])

    const notArray = parseJsonArray(JSON.stringify({ id: 'x' }), 'id')
    expect(notArray.valid).toBe(false)
    expect(notArray.issues[0]!.code).toBe('not-array')

    const serialized = serializeJsonArray(parsed.records, parsed.order)
    expect(JSON.parse(serialized)).toHaveLength(2)
  })
})
