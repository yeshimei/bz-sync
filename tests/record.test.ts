import { describe, expect, it } from 'vitest'

import { canonical, hashRecord, mergeRecord, resolveRecord } from '../src/core/record'

describe('record merge', () => {
  it('canonicalizes key order', () => {
    expect(canonical({ b: 1, a: 2 })).toBe(canonical({ a: 2, b: 1 }))
    expect(hashRecord({ a: 1 })).toBe(hashRecord({ a: 1 }))
  })

  it('takes changed side when the other is untouched', () => {
    const base = { id: '1', note: 'a', amount: 10 }
    const local = { id: '1', note: 'b', amount: 10 }
    const remote = base
    expect(mergeRecord(base, local, remote).record.note).toBe('b')
  })

  it('merges different fields from both sides', () => {
    const base = { id: '1', note: 'a', amount: 10 }
    const local = { id: '1', note: 'b', amount: 10 }
    const remote = { id: '1', note: 'a', amount: 20 }
    const r = mergeRecord(base, local, remote)
    expect(r.conflicts).toEqual([])
    expect(r.record).toMatchObject({ note: 'b', amount: 20 })
  })

  it('conflicts when the same field differs', () => {
    const base = { id: '1', note: 'a' }
    const local = { id: '1', note: 'L' }
    const remote = { id: '1', note: 'R' }
    const r = mergeRecord(base, local, remote)
    expect(r.conflicts).toEqual(['note'])
    expect(r.record.note).toBe('L')
  })

  it('uses timestamp to settle same-field edits', () => {
    const base = { id: '1', note: 'a', updatedAt: '2026-01-01T00:00:00Z' }
    const local = { id: '1', note: 'L', updatedAt: '2026-01-02T00:00:00Z' }
    const remote = { id: '1', note: 'R', updatedAt: '2026-01-03T00:00:00Z' }
    const r = mergeRecord(base, local, remote, 'updatedAt')
    expect(r.conflicts).toEqual([])
    expect(r.record.note).toBe('R')
  })

  it('honors explicit field choices', () => {
    const base = { id: '1', note: 'a', amount: 10 }
    const local = { id: '1', note: 'L', amount: 11 }
    const remote = { id: '1', note: 'R', amount: 12 }
    const out = resolveRecord(base, local, remote, undefined, { note: 'remote', amount: 'local' })
    expect(out).toMatchObject({ note: 'R', amount: 11 })
  })

  it('§28 两边同时新增同一对象：先递归深合并，冲突叶子才上报', () => {
    const base = {}
    const local = { id: '1', cfg: { a: 1, note: 'L' } }
    const remote = { id: '1', cfg: { b: 2, note: 'R' } }
    const r = mergeRecord(base, local, remote)
    expect(r.conflicts).toEqual(['cfg'])
    expect(r.record.cfg).toMatchObject({ a: 1, b: 2, note: 'L' })
  })

  it('时间戳决胜落败侧记入 losers，供恢复中心 / 冲突记录回看', () => {
    const base = { id: '1', note: 'a', updatedAt: '2026-01-01T00:00:00Z' }
    const local = { id: '1', note: 'L', updatedAt: '2026-01-02T00:00:00Z' }
    const remote = { id: '1', note: 'R', updatedAt: '2026-01-03T00:00:00Z' }
    const r = mergeRecord(base, local, remote, 'updatedAt')
    expect(r.conflicts).toEqual([])
    expect(r.record.note).toBe('R')
    expect(r.losers).toBeDefined()
    const loser = r.losers!.find((l) => l.reason === 'timestamp')!
    expect(loser.winner).toBe('remote')
    expect(loser.local).toBe('L')
    expect(loser.remote).toBe('R')
  })
})
