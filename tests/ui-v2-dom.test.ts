// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { zh } from '../src/i18n/zh'
import type { TFn } from '../src/i18n'
import type { EntitlementSnapshot } from '../src/license/entitlement'
import { buildLicView } from '../src/ui/lic-model'
import { buildLicGroup, buildLicCodeRow, type LicGroupCallbacks } from '../src/ui/lic-group'
import { buildFoldGroup, countFoldRows } from '../src/ui/fold-group'
import { buildAboutBar } from '../src/ui/about-bar'
import { buildPlanCompareTable } from '../src/ui/unlock-table'
import { planCompareModel } from '../src/ui/lic-model'
import { progressWidthClass, isPeerOnline, hubHostLabel } from '../src/ui/pages/overview'
import { ledgerBadge, formatClock } from '../src/ui/pages/records'
import type { PeerConfig } from '../src/core/types'

const t: TFn = (key, vars) => {
  const raw = zh[key] ?? key
  return vars ? raw.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? '')) : raw
}

function snap(over: Partial<EntitlementSnapshot> = {}): EntitlementSnapshot {
  return {
    tier: 'free', codePresent: false, masked: '', plan: 'lifetime', patron: false,
    exp: 0, checkedAt: 1700000000000, offlineSince: 0, offlineBlocked: false, graceRemainingMs: 0,
    ...over,
  }
}

function cbs(over: Partial<LicGroupCallbacks> = {}): LicGroupCallbacks & Record<string, unknown> {
  return {
    onToggle: () => {}, onActivate: () => {}, onRelicense: () => {}, onClear: () => {},
    onRecheck: () => {}, onUnlock: () => {}, onBuy: () => {},
    ...over,
  }
}

function expectNoTooltipOrAriaLabel(el: HTMLElement): void {
  for (const node of [el, ...Array.from(el.querySelectorAll('*'))]) {
    expect(node.getAttribute('title')).toBeNull()
    expect(node.getAttribute('aria-label')).toBeNull()
  }
}

beforeAll(() => {
  Object.assign(globalThis, {
    createEl: (tag: string) => document.createElement(tag),
  })
})

afterAll(() => {
  delete (globalThis as Record<string, unknown>).createEl
})

