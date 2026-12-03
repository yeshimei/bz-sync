import { describe, expect, it } from 'vitest'

import { diffLines, equalMapping } from '../src/core/diff'

const lines = (s: string): string[] => (s === '' ? [] : s.split('\n'))

describe('diffLines', () => {
  it('returns equal block for identical input', () => {
    const ops = diffLines(lines('a\nb'), lines('a\nb'))
    expect(ops).toHaveLength(1)
    expect(ops[0]!.type).toBe('equal')
  })

  it('detects delete', () => {
    const ops = diffLines(lines('a\nb\nc'), lines('a\nc'))
    expect(ops.map((o) => o.type)).toEqual(['equal', 'delete', 'equal'])
    const del = ops.find((o) => o.type === 'delete')!
    expect(del.aStart).toBe(1)
    expect(del.aEnd).toBe(2)
  })

  it('detects insert', () => {
    const ops = diffLines(lines('a\nc'), lines('a\nb\nc'))
    const ins = ops.find((o) => o.type === 'insert')!
    expect(ins.bStart).toBe(1)
    expect(ins.bEnd).toBe(2)
  })

  it('detects replace as delete + insert', () => {
    const ops = diffLines(lines('a\nb\nc'), lines('a\nx\nc'))
    expect(ops.map((o) => o.type)).toContain('delete')
    expect(ops.map((o) => o.type)).toContain('insert')
  })

  it('handles duplicates without losing lines', () => {
    const a = lines('x\na\nx\nb\nx')
    const b = lines('x\nb\nx')
    const ops = diffLines(a, b)
    const mappedA = ops.filter((o) => o.type !== 'insert').reduce((n, o) => n + (o.aEnd - o.aStart), 0)
    expect(mappedA).toBe(a.length)
  })

  it('builds equal mapping', () => {
    const map = equalMapping(lines('a\nb\nc'), lines('a\nc'))
    expect(map.get(0)).toBe(0)
    expect(map.get(2)).toBe(1)
    expect(map.has(1)).toBe(false)
  })
})
