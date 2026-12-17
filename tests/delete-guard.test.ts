import { describe, expect, it } from 'vitest'

import {
  checkDeleteGuard,
  checkLocalDeleteGuard,
  countUndeletedFiles,
  pairMovedPaths,
} from '../src/core/delete-guard'

describe('delete guard', () => {
  it('allows small deletions', () => {
    expect(checkDeleteGuard({ deletes: 2, localFiles: 100 }).blocked).toBe(false)
  })

  it('blocks a bulk delete above the ratio', () => {
    const result = checkDeleteGuard({ deletes: 40, localFiles: 100 })
    expect(result.blocked).toBe(true)
    expect(Math.round(result.ratio)).toBe(40)
  })

  it('respects the minimum count and the off switch', () => {
    expect(checkDeleteGuard({ deletes: 3, localFiles: 4 }).blocked).toBe(false)
    expect(checkDeleteGuard({ deletes: 100, localFiles: 100, percent: 0 }).blocked).toBe(false)
  })

  it('uses undeleted (non-tombstone) files as the denominator helper', () => {
    expect(
      countUndeletedFiles({
        'a.md': { hash: 'h1', size: 1, mtime: 1 },
        'b.md': { hash: 'h2', size: 2, mtime: 2 },
        'gone.md': { hash: '', size: 0, mtime: 3, deleted: true },
      }),
    ).toBe(2)
    expect(countUndeletedFiles({ 'gone.md': { hash: '', size: 0, mtime: 1, deleted: true } })).toBe(0)
  })

  it('remote guard boundary: exact percent and minimum trigger, 0 disables', () => {
    expect(checkDeleteGuard({ deletes: 4, localFiles: 5, percent: 80, min: 5 }).blocked).toBe(false)
    expect(checkDeleteGuard({ deletes: 5, localFiles: 5, percent: 80, min: 5 }).blocked).toBe(true)
    expect(checkDeleteGuard({ deletes: 30, localFiles: 100 }).blocked).toBe(true)
    expect(checkDeleteGuard({ deletes: 29, localFiles: 100 }).blocked).toBe(false)
    expect(checkDeleteGuard({ deletes: 100, localFiles: 100, percent: 0, min: 1 }).blocked).toBe(false)
  })

  it('local guard threshold: >20 always blocks; otherwise >=10 and >5% (strict) blocks', () => {
    expect(checkLocalDeleteGuard({ deletes: 9, total: 100 }).blocked).toBe(false)
    expect(checkLocalDeleteGuard({ deletes: 10, total: 200 }).blocked).toBe(false)
    expect(checkLocalDeleteGuard({ deletes: 10, total: 199 }).blocked).toBe(true)
    expect(checkLocalDeleteGuard({ deletes: 20, total: 500 }).blocked).toBe(false)
    expect(checkLocalDeleteGuard({ deletes: 20, total: 100 }).blocked).toBe(true)
    expect(checkLocalDeleteGuard({ deletes: 21, total: 420 }).blocked).toBe(true)
    expect(checkLocalDeleteGuard({ deletes: 21, total: 1000 }).blocked).toBe(true)
    expect(checkLocalDeleteGuard({ deletes: 100, total: 1000 }).blocked).toBe(true)
    expect(checkLocalDeleteGuard({ deletes: 0, total: 0 }).blocked).toBe(false)
  })

  it('pairs same-hash old tombstones with new paths one-to-one so renames are not counted as deletions', () => {
    const result = pairMovedPaths(
      [
        { path: 'old.md', hash: 'h1' },
        { path: 'other.md', hash: 'h2' },
        { path: 'dup-old.md', hash: 'h1' },
        { path: 'empty.md', hash: '' },
      ],
      [
        { path: 'new.md', hash: 'h1' },
        { path: 'new2.md', hash: 'h2' },
      ],
    )
    expect(result.moved).toEqual([
      { from: 'old.md', to: 'new.md', hash: 'h1' },
      { from: 'other.md', to: 'new2.md', hash: 'h2' },
    ])
    expect(result.remainingDeletes).toEqual([
      { path: 'dup-old.md', hash: 'h1' },
      { path: 'empty.md', hash: '' },
    ])
  })

  it('leaves all deletions remaining when no new path shares the content hash', () => {
    const deleted = [{ path: 'a.md', hash: 'ha' }]
    const result = pairMovedPaths(deleted, [{ path: 'b.md', hash: 'hb' }])
    expect(result.moved).toEqual([])
    expect(result.remainingDeletes).toEqual(deleted)
  })
})