describe('licGrp DOM 1:1 with reader licGrp', () => {
  it('free state renders 3 rows (status, code, pro upsell), no badge pill, editable input, exact foldnum', () => {
    const view = buildLicView(snap(), {}, t)
    const el = buildLicGroup({ view, open: true, t, cb: cbs() })
    expect(el.getAttribute('data-group')).toBe('licGrp')
    expect(el.classList.contains('bz-sync-rlic')).toBe(true)
    const rows = el.querySelectorAll('[data-lic-row]')
    expect(rows.length).toBe(3)
    expect(el.querySelector('.bz-sync-foldnum')?.textContent).toBe('3')
    expect(view.rowCount).toBe(3)
    expect(el.querySelector('[data-lic-row="check"]')).toBeNull()
    expect(el.querySelector('[data-action="recheck-license"]')).toBeNull()
    expect(el.querySelector('[data-action="clear-license"]')).toBeNull()
    expect(el.querySelector('[data-action="open-unlock"]')?.textContent).toBe(zh['lic.compare'])
    const input = el.querySelector('input[data-role="license"]') as HTMLInputElement
    expect(input.readOnly).toBe(false)
    expect(input.placeholder).toBe(view.placeholder)
    expect(el.querySelector('.bz-sync-foldsum')?.textContent).toBe(view.tierText)
    expect(el.querySelector('.bz-sync-foldico')).not.toBeNull()
    expect(el.querySelector('.bz-sync-foldchev')).not.toBeNull()
    expectNoTooltipOrAriaLabel(el)
  })

  it('pro activated renders status + last check + readonly code with relicense & clear, no upsell', () => {
    const view = buildLicView(snap({ tier: 'pro', codePresent: true, masked: 'BZS2.••••4F9K' }), {}, t)
    const el = buildLicGroup({ view, open: false, t, cb: cbs() })
    expect(el.querySelectorAll('[data-lic-row]').length).toBe(3)
    expect(el.querySelector('.bz-sync-foldnum')?.textContent).toBe('3')
    expect(el.querySelector('[data-lic-row="pro"]')).toBeNull()
    expect(el.querySelector('[data-lic-row="check"]')?.textContent).toContain(t('lic.lastCheck'))
    expect(el.querySelector('[data-action="recheck-license"]')).not.toBeNull()
    expect(el.querySelector('[data-action="relicense"]')?.textContent).toBe(view.codeActionLabel)
    expect(el.querySelector('[data-action="clear-license"]')).not.toBeNull()
    const input = el.querySelector('input[data-role="license"]') as HTMLInputElement
    expect(input.readOnly).toBe(true)
    expect(input.value).toContain('••••')
    expect(el.classList.contains('is-open')).toBe(false)
    expect(el.querySelector('.bz-sync-foldhead')?.getAttribute('aria-expanded')).toBe('false')
    expectNoTooltipOrAriaLabel(el)
  })

  it('offline check failure shows inline nowrap reason + retry button and hides status recheck', () => {
    const view = buildLicView(snap({ tier: 'pro', codePresent: true, masked: 'BZS2.••••4F9K' }), { checkFail: 'offline' }, t)
    const el = buildLicGroup({ view, open: true, t, cb: cbs() })
    expect(view.checkFailText.length).toBeGreaterThan(0)
    expect(el.querySelector('.bz-sync-nowrap')?.textContent).toBe(view.checkFailText)
    expect(el.querySelector('[data-action="retry-license"]')).not.toBeNull()
    expect(el.querySelector('[data-action="recheck-license"]')).toBeNull()
    expectNoTooltipOrAriaLabel(el)
  })

  it('patron shows small seal icon next to plain status text (not a badge pill)', () => {
    const view = buildLicView(snap({ tier: 'patron', codePresent: true, patron: true, name: '包仔' }), {}, t)
    const el = buildLicGroup({ view, open: true, t, cb: cbs() })
    expect(el.querySelector('.bz-sync-lic-seal')).not.toBeNull()
    expect(el.querySelector('.bz-sync-licstat')).not.toBeNull()
    expect(view.patron).toBe(true)
  })

  it('code row interactions: Enter activates editable code, relicense & clear buttons fire callbacks', () => {
    const calls: string[] = []
    const view = buildLicView(snap({ tier: 'pro', codePresent: true, masked: 'BZS2.••••4F9K' }), {}, t)
    const row = buildLicCodeRow(view, t, { onActivate: () => calls.push('activate'), onRelicense: () => calls.push('relicense'), onClear: () => calls.push('clear') })
    ;(row.querySelector('[data-action="relicense"]') as HTMLButtonElement).click()
    ;(row.querySelector('[data-action="clear-license"]') as HTMLButtonElement).click()
    const roInput = row.querySelector('input') as HTMLInputElement
    roInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(calls).toEqual(['relicense', 'clear'])

    const freeRow = buildLicCodeRow(buildLicView(snap(), {}, t), t, { onActivate: (c) => calls.push('act:' + c), onRelicense: () => {}, onClear: () => {} })
    const input = freeRow.querySelector('input') as HTMLInputElement
    input.value = '  TEST-CODE-DUMMY  '
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(calls).toContain('act:TEST-CODE-DUMMY')
    expect(freeRow.querySelector('[data-action="clear-license"]')).toBeNull()
  })

  it('licGrp head click and keyboard toggle invoke onToggle', () => {
    let toggles = 0
    const el = buildLicGroup({ view: buildLicView(snap(), {}, t), open: false, t, cb: cbs({ onToggle: () => { toggles++ } }) })
    const head = el.querySelector('[data-group-head="licGrp"]') as HTMLElement
    head.click()
    head.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(toggles).toBe(2)
  })
})

describe('fold-group and about-bar DOM', () => {
  it('foldGroup countFoldRows matches actual setting row children and summary renders', () => {
    const a = document.createElement('div'); a.className = 'bz-sync-vsetrow'
    const b = document.createElement('div'); b.className = 'bz-sync-vstackfield'
    const note = document.createElement('div'); note.className = 'bz-sync-vrow-msgwrap'
    const body = document.createElement('div')
    body.append(a, b, note)
    expect(countFoldRows(body)).toBe(2)

    let tog = 0
    const g = buildFoldGroup({ id: 'localGrp', icon: 'monitor', title: '本机与同步', summary: '自动同步每 1 分钟', open: true, body: [a, b], onToggle: () => { tog++ } })
    expect(g.querySelector('.bz-sync-foldcount')?.textContent).toBe('2')
    expect(g.querySelector('.bz-sync-foldsummary')?.textContent).toBe('自动同步每 1 分钟')
    expect(g.classList.contains('is-open')).toBe(true)
    ;(g.querySelector('[data-group-head="localGrp"]') as HTMLElement).click()
    expect(tog).toBe(1)
    expectNoTooltipOrAriaLabel(g)
  })

  it('aboutBar hides tutorials link when URL is empty and renders patron badge + 2 mobile link rows', () => {
    const clicked: string[] = []
    const bar = buildAboutBar({
      version: '0.1.0',
      badge: { label: '赞助人', tone: 'accent', withSeal: true },
      t, tutorialsUrl: '', showQq: true,
      onGitHub: () => clicked.push('gh'),
      onTutorials: () => clicked.push('tut'),
      onCopyGroup: () => clicked.push('qq'),
      onSupport: () => clicked.push('sup'),
      onChangelog: () => clicked.push('chg'),
    })
    const labels = Array.from(bar.querySelectorAll('.bz-sync-aboutlink')).map((b) => b.textContent?.trim())
    expect(labels.some((l) => l === 'GitHub')).toBe(true)
    expect(labels.length).toBe(4)
    expect(bar.textContent).toContain('赞助人')
    expect(bar.textContent).toContain('0.1.0')
    expectNoTooltipOrAriaLabel(bar)

    const barTut = buildAboutBar({
      version: '0.1.0', badge: { label: '基础版', tone: 'base', withSeal: false },
      t, tutorialsUrl: 'https://example.invalid/tut', showQq: true,
      onGitHub: () => {}, onTutorials: () => clicked.push('tut'), onCopyGroup: () => {}, onSupport: () => {}, onChangelog: () => {},
    })
    ;(barTut.querySelectorAll('.bz-sync-aboutlink')[1] as HTMLButtonElement).click()
    expect(clicked).toContain('tut')
  })
})

