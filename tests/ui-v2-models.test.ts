import { afterEach, describe, expect, it } from 'vitest'

import { setLocale, t } from '../src/i18n'
import { defaultSettings } from '../src/core/settings'
import type { EntitlementSnapshot } from '../src/license/entitlement'
import { planTotals } from '../src/license/plan'
import {
  DEFAULT_OPEN_GROUPS,
  navKeyForRoute,
  resolveCenterTarget,
  toggleGroupOpen,
} from '../src/ui/nav-model'
import { aboutBarBadge, buildLicView, formatFullDateTime, planCompareModel } from '../src/ui/lic-model'
import { buildSettingsSummaries, GROUP_ORDER } from '../src/ui/settings-summary'

function snap(partial: Partial<EntitlementSnapshot>): EntitlementSnapshot {
  return {
    tier: 'free',
    codePresent: false,
    masked: '',
    plan: '',
    patron: false,
    exp: 0,
    checkedAt: 0,
    offlineSince: 0,
    offlineBlocked: false,
    graceRemainingMs: 0,
    ...partial,
  }
}

afterEach(() => setLocale('zh'))

describe('ui-v2 navigation mapping', () => {
  it('maps legacy and new openCenter pages to 4 nav targets, records sub tabs and settings', () => {
    expect(resolveCenterTarget(undefined)).toEqual({ page: 'overview' })
    expect(resolveCenterTarget('')).toEqual({ page: 'overview' })
    expect(resolveCenterTarget('overview')).toEqual({ page: 'overview' })
    expect(resolveCenterTarget('devices')).toEqual({ page: 'devices' })
    expect(resolveCenterTarget('conflicts')).toEqual({ page: 'conflicts' })
    expect(resolveCenterTarget('versions')).toEqual({ page: 'records', recordsSub: 'versions' })
    expect(resolveCenterTarget('trash')).toEqual({ page: 'records', recordsSub: 'trash' })
    expect(resolveCenterTarget('ledger')).toEqual({ page: 'records', recordsSub: 'ledger' })
    expect(resolveCenterTarget('records')).toEqual({ page: 'records' })
    expect(resolveCenterTarget('settings')).toEqual({ page: 'settings' })
    expect(resolveCenterTarget('license')).toEqual({ page: 'settings', openGroup: 'licGrp' })
    expect(resolveCenterTarget('about')).toEqual({ page: 'settings' })
    expect(resolveCenterTarget('not-a-page')).toEqual({ page: 'overview' })
  })

  it('maps routes back to the 4-item segmented nav highlight (settings lights gear, not seg)', () => {
    expect(navKeyForRoute(resolveCenterTarget('overview'))).toBe('overview')
    expect(navKeyForRoute(resolveCenterTarget('devices'))).toBe('devices')
    expect(navKeyForRoute(resolveCenterTarget('conflicts'))).toBe('conflicts')
    expect(navKeyForRoute(resolveCenterTarget('versions'))).toBe('records')
    expect(navKeyForRoute(resolveCenterTarget('settings'))).toBeNull()
  })

  it('defaults all settings fold groups to collapsed and toggles membership immutably', () => {
    expect(DEFAULT_OPEN_GROUPS).toEqual([])
    const one = toggleGroupOpen(DEFAULT_OPEN_GROUPS, 'licGrp')
    expect(one).toEqual(['licGrp'])
    expect(DEFAULT_OPEN_GROUPS).toEqual([])
    expect(toggleGroupOpen(one, 'licGrp')).toEqual([])
  })
})

