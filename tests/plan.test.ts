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
    expect(FREE_QUOTA.trashDays).toBe(7)
    expect(FREE_QUOTA.storageMax).toBe(1)
    expect(FREE_QUOTA.backupKeepFree).toBe(3)
    expect(FREE_QUOTA.backupKeepPro).toBe(20)
  })

  it('下放后基础版包含全部能力，只在 5 项上有额度', () => {
    const locked = PLAN_TABLE.filter((row) => row.free === 'no').map((row) => row.key)
    expect(locked).toEqual([])
    const part = PLAN_TABLE.filter((row) => row.free === 'part').map((row) => row.key)
    expect(part).toEqual(['devices', 'history', 'trash', 'backup', 'storageDirect'])
    const totals = planTotals()
    expect(totals.free).toBe(36)
    expect(totals.pro).toBe(41)
    expect(PLAN_TABLE.length).toBe(41)
  })

  it('对照表不含已删除的快捷键与换机解绑行', () => {
    const keys = PLAN_TABLE.map((row) => row.key)
    expect(keys).not.toContain('transfer')
    expect(keys).not.toContain('hotkey')
  })

  it('freeIncludes 只认 yes / part', () => {
    expect(freeIncludes('lan')).toBe(true)
    expect(freeIncludes('p2p')).toBe(true)
    expect(freeIncludes('merge')).toBe(true)
    expect(freeIncludes('devices')).toBe(true)
    expect(freeIncludes('missing')).toBe(false)
  })
})