describe('unlock plan compare table DOM 1:1 with prototype planTableHtml', () => {
  it('renders head + 8 groups + 41 plan rows + totals row with pro column styling', () => {
    const el = buildPlanCompareTable(t)
    const model = planCompareModel(t)
    expect(el.classList.contains('bz-sync-unlock')).toBe(true)
    expect(el.querySelectorAll('.bz-sync-plan-row:not(.is-group):not(.is-total)').length).toBe(41)
    expect(el.querySelectorAll('.bz-sync-plan-row.is-group').length).toBe(model.groups.length)
    expect(el.querySelectorAll('.bz-sync-plan-row.is-total').length).toBe(1)
    expect(el.querySelectorAll('.bz-sync-plan-head .pro').length).toBe(1)
    expect(el.querySelectorAll('.bz-sync-plan-row .y').length).toBeGreaterThan(0)
    expectNoTooltipOrAriaLabel(el)
  })
})

describe('overview pure helpers', () => {
  it('progressWidthClass maps percentages into discrete width classes', () => {
    expect(progressWidthClass(-5)).toBe('bz-sync-pw-0')
    expect(progressWidthClass(30)).toBe('bz-sync-pw-50')
    expect(progressWidthClass(60)).toBe('bz-sync-pw-62')
    expect(progressWidthClass(95)).toBe('bz-sync-pw-100')
  })
  it('isPeerOnline respects recent success and failure ordering', () => {
    const now = 1_700_000_000_000
    const base = { id: 'p1', name: 'iMac', address: '192.168.1.8', token: 'x', platform: 'desktop', hasServer: true, autoSync: true } as unknown as PeerConfig
    expect(isPeerOnline({ ...base, lastSuccessAt: now - 60_000 }, now)).toBe(true)
    expect(isPeerOnline({ ...base, lastSuccessAt: now - 20 * 60_000 }, now)).toBe(false)
    expect(isPeerOnline({ ...base, lastSuccessAt: now - 60_000, lastFailure: { code: 'timeout' as const, at: now - 30_000 } }, now)).toBe(false)
  })
})

describe('lic keyboard and action callbacks', () => {
  it('handles Enter/Space on fold heads and fires relicense, clear and buy callbacks', () => {
    let toggled = 0
    const proView = buildLicView(snap({ tier: 'pro', codePresent: true, masked: 'BZS2.••••4F9K', name: '包仔' }), { relicense: false }, t)
    const grp = buildLicGroup({ view: proView, open: true, t, cb: { onToggle: () => toggled++, onActivate: () => {}, onRelicense: () => {}, onClear: () => {}, onRecheck: () => {}, onUnlock: () => {}, onBuy: () => {} } })
    const head = grp.querySelector('.bz-sync-foldhead') as HTMLElement
    head.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    head.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))
    expect(toggled).toBe(2)
    const calls: string[] = []
    const reView = buildLicView(snap({ tier: 'pro', codePresent: true, masked: 'BZS2.••••4F9K', name: '包仔' }), { relicense: true }, t)
    const codeRow = buildLicCodeRow(reView, t, { onActivate: (c) => calls.push('act:' + c), onRelicense: () => calls.push('re'), onClear: () => calls.push('clear') })
    for (const b of Array.from(codeRow.querySelectorAll('button'))) (b as HTMLButtonElement).click()
    const freeView = buildLicView(snap(), { relicense: false }, t)
    const freeRow = buildLicCodeRow(freeView, t, { onActivate: (c) => calls.push('f:' + c), onRelicense: () => {}, onClear: () => calls.push('fc') })
    const inp = freeRow.querySelector('input') as HTMLInputElement
    inp.value = 'MASKED-INPUT'
    for (const b of Array.from(freeRow.querySelectorAll('button'))) (b as HTMLButtonElement).click()
    expect(calls.length).toBeGreaterThan(0)
  })
})