describe('ui-v2 licGrp reader model', () => {
  it('formats timestamps as YYYY-MM-DD HH:mm', () => {
    expect(formatFullDateTime(new Date(2026, 11, 31, 9, 5).getTime())).toBe('2026-12-31 09:05')
  })

  it('free state has no last-check row, 3 rows, editable code input and Pro upsell row', () => {
    setLocale('zh')
    const v = buildLicView(snap({}), { relicense: false }, t)
    expect(v.paid).toBe(false)
    expect(v.hasCode).toBe(false)
    expect(v.showLastCheck).toBe(false)
    expect(v.showProUpsell).toBe(true)
    expect(v.readonly).toBe(false)
    expect(v.rowCount).toBe(3)
    expect(v.tierText).toBe('基础版')
  })

  it('activated pro state is readonly with last-check and reactivate/deactivate (3 rows, no upsell)', () => {
    setLocale('zh')
    const v = buildLicView(
      snap({ tier: 'pro', codePresent: true, masked: 'BZS2.••••4F9K', checkedAt: new Date(2026, 11, 31, 9, 58).getTime() }),
      { relicense: false },
      t,
    )
    expect(v.paid).toBe(true)
    expect(v.readonly).toBe(true)
    expect(v.tierText).toBe('高级版已激活 · 永久有效')
    expect(v.checkTimeText).toBe('成功于 2026-12-31 09:58')
    expect(v.showClearBtn).toBe(true)
    expect(v.codeActionLabel).toBe('重新激活')
    expect(v.codeActionKind).toBe('relicense')
    expect(v.showProUpsell).toBe(false)
    expect(v.rowCount).toBe(3)
  })

  it('relicense toggles pro input to editable activate mode and keeps clear button when key present', () => {
    const v = buildLicView(snap({ tier: 'pro', codePresent: true, masked: 'BZS2.••••4F9K' }), { relicense: true }, t)
    expect(v.readonly).toBe(false)
    expect(v.codeActionKind).toBe('activate')
    expect(v.codeActionLabel).toBe('激活')
    expect(v.showClearBtn).toBe(true)
    expect(v.inputValue).toBe('')
    expect(v.rowCount).toBe(3)
  })

  it('patron state includes patron name and sponsor segment in tierText and patron aboutBar badge', () => {
    setLocale('zh')
    const exp = new Date(2027, 0, 15, 12, 0).getTime()
    const v = buildLicView(
      snap({ tier: 'patron', patron: true, name: '青柠薄荷', exp, codePresent: true }),
      { relicense: false },
      t,
    )
    expect(v.patron).toBe(true)
    expect(v.tierText).toBe('高级版已激活（青柠薄荷） · 赞助人 · 有效期到 2027-01-15')
    const badge = aboutBarBadge(v, t)
    expect(badge).toEqual({ label: '青柠薄荷', tone: 'accent', withSeal: true })
  })

  it('trial active, expired, trial-expired, revoked, offlineBlocked and limit states follow reader sentences', () => {
    setLocale('zh')
    const now = new Date(2026, 11, 31, 12, 0).getTime()
    const trial = buildLicView(snap({ tier: 'pro', plan: 'trial', exp: now + 6 * 86400_000 + 3600_000, codePresent: true }), { relicense: false }, t, now)
    expect(trial.trial).toBe(true)
    expect(trial.paid).toBe(true)
    expect(trial.tierText).toBe('试用版已激活 · 剩余 6 天 · 需保持最新版')

    const expired = buildLicView(snap({ tier: 'expired', codePresent: true, exp: new Date(2026, 11, 20).getTime() }), { relicense: false }, t, now)
    expect(expired.tierText).toBe('激活码已于 2026-12-20 过期。')
    expect(expired.rowCount).toBe(4)

    const texp = buildLicView(snap({ tier: 'expired', plan: 'trial', codePresent: true, exp: new Date(2026, 11, 20).getTime() }), { relicense: false }, t, now)
    expect(texp.tierText).toBe('试用已结束（2026-12-20），高级功能已关闭。')

    const revoked = buildLicView(snap({ tier: 'revoked', codePresent: true, id: 'K-88' }), { relicense: false }, t, now)
    expect(revoked.revoked).toBe(true)
    expect(revoked.tierText).toBe('这枚激活码已被停用（K-88），高级功能已关闭。')
    expect(revoked.rowCount).toBe(4)

    const offlineGrace = buildLicView(snap({ tier: 'free', codePresent: true, offlineBlocked: true }), { relicense: false }, t, now)
    expect(offlineGrace.tierText).toBe('离线时间已超过宽限，请联网核对一次后再使用高级功能。')
    expect(offlineGrace.paid).toBe(false)

    const limit = buildLicView(snap({ tier: 'free', codePresent: true }), { relicense: false, limitReached: true, maxDevices: 3 }, t, now)
    expect(limit.tierText).toBe('这台设备的激活名额已满（上限 3 台）。请先在旧设备上清除授权，或联系作者。')
    expect(limit.rowCount).toBe(4)
  })

  it('checkFail offline/source text and retry/checking labels switch correctly', () => {
    setLocale('zh')
    const base = snap({ tier: 'revoked', codePresent: true, checkedAt: new Date(2026, 11, 31, 9, 58).getTime() })
    const off = buildLicView(base, { relicense: false, checkFail: 'offline' }, t)
    expect(off.checkFailText).toBe('这次没连上网')
    expect(off.checkButtonLabel).toBe('重试')
    const src = buildLicView(base, { relicense: false, checkFail: 'source' }, t)
    expect(src.checkFailText).toBe('下载源暂时不可达')
    const chk = buildLicView(base, { relicense: false, checking: true }, t)
    expect(chk.statusOverride).toBe('正在核对授权…')

    setLocale('en')
    expect(buildLicView(base, { relicense: false, checkFail: 'offline' }, t).checkFailText).toBe('This device is offline')
  })
})

