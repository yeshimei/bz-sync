// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { zh } from '../src/i18n/zh'
import type { TFn } from '../src/i18n'
import type { EntitlementSnapshot } from '../src/license/entitlement'
import type { SyncHost } from '../src/ui/host'
import type { Announcement } from '../src/data/changelog'
import type { PageCtx } from '../src/ui/contract'
import { defaultSettings } from '../src/core/settings'
import type { Settings, StorageConfig } from '../src/core/types'
import {
  vBtn, vIconBtn, vPill, vSwitch, vSetRow, vStackField, vInput, vSecretInput, vSelect,
  vBtnRow, vNote, vSubhead, vPillAction, vCard, vListRow, vBanner, vEmptyCompact, vSeg, vCloseBtn,
} from '../src/ui/v2-widgets'
import { mountSettingsPage } from '../src/ui/pages/settings'
import { BzSyncShellView } from '../src/ui/shell-view'

const t: TFn = (key, vars) => {
  const raw = zh[key] ?? key
  return vars ? raw.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? '')) : raw
}

function freeSnap(): EntitlementSnapshot {
  return { tier: 'free', codePresent: false, masked: '', plan: 'lifetime', patron: false, exp: 0, checkedAt: 0, offlineSince: 0, offlineBlocked: false, graceRemainingMs: 0 }
}

function makeFakeHost(over: Partial<SyncHost> = {}): SyncHost & Record<string, unknown> {
  const settings: Settings = defaultSettings()
  const s1: StorageConfig = { id: 'st1', name: 'NAS WebDAV', kind: 'webdav', endpoint: 'https://dav.example.invalid/webdav', username: 'u', password: 'p' } as unknown as StorageConfig
  const s2: StorageConfig = { id: 'st2', name: 'Cloud S3', kind: 's3', endpoint: 'https://s3.example.invalid', bucket: 'b', region: 'us-east-1', accessKeyId: 'ak', secretAccessKey: 'sk' } as unknown as StorageConfig
  settings.storages = [s1, s2]
  settings.peers = [
    { id: 'peer-1', name: '工作室 iMac', address: '192.168.1.8:27123', token: 'tok', platform: 'desktop', hasServer: true, autoSync: true, lastSuccessAt: Date.now() - 60000, lastSeenAt: Date.now() - 30000 },
  ] as Settings['peers']

  const engineStub = {
    status: () => ({ syncing: false, lastSyncAt: Date.now() - 60000, storages: [{ storage: s1, lastError: '', devices: [{ deviceId: 'd-local', deviceName: '本机', platform: 'desktop', lastSeenAt: Date.now(), online: true }] }], bytes: 0 }),
    listConflicts: () => [],
    listTrash: async () => [{ name: 'trash-1', path: '知识库/旧草稿.md', size: 2048, deletedAt: Date.now() - 3600000 }],
    ledgerTail: async () => [{ at: Date.now() - 60000, peerId: 'peer-1', peerName: '工作室 iMac', action: 'pull', result: 'ok', bytes: 1024, detail: '同步 2 个文件' }],
    restoreTrash: async () => true,
    clearTrash: async () => {},
    gc: async () => {},
  }

  const base: Record<string, unknown> = {
    settings,
    engine: engineStub,
    isMobile: false,
    version: '0.1.0',
    getLicenseState: () => freeSnap(),
    saveSettings: vi.fn().mockResolvedValue(undefined),
    restartServer: vi.fn().mockResolvedValue(undefined),
    toast: vi.fn(),
    openLink: vi.fn(),
    versionUsage: () => ({ count: 42, bytes: 1536000 }),
    storageUsage: () => ({ bytes: 8388608, versions: 42, backups: 3 }),
    updateState: () => ({ hasUpdate: false }),
    hubStatus: () => ({ configured: false, hubUrl: '', vaultId: '', deviceId: 'd1', autoSync: false, syncing: false }),
    isPaused: () => false,
    progress: () => undefined,
    syncAll: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(), resume: vi.fn(),
    testStorage: vi.fn().mockResolvedValue({ ok: true }),
    testHub: vi.fn().mockResolvedValue({ ok: true, version: '0.4.0' }),
    allVersions: () => [{ path: '知识库/笔记.md', hash: 'abc', size: 4096, mtime: Date.now(), at: Date.now(), source: 'push', peerName: '本机' }],
    ensurePairCode: () => ({ code: '123456', expiresAt: Date.now() + 600000 }),
    addresses: () => ['192.168.1.5:27123'],
    subscribePeersChanged: () => () => {},
    refreshPairCode: vi.fn(), showPairQr: vi.fn(),
    testPeer: vi.fn().mockResolvedValue({ code: 'ok' }),
    syncPeer: vi.fn().mockResolvedValue(undefined),
    removePeer: vi.fn(),
    gc: vi.fn().mockResolvedValue(undefined),
    backupNow: vi.fn().mockResolvedValue(undefined),
    exportDiagnostics: vi.fn().mockResolvedValue('diag.json'),
    rescan: vi.fn().mockResolvedValue(undefined),
    saveHubServerUrl: vi.fn().mockResolvedValue(undefined),
    openHubModal: vi.fn(),
    openModal: vi.fn(),
    deactivateLicense: vi.fn().mockResolvedValue(undefined),
    ...over,
  }
  return base as unknown as SyncHost & Record<string, unknown>
}