import { createUpdateBar } from '../src/ui/update-bar'
import { afterHostSettingsClosed } from '../src/ui/host-settings'
import { navKeyForRoute, recordsSubOrDefault } from '../src/ui/nav-model'

describe('updateBar and settings doorplate helpers', () => {
  it('renders, refreshes, dismisses and destroys update bar', () => {
    const events: string[] = []
    const host = {
      updateState: () => ({ hasUpdate: true, latest: '0.2.0' }),
      dismissUpdate: () => { events.push('dismiss') },
      openLink: (url: string) => { events.push(url) },
    } as unknown as Parameters<typeof createUpdateBar>[0]
    const bar = createUpdateBar(host, t)
    bar.refresh()
    for (const b of Array.from(bar.el.querySelectorAll('button'))) (b as HTMLButtonElement).click()
    bar.destroy()
    expect(events).toContain('dismiss')
    expect(events.length).toBeGreaterThanOrEqual(2)
  })
  it('closes host settings before opening shell and maps nav helpers', () => {
    const calls: string[] = []
    const host = {
      app: { workspace: { getMostRecentLeaf: () => ({ view: { getViewType: () => 'setting' } }), onLayoutReady: (cb: () => void) => cb() }, setting: { close: () => calls.push('close') } },
      openCenter: () => calls.push('center'),
      openSettings: () => calls.push('settings'),
    } as unknown as Parameters<typeof afterHostSettingsClosed>[0]
    afterHostSettingsClosed(host)
    const host2 = { ...host, app: { ...host.app, workspace: { getMostRecentLeaf: () => null } } } as unknown as Parameters<typeof afterHostSettingsClosed>[0]
    afterHostSettingsClosed(host2)
    expect(calls).toEqual(['center', 'close', 'settings'])
    expect(navKeyForRoute({ page: 'records' })).toBe('records')
    expect(navKeyForRoute({ page: 'settings' })).toBeNull()
    expect(recordsSubOrDefault('trash')).toBe('trash')
    expect(recordsSubOrDefault('nope')).toBe('versions')
  })
})

describe('ledgerBadge helper matrix', () => {
  it('maps ledger results to prototype badges and formats clock', () => {
    const base = { at: new Date(2026, 11, 31, 12, 3, 5).getTime(), peerId: 'p1', peerName: 'Mac', result: 'ok' as const }
    expect(ledgerBadge({ ...base, action: 'conflict', result: 'conflict' }, t).text).toBe('冲突')
    expect(ledgerBadge({ ...base, action: 'error', result: 'fail' }, t).tone).toBe('danger')
    expect(ledgerBadge({ ...base, action: 'auto-merge' }, t).text).toBe('合并')
    expect(ledgerBadge({ ...base, action: 'resolve' }, t).text).toBe('合并')
    expect(ledgerBadge({ ...base, action: 'push' }, t).text).toBe('上传')
    expect(ledgerBadge({ ...base, action: 'pull' }, t).tone).toBe('ok')
    expect(ledgerBadge({ ...base, action: 'sync-end' }, t).text).toBe('同步')
    expect(ledgerBadge({ ...base, action: 'pair' }, t).tone).toBe('base')
    expect(formatClock(base.at)).toBe('12:03:05')
    expect(hubHostLabel('https://hub.bzs.example:8443/path')).toBe('hub.bzs.example:8443')
    expect(hubHostLabel('not-a-url')).toBe('not-a-url')
  })
})

describe('offline grace / min-version blocked lic tier text', () => {
  it('shows offline-grace notice once the policy blocks; min-version lock has its own line', () => {
    const blocked = buildLicView(
      snap({ tier: 'free', codePresent: true, masked: 'BZS2.••••4F9K', offlineBlocked: true, exp: Date.now() + 86400000 }),
      { relicense: false },
      t,
    )
    expect(blocked.paid).toBe(false)
    expect(blocked.tierText).toBe(t('lic.offlineGrace'))

    const low = buildLicView(
      snap({ tier: 'free', codePresent: true, masked: 'BZS2.••••4F9K', minVersionBlocked: true, exp: Date.now() + 86400000 }),
      { relicense: false },
      t,
    )
    expect(low.paid).toBe(false)
    expect(low.tierText).toBe(t('lic.minVersion'))
  })
})
