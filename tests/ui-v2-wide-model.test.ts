import { describe, expect, it } from 'vitest'
import {
  SHELL_BREAKPOINT,
  diffPairRows,
  normalizeCenterPage,
  pickSelectedIndex,
  planQuotaModel,
  resolveShellMode,
  splitLabelValue,
} from '../src/ui/shell-mode'

describe('ui v2.1 wide shell breakpoint & route model', () => {
  it('resolves wide / compact / mobile by container width and mobile chrome', () => {
    expect(SHELL_BREAKPOINT).toBe(760)
    expect(resolveShellMode(0, false, false)).toBe('wide')
    expect(resolveShellMode(0, true, false)).toBe('wide')
    expect(resolveShellMode(1920, true, false)).toBe('wide')
    expect(resolveShellMode(760, true, false)).toBe('wide')
    expect(resolveShellMode(759, true, false)).toBe('compact')
    expect(resolveShellMode(420, true, false)).toBe('compact')
    expect(resolveShellMode(0, false, true)).toBe('mobile')
    expect(resolveShellMode(1440, true, true)).toBe('mobile')
  })

  it('normalizes SyncApi openCenter page names to shell route and records sub tab', () => {
    expect(normalizeCenterPage(undefined)).toEqual({ route: 'overview' })
    expect(normalizeCenterPage('sync')).toEqual({ route: 'overview' })
    expect(normalizeCenterPage('overview')).toEqual({ route: 'overview' })
    expect(normalizeCenterPage('home')).toEqual({ route: 'overview' })
    expect(normalizeCenterPage('devices')).toEqual({ route: 'devices' })
    expect(normalizeCenterPage('conflicts')).toEqual({ route: 'conflicts' })
    expect(normalizeCenterPage('versions')).toEqual({ route: 'records', recordsSub: 'versions' })
    expect(normalizeCenterPage('trash')).toEqual({ route: 'records', recordsSub: 'trash' })
    expect(normalizeCenterPage('ledger')).toEqual({ route: 'records', recordsSub: 'ledger' })
    expect(normalizeCenterPage('records')).toEqual({ route: 'records' })
    expect(normalizeCenterPage('settings')).toEqual({ route: 'settings' })
    expect(normalizeCenterPage('announcement')).toEqual({ route: 'overview', modal: 'announcement' })
    expect(normalizeCenterPage('support')).toEqual({ route: 'overview', modal: 'support' })
    expect(normalizeCenterPage('patrons')).toEqual({ route: 'overview', modal: 'patrons' })
    expect(normalizeCenterPage('changelog')).toEqual({ route: 'overview', modal: 'changelog' })
    expect(normalizeCenterPage('unknown-x')).toEqual({ route: 'overview' })
  })

  it('picks selected master-detail item with fallback to first or -1 when empty', () => {
    const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    const keyOf = (x: { id: string }): string => x.id
    expect(pickSelectedIndex(items, 'b', keyOf)).toBe(1)
    expect(pickSelectedIndex(items, 'missing', keyOf)).toBe(0)
    expect(pickSelectedIndex(items, null, keyOf)).toBe(0)
    expect(pickSelectedIndex(items, undefined, keyOf)).toBe(0)
    expect(pickSelectedIndex([], 'a', keyOf)).toBe(-1)
  })

  it('builds paired line diff rows with line numbers and counts', () => {
    const left = 'title: demo\nkeep: 1\nremoved: yes\nend: 1'
    const right = 'title: demo\nkeep: 2\nadded: yes\nend: 1'
    const rows = diffPairRows(left, right)
    expect(rows[0]).toMatchObject({ kind: 'same', leftNo: 1, rightNo: 1, leftText: 'title: demo' })
    expect(rows.some((r) => r.kind === 'del' || r.kind === 'change' || r.kind === 'add')).toBe(true)
    const addOnly = diffPairRows('', 'a\nb\n')
    expect(addOnly.filter((r) => r.kind === 'add').length).toBeGreaterThanOrEqual(2)
    const delOnly = diffPairRows('x\ny\n', '')
    expect(delOnly.filter((r) => r.kind === 'del').length).toBeGreaterThanOrEqual(2)
    const identical = diffPairRows('one\ntwo', 'one\ntwo')
    expect(identical.every((r) => r.kind === 'same')).toBe(true)
  })

  it('builds quota progress model without duplicate purchase/compare buttons', () => {
    const free = planQuotaModel({ isPaid: false, devicesUsed: 2, deviceLimit: 3, historyDays: 7 })
    expect(free.showActions).toBe(false)
    expect(free.devicesLabel).toContain('2')
    expect(free.devicePercent).toBeGreaterThan(0)
    expect(free.historyPercent).toBeGreaterThan(0)
    const paid = planQuotaModel({ isPaid: true, devicesUsed: 5, deviceLimit: null, historyDays: 30 })
    expect(paid.devicePercent).toBe(100)
    expect(paid.historyPercent).toBe(100)
    const over = planQuotaModel({ isPaid: false, devicesUsed: 9, deviceLimit: 3, historyDays: 99 })
    expect(over.devicePercent).toBe(100)
    expect(over.historyPercent).toBe(100)
    const zero = planQuotaModel({ isPaid: false, devicesUsed: 0, deviceLimit: 0, historyDays: 0 })
    expect(zero.devicePercent).toBe(0)
  })

  it('splits label:value safely without lookbehind', () => {
    expect(splitLabelValue('device-01: ready')).toEqual({ key: 'device-01', value: 'ready' })
    expect(splitLabelValue('no colon')).toEqual({ key: '', value: 'no colon' })
  })
})