function ctxFor(host: SyncHost): PageCtx {
  return { host, app: {} as unknown as PageCtx['app'], t, openModal: (m: { open: () => void }) => m.open(), go: () => {}, goRecords: () => {}, openSettingsGroup: () => {} } as unknown as PageCtx
}

beforeAll(() => {
  Object.assign(globalThis, { createEl: (tag: string) => document.createElement(tag) })
})
afterAll(() => {
  delete (globalThis as Record<string, unknown>).createEl
})

describe('v2-widgets all interactive builders', () => {
  it('buttons, switches, inputs, secret, select fire callbacks and carry no tooltip attrs', () => {
    const log: string[] = []
    const btn = vBtn('确定', { kind: 'pri', sm: true, icon: 'check', onClick: () => log.push('btn') })
    btn.click()
    const ib = vIconBtn('settings', '设置', () => log.push('icon'))
    expect(ib.querySelector('.bz-sync-sr-only')?.textContent).toBe('设置')
    ib.click()
    const sw = vSwitch(false, '开关', (n) => log.push('sw:' + String(n)))
    sw.click()
    expect(sw.classList.contains('is-on')).toBe(true)
    const inp = vInput({ value: 'a', onCommit: (v) => log.push('c:' + v), onEnter: (v) => log.push('e:' + v) })
    inp.value = 'b'
    inp.dispatchEvent(new Event('change'))
    inp.value = 'c'
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    const sec = vSecretInput({ value: 'secret-val', onCommit: (v) => log.push('sec:' + v) }, t)
    const inner = sec.querySelector('input') as HTMLInputElement
    expect(inner.type).toBe('password')
    const togBtn = sec.querySelector('button') as HTMLButtonElement
    togBtn.click()
    expect(inner.type).toBe('text')
    inner.value = 'new-secret'
    inner.dispatchEvent(new Event('change'))
    const sel = vSelect({ value: '1', options: [{ value: '1', label: '一' }, { value: '2', label: '二' }], onChange: (v) => log.push('sel:' + v) })
    sel.value = '2'
    sel.dispatchEvent(new Event('change'))
    expect(log).toEqual(['btn', 'icon', 'sw:true', 'c:b', 'e:c', 'sec:new-secret', 'sel:2'])

    const wrap = document.createElement('div')
    wrap.append(
      vPill('正常', 'ok', 'check'), vBtnRow([btn]), vNote('提示'), vSubhead('分组'),
      vPillAction('操作'), vCard('标题', [vSetRow({ title: '行', meta: '说明', valueText: '42', control: btn, onClick: () => log.push('row') })], vBtn('右', {})),
      vListRow({ title: '列表', meta: 'm', badge: '在线', tone: 'ok', rightText: '2', chev: true, onClick: () => log.push('li') }),
      vBanner({ tone: 'warn', title: '警告', sub: '详情', dot: 'warn' }), vBanner({ tone: 'danger', title: '错' }), vBanner({ tone: 'ok', title: '好' }),
      vEmptyCompact('inbox', '暂无数据', '空态说明'), vSeg([{ id: 'a', label: 'A', active: true, count: 2 }, { id: 'b', label: 'B', active: false }], (id) => log.push('seg:' + id)),
      vCloseBtn(t, () => log.push('close')), vStackField('标签', inp, '辅助'),
    )
    ;(wrap.querySelector('.bz-sync-vlistrow, .bz-sync-vlist-row, [data-vlist]') as HTMLElement | null)?.click()
    for (const node of [wrap, ...Array.from(wrap.querySelectorAll('*'))]) {
      expect(node.getAttribute('aria-label')).toBeNull()
      expect(node.getAttribute('title')).toBeNull()
    }
  })
})

