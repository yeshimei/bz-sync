// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { zh } from '../src/i18n/zh'
import type { TFn } from '../src/i18n'
import type { EntitlementSnapshot } from '../src/license/entitlement'
import type { SyncHost } from '../src/ui/host'
import type { PageCtx } from '../src/ui/contract'
import { defaultSettings } from '../src/core/settings'
import type { ConflictRecord, Settings } from '../src/core/types'
import { BzSyncShellView } from '../src/ui/shell-view'
import { mountSettingsPage } from '../src/ui/pages/settings'
import { createSyncApi } from '../src/api/sync-api'
import type { SyncApiHost } from '../src/api/sync-api-host'

const t: TFn = (key, vars) => {
  const raw = (zh as Record<string, string>)[key] ?? key
  return vars ? raw.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? '')) : raw
}

interface FakeRO {
  cb: (entries: Array<{ contentRect: { width: number } }>) => void
  observe: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}
const roInstances: FakeRO[] = []
class FakeResizeObserver {
  cb: (entries: Array<{ contentRect: { width: number } }>) => void
  observe = vi.fn()
  disconnect = vi.fn()
  constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
    this.cb = cb
    roInstances.push(this as unknown as FakeRO)
  }
}

function freeSnap(): EntitlementSnapshot {
  return { tier: 'free', codePresent: false, masked: '', plan: 'lifetime', patron: false, exp: 0, checkedAt: 0, offlineSince: 0, offlineBlocked: false, graceRemainingMs: 0 }
}

export function makeWideFakeHost(over: Partial<SyncHost> = {}): SyncHost & Record<string, unknown> {
  const settings: Settings = defaultSettings()
  settings.storages = [
    { id: 'st1', name: 'NAS WebDAV', kind: 'webdav', endpoint: 'https://dav.example.invalid/webdav', username: 'u', password: 'p' } as unknown as Settings['storages'] extends Array<infer U> ? U : never,
  ]
  settings.peers = [
    { id: 'peer-1', name: '工作室 iMac', address: '192.168.1.8:27123', token: 'tok', platform: 'desktop', hasServer: true, autoSync: true, lastSuccessAt: Date.now() - 60000, lastSeenAt: Date.now() - 30000 },
  ] as Settings['peers']
  const conflicts: ConflictRecord[] = [
    { id: 'c1', kind: 'file', path: '知识库/双端笔记.md', label: '双端笔记.md', reason: 'both-modified', peerId: 'peer-1', peerName: '工作室 iMac', createdAt: Date.now() - 120000, status: 'open' },
  ]
  const engineStub = {
    status: () => ({ syncing: false, lastSyncAt: Date.now() - 60000, storages: [{ storage: settings.storages![0]!, lastError: '', devices: [] }], bytes: 0 }),
    listConflicts: () => conflicts.filter((c) => c.status === 'open'),
    conflicts: {
      content: async (_id: string, side: string) => new TextEncoder().encode(side === 'remote' ? '# 标题\n远端新增一行\n共有行' : '# 标题\n本地改动一行\n共有行'),
    },
    listTrash: async () => [{ name: 'trash-1', path: '知识库/旧草稿.md', size: 2048, at: Date.now() - 3600000 }],
    ledgerTail: async () => [
      { at: Date.now() - 60000, peerId: 'peer-1', peerName: '工作室 iMac', action: 'pull', result: 'ok', bytes: 1024, detail: '笔记.md' },
      { at: Date.now() - 120000, peerId: 'peer-1', peerName: '工作室 iMac', action: 'push', result: 'ok', bytes: 2048, detail: '项目.md' },
    ],
    restoreTrash: async () => true,
    clearTrash: async () => {},
    resolveFileConflict: vi.fn().mockResolvedValue(undefined),
    resolveRecordConflict: vi.fn().mockResolvedValue(undefined),
    fileVersions: () => [{ path: '知识库/笔记.md', hash: 'h1', size: 512, mtime: Date.now(), at: Date.now() - 60000, source: 'push', peerName: '本机' }],
    allVersions: () => [
      { path: '知识库/笔记.md', hash: 'h1', size: 512, mtime: Date.now(), at: Date.now() - 60000, source: 'push', peerName: '本机' },
      { path: '知识库/第二篇.md', hash: 'h2', size: 768, mtime: Date.now(), at: Date.now() - 3600000, source: 'pull', peerName: 'iMac' },
    ],
    versionUsage: () => ({ count: 2, bytes: 1280 }),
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
    allVersions: () => engineStub.allVersions(),
    previewVersion: async () => ({ kind: 'text', text: '# 标题\n历史版本一行\n共有行', truncated: false, bytes: 40 }),
    restoreVersion: vi.fn().mockResolvedValue(undefined),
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
    saveHubServerUrl: vi.fn().mockResolvedValue({ ok: true }),
    openHubModal: vi.fn(),
    openModal: vi.fn(),
    deactivateLicense: vi.fn().mockResolvedValue(undefined),
    ...over,
  }
  return base as unknown as SyncHost & Record<string, unknown>
}