describe('ui-v2 plan compare and settings summaries', () => {
  it('renders 8 groups with 41 PLAN_TABLE rows, quota notes and 36/41 totals', () => {
    setLocale('zh')
    const m = planCompareModel(t)
    expect(m.groups.map((g) => g.title)).toEqual(['同步', '配对', '冲突处理', '版本与恢复', '数据', '存储与远端', '同步范围', '界面与授权'])
    expect(m.rows.length).toBe(41)
    expect(m.groups.map((g) => g.rows.length)).toEqual([6, 5, 6, 4, 4, 5, 9, 2])
    const devices = m.rows.find((r) => r.key === 'devices')
    expect(devices?.freeCell).toBe('part')
    expect(devices?.note).toBe('3 台 / 不限')
    const history = m.rows.find((r) => r.key === 'history')
    expect(history?.note).toBe('7 天 / 不限')
    const backup = m.rows.find((r) => r.key === 'backup')
    expect(backup?.note).toBe('手动保留 3 份 / 同步前自动，轮换 20 份')
    const storage = m.rows.find((r) => r.key === 'storageDirect')
    expect(storage?.freeCell).toBe('part')
    expect(storage?.note).toBe('1 个 / 不限')
    // 下放后 P2P / 智能合并 / 诊断导出 / 灵动岛两边都是 ✓
    for (const key of ['p2p', 'merge', 'diagnostics', 'island']) {
      const row = m.rows.find((r) => r.key === key)
      expect(row?.freeCell).toBe('yes')
      expect(row?.proCell).toBe('yes')
    }
    expect(m.totals).toEqual(planTotals())
    expect(m.totals).toEqual({ free: 36, pro: 41 })

    setLocale('en')
    const en = planCompareModel(t)
    expect(en.rows.find((r) => r.key === 'devices')?.note).toBe('3 devices / Unlimited')
    expect(en.rows.find((r) => r.key === 'history')?.note).toBe('7 days / Unlimited')
    expect(en.rows.find((r) => r.key === 'backup')?.note).toBe('Manual, keep 3 / Auto before sync, rotate 20')
    expect(en.rows.find((r) => r.key === 'storageDirect')?.note).toBe('1 / Unlimited')
    expect(en.rows.find((r) => r.key === 'adapters')?.title).toContain('Data-level merge')
  })

  it('builds current-value summaries and row counts for all 10 settings groups', () => {
    const s = defaultSettings()
    s.deviceName = 'My Laptop'
    s.maxFileMB = 200
    const items = buildSettingsSummaries(s, {
      storagesCount: 2,
      hubConfigured: true,
      hubConnected: true,
      versionCount: 42,
      patronLabel: null,
      uiLangLabel: '中文',
      isMobile: false,
      hasUpdate: true,
    })
    expect(items.map((i) => i.id)).toEqual(GROUP_ORDER)
    expect(items).toHaveLength(9)
    for (const it of items) {
      expect(it.summary.length).toBeGreaterThan(0)
      expect(it.count).toBeGreaterThan(0)
    }
    expect(items.find((i) => i.id === 'localGrp')?.summary).toContain('My Laptop')
    expect(items.find((i) => i.id === 'scopeGrp')?.summary).toContain('200')
    expect(items.find((i) => i.id === 'storageGrp')?.summary).toContain('2')
    expect(items.find((i) => i.id === 'hubGrp')?.summary.length).toBeGreaterThan(4)
    expect(items.find((i) => i.id === 'dataGrp')?.summary).toContain(String(s.backupKeep))
    expect((items as Array<{ id: string }>).some((i) => i.id === 'keyGrp')).toBe(false)

    const mobile = buildSettingsSummaries(s, {
      storagesCount: 0,
      hubConfigured: false,
      hubConnected: false,
      versionCount: 0,
      patronLabel: null,
      uiLangLabel: '中文',
      isMobile: true,
      hasUpdate: false,
    })
    expect((mobile as Array<{ id: string }>).some((i) => i.id === 'keyGrp')).toBe(false)
  })
})
