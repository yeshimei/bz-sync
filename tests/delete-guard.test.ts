import { describe, expect, it } from 'vitest'

import { checkDeleteGuard } from '../src/core/delete-guard'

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
})