function mountShell(host: SyncHost, width: number): BzSyncShellView {
  const view = new BzSyncShellView({} as never, host)
  const el = document.createElement('div')
  Object.defineProperty(el, 'clientWidth', { value: width, configurable: true, writable: true })
  view.contentEl = el
  return view
}

beforeAll(() => {
  Object.assign(globalThis, { createEl: (tag: string) => document.createElement(tag), ResizeObserver: FakeResizeObserver })
})
afterAll(() => {
  delete (globalThis as Record<string, unknown>).createEl
  delete (globalThis as Record<string, unknown>).ResizeObserver
})
beforeEach(() => {
  roInstances.length = 0
})

describe('BzSyncShellView wide desktop shell & responsive switch', () => {
  it('renders 232px left sidebar shell with 4 nav items, settings entry without Ctrl+, and status mini', async () => {
    const host = makeWideFakeHost()
    const view = mountShell(host, 1440)
    await view.onOpen()
    expect(view.contentEl.classList.contains('bz-sync-dwide')).toBe(true)
    expect(view.contentEl.querySelector('.bz-sync-dside')).not.toBeNull()
    expect(view.contentEl.querySelector('.bz-sync-dmain')).not.toBeNull()
    expect(view.contentEl.querySelectorAll('.bz-sync-dnav [data-nav]').length).toBe(4)
    expect(view.contentEl.textContent).not.toContain('Ctrl+,')
    const setBtn = view.contentEl.querySelector('[data-dnav="settings"]') as HTMLElement
    expect(setBtn).not.toBeNull()
    ;(view.contentEl.querySelector('.bz-sync-dnav [data-nav="devices"]') as HTMLElement).click()
    expect(view.route.page).toBe('devices')
    expect(view.contentEl.querySelector('.bz-sync-dnav [data-nav="devices"]')?.classList.contains('is-active')).toBe(true)
    ;(view.contentEl.querySelector('.bz-sync-dsync-mini') as HTMLElement).click()
    expect(view.route.page).toBe('overview')
    await view.onClose()
  })

  it('switches wide <-> compact via ResizeObserver container width without losing route', async () => {
    const host = makeWideFakeHost()
    const view = mountShell(host, 1440)
    await view.onOpen()
    expect(roInstances.length).toBe(1)
    expect(view.route.page).toBe('overview')
    view.openTarget('devices')
    roInstances[0]!.cb([{ contentRect: { width: 620 } }])
    expect(view.contentEl.classList.contains('bz-sync-dwide')).toBe(false)
    expect(view.contentEl.classList.contains('bz-sync-shell-compact')).toBe(true)
    expect(view.contentEl.querySelector('.bz-sync-dside')).toBeNull()
    expect(view.route.page).toBe('devices')
    roInstances[0]!.cb([{ contentRect: { width: 1280 } }])
    expect(view.contentEl.classList.contains('bz-sync-dwide')).toBe(true)
    expect(view.route.page).toBe('devices')
    await view.onClose()
    expect(roInstances[0]!.disconnect).toHaveBeenCalled()
  })

  it('keeps mobile shell when host.isMobile is true regardless of width', async () => {
    const host = makeWideFakeHost({ isMobile: true })
    const view = mountShell(host, 390)
    await view.onOpen()
    expect(view.contentEl.classList.contains('bz-sync-dwide')).toBe(false)
    expect(view.contentEl.classList.contains('bz-sync-shell-mobile')).toBe(true)
    await view.onClose()
  })

  it('maps openTarget records/versions/ledger and settings group on wide shell', async () => {
    const host = makeWideFakeHost()
    const view = mountShell(host, 1440)
    await view.onOpen()
    view.openTarget('ledger')
    expect(view.route.page).toBe('records')
    expect(view.recordsSub).toBe('ledger')
    view.openTarget('versions')
    expect(view.recordsSub).toBe('versions')
    view.openTarget('settings', 'hubGrp')
    expect(view.route.page).toBe('settings')
    const nav = view.contentEl.querySelector('.bz-sync-setnav-item.bz-sync-dsel') as HTMLElement
    expect(nav?.getAttribute('data-gid')).toBe('hubGrp')
    view.openSettingsGroup('licGrp')
    expect((view.contentEl.querySelector('.bz-sync-setnav-item.bz-sync-dsel') as HTMLElement)?.getAttribute('data-gid')).toBe('licGrp')
    await view.onClose()
  })
})

