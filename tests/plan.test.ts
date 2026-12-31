import { describe, expect, it } from 'vitest'

import { FREE_QUOTA, PLAN_GROUPS, PLAN_TABLE, freeIncludes, planTotals } from '../src/license/plan'

describe('功能对照表', () => {
  it('行键唯一', () => {
    const keys = PLAN_TABLE.map((row) => row.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('每行都归到某个分组，分组不重复收录', () => {
    const grouped = PLAN_GROUPS.flatMap((g) => g.rows)
    for (const row of PLAN_TABLE) expect(grouped).toContain(row.key)
    expect(new Set(grouped).size).toBe(grouped.length)
  })

  it('免费档有的，高级版一定有', () => {
    for (const row of PLAN_TABLE) {
      if (row.free === 'yes') expect(row.pro).toBe('yes')
    }
  })

  it('合计按列数 yes，part 两边都不算', () => {
    const totals = planTotals()
    expect(totals.free).toBe(PLAN_TABLE.filter((r) => r.free === 'yes').length)
    expect(totals.pro).toBe(PLAN_TABLE.filter((r) => r.pro === 'yes').length)
    expect(totals.pro).toBeGreaterThanOrEqual(totals.free)
  })

  it('受限项都带额度说明', () => {
    for (const row of PLAN_TABLE) {
      if (row.free === 'part') {
        expect(row.freeNote).toBeTruthy()
        expect(row.pro).toBe('yes')
      }
    }
  })

  it('免费额度常量与契约一致', () => {
    expect(FREE_QUOTA.devices).toBe(3)
    expect(FREE_QUOTA.historyDays).toBe(7)
    expect(FREE_QUOTA.historyCount).toBe(100)
    expect(FREE_QUOTA.trashDays).toBe(7)
  })

  it('freeIncludes 只认 yes / part', () => {
    expect(freeIncludes('lan')).toBe(true)
    expect(freeIncludes('p2p')).toBe(false)
    expect(freeIncludes('devices')).toBe(true)
    expect(freeIncludes('missing')).toBe(false)
  })
})