describe('mountSettingsPage live settings and fold groups', () => {
  it('renders 9 fold groups with real summaries and saves switch changes through host.saveSettings', async () => {
    const host = makeFakeHost()
    const root = document.createElement('div')
    let reported: string[] = []
    const handle = mountSettingsPage(ctxFor(host), root, { onOpenGroupsChange: (ids) => { reported = ids } })
    const groups = root.querySelectorAll('[data-group]')
    expect(groups.length).toBe(9)
    expect(root.querySelector('[data-group="keyGrp"]')).toBeNull()
    expect(root.querySelectorAll('[data-group].is-open').length).toBe(0)
    expect(root.querySelector('.bz-sync-aboutbar')).not.toBeNull()
    // no tutorials dead link
    expect(root.querySelector('.bz-sync-aboutbar')?.textContent).not.toContain('视频教程')

    // open licGrp via head click
    ;(root.querySelector('[data-group-head="licGrp"]') as HTMLElement).click()
    expect(reported).toEqual(['licGrp'])
    expect(root.querySelector('[data-group="licGrp"]')?.classList.contains('is-open')).toBe(true)
    expect(root.querySelectorAll('[data-group="licGrp"] [data-lic-row]').length).toBe(3)

    // switch toggle persists real settings field
    const switches = Array.from(root.querySelectorAll('[data-group="localGrp"] .bz-sync-vswitch, [data-group="localGrp"] button[role="switch"]')) as HTMLButtonElement[]
    const anySwitch = (switches[0] ?? Array.from(root.querySelectorAll<HTMLButtonElement>('.bz-sync-vswitch'))[0]) as HTMLButtonElement
    expect(anySwitch).toBeTruthy()
    anySwitch.click()
    await Promise.resolve()
    expect(host.saveSettings).toHaveBeenCalled()

    // storage group: per-row test button calls testStorage with THAT row storage id
    ;(root.querySelector('[data-group-head="storageGrp"]') as HTMLElement).click()
    const testSpy = host.testStorage as unknown as ReturnType<typeof vi.fn>
    testSpy.mockClear()
    const storageRows = root.querySelectorAll<HTMLElement>('[data-group="storageGrp"] .bz-sync-vstoragerow')
    expect(storageRows.length).toBe(2)
    const secondRow = storageRows[1] as HTMLElement
    const secondRowTest = Array.from(secondRow.querySelectorAll('button')).find((b) => b.textContent?.includes('测试')) as HTMLButtonElement
    secondRowTest.click()
    await Promise.resolve()
    expect(testSpy).toHaveBeenCalledWith('st2')

    handle.destroy()
  })
  it('uiGrp exposes a live announcement entry that opens the announcement modal when an announcement exists', () => {
    const ann: Announcement = {
      id: 'ann-test-1', from: null, until: null, plugins: [], tiers: [], langs: [],
      title: { zh: '测试公告', en: 'Test notice' }, summary: null,
      blocks: [{ type: 'text', text: { zh: '正文', en: 'Body' } }], severity: 'info', dismissible: true, once: false, priority: 1,
    }
    const host = makeFakeHost({ announcement: () => ann })
    const opened: unknown[] = []
    const baseCtx = ctxFor(host)
    const ctx = { ...baseCtx, openModal: (m: unknown) => opened.push(m) } as unknown as PageCtx
    const root = document.createElement('div')
    const handle = mountSettingsPage(ctx, root, { openGroup: 'uiGrp' })
    const head = root.querySelector('[data-group-head="uiGrp"]') as HTMLElement | null
    if (head && !root.querySelector('[data-group="uiGrp"]')?.classList.contains('is-open')) head.click()
    const rows = Array.from(root.querySelectorAll('[data-group="uiGrp"] .bz-sync-vsetrow'))
    const target = rows.find((r) => r.textContent?.includes(String(zh['ui2.announcementRow']))) as HTMLElement | undefined
    expect(target).toBeTruthy()
    ;(target?.querySelector('button') as HTMLButtonElement).click()
    expect(opened.length).toBe(1)
    handle.destroy()
  })
})

describe('BzSyncShellView topbar and route mapping', () => {
  it('mounts 4-segment topbar without bottom tabbar, maps legacy targets and preserves records sub tab', async () => {
    const host = makeFakeHost()
    const leaf = { app: {} } as unknown as ConstructorParameters<typeof BzSyncShellView>[0]
    const view = new BzSyncShellView(leaf, host)
    view.contentEl = document.createElement('div')
    Object.defineProperty(view.contentEl, 'clientWidth', { value: 420, configurable: true })
    document.body.appendChild(view.contentEl)
    await view.onOpen()

    expect(view.contentEl.classList.contains('bz-sync-v2-shell')).toBe(true)
    expect(view.contentEl.querySelectorAll('[data-nav]').length).toBe(4)
    expect(view.contentEl.querySelector('.bz-sync-bottom-nav, .bz-sync-tabbar')).toBeNull()

    view.openTarget('versions')
    await new Promise((r) => setTimeout(r, 20))
    expect(view.getState().page).toBe('records')
    expect(view.getState().recordsSub).toBe('versions')
    view.goRecords('trash')
    expect(view.getState().recordsSub).toBe('trash')
    view.openTarget('records')
    expect(view.getState().recordsSub).toBe('trash')
    view.openTarget('conflicts')
    expect(view.getState().page).toBe('conflicts')
    view.refreshCurrent()
    await view.setState({ page: 'overview', openGroups: ['localGrp'] }, { history: false } as never)
    expect(view.getState().page).toBe('overview')
    view.openTarget('devices')
    expect(view.getState().page).toBe('devices')

    view.openTarget('settings')
    expect(view.contentEl.querySelectorAll('[data-group]').length).toBe(9)
    view.openSettingsGroup('localGrp')
    expect(view.contentEl.querySelector('[data-group="localGrp"]')?.classList.contains('is-open')).toBe(true)

    view.openTarget('license')
    expect(view.contentEl.querySelector('[data-group="licGrp"]')?.classList.contains('is-open')).toBe(true)

    await view.onClose()
    view.contentEl.remove()
  })
})