describe('mountSettingsPage wide left-nav + right-panel layout', () => {
  it('renders 9 left nav items without overview/hotkeys and switches right panel on click', () => {
    const host = makeWideFakeHost()
    const root = document.createElement('div')
    const ctx = { host, app: {} as PageCtx['app'], t, openModal: vi.fn(), go: vi.fn(), goRecords: vi.fn(), openSettingsGroup: vi.fn(), wide: true } as unknown as PageCtx
    const handle = mountSettingsPage(ctx, root, { wide: true, selectedGroup: 'licGrp' })
    expect(root.querySelector('.bz-sync-aboutbar')).not.toBeNull()
    const navItems = root.querySelectorAll('.bz-sync-setnav-item')
    expect(navItems.length).toBe(9)
    expect(root.querySelector('.bz-sync-setnav-item[data-gid="overview"]')).toBeNull()
    expect(root.querySelector('.bz-sync-setnav-item[data-gid="keyGrp"]')).toBeNull()
    expect(root.querySelector('.bz-sync-setnav-item.bz-sync-dsel')?.getAttribute('data-gid')).toBe('licGrp')
    // licGrp 1:1 reader rows inside right panel + open by default
    expect(root.querySelector('.bz-sync-rlic')).not.toBeNull()
    expect(root.querySelectorAll('.bz-sync-rlic .bz-sync-setrow').length).toBe(3)
    // right quota card must NOT have duplicate purchase/compare buttons
    const quotaCard = root.querySelector('.bz-sync-dquota-card') as HTMLElement
    expect(quotaCard).not.toBeNull()
    expect(quotaCard.querySelectorAll('button').length).toBe(0)
    // switch to hub panel -> Hub test button has no grow class and shares normal button row
    ;(root.querySelector('.bz-sync-setnav-item[data-gid="hubGrp"]') as HTMLElement).click()
    expect(root.querySelector('.bz-sync-setnav-item.bz-sync-dsel')?.getAttribute('data-gid')).toBe('hubGrp')
    const hubGrowBtns = Array.from(root.querySelectorAll('.bz-sync-vbtn-grow')).map((b) => b.textContent)
    expect(hubGrowBtns.join(' ')).not.toContain('测试连接')
    expect(root.querySelectorAll('[data-group-panel] .bz-sync-vbtn:not(.bz-sync-vbtn-sm)').length).toBe(0)
    // switch to storage -> add actions use the same small button sizing as row actions
    ;(root.querySelector('.bz-sync-setnav-item[data-gid="storageGrp"]') as HTMLElement).click()
    expect(root.querySelectorAll('[data-group-panel] .bz-sync-vbtn:not(.bz-sync-vbtn-sm)').length).toBe(0)
    // switch to data -> backup action stays on a normal compact button row
    ;(root.querySelector('.bz-sync-setnav-item[data-gid="dataGrp"]') as HTMLElement).click()
    expect(root.querySelectorAll('[data-group-panel] .bz-sync-vbtn:not(.bz-sync-vbtn-sm)').length).toBe(0)
    expect(root.querySelector('[data-group-panel] .bz-sync-vbtn-grow')).toBeNull()
    // overview group was removed; stale selection safely falls back to licGrp
    handle.destroy()
    const fallback = document.createElement('div')
    const h2 = mountSettingsPage(ctx, fallback, { wide: true, selectedGroup: 'overview' })
    expect(fallback.querySelector('.bz-sync-setnav-item.bz-sync-dsel')?.getAttribute('data-gid')).toBe('licGrp')
    h2.destroy()
  })

  it('renders localGrp rows in two-panel desktop cards with live switches', () => {
    const host = makeWideFakeHost()
    const root = document.createElement('div')
    const ctx = { host, app: {} as PageCtx['app'], t, openModal: vi.fn(), go: vi.fn(), goRecords: vi.fn(), openSettingsGroup: vi.fn(), wide: true } as unknown as PageCtx
    const handle = mountSettingsPage(ctx, root, { wide: true, selectedGroup: 'localGrp' })
    const panel = root.querySelector('.bz-sync-dsetpanel-grid') as HTMLElement
    expect(panel).not.toBeNull()
    expect(panel.querySelectorAll('.bz-sync-vsetrow').length).toBeGreaterThanOrEqual(5)
    const sw = panel.querySelector('button[role="switch"]') as HTMLButtonElement
    sw.click()
    expect(host.saveSettings).toHaveBeenCalled()
    handle.destroy()
  })
})

describe('SyncApi cross-plugin contract additions', () => {
  it('exposes openSupport and openSettingsGroup with safe fallback', async () => {
    const openSupport = vi.fn().mockResolvedValue(undefined)
    const openSettingsGroup = vi.fn().mockResolvedValue(undefined)
    const openCenter = vi.fn().mockResolvedValue(undefined)
    const fakeHost = {
      version: '0.1.0',
      listCommands: () => [],
      executeCommand: () => {},
      manifest: () => ({}),
      openCenter,
      openSupport,
      openSettingsGroup,
    } as unknown as SyncApiHost
    const api = createSyncApi(fakeHost)
    expect((await api.openSupport()).ok).toBe(true)
    expect(openSupport).toHaveBeenCalledTimes(1)
    expect((await api.openSettingsGroup?.('hubGrp'))?.ok).toBe(true)
    expect(openSettingsGroup).toHaveBeenCalledWith('hubGrp')
    // fallback host without openSupport -> delegates to openCenter('support')
    const fakeHost2 = { ...fakeHost, openSupport: undefined } as unknown as SyncApiHost
    const api2 = createSyncApi(fakeHost2)
    await api2.openSupport()
    expect(openCenter).toHaveBeenCalledWith('support')
  })
})
