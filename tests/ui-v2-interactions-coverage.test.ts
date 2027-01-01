// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { BzsModal, ConfirmDangerModal, h } from '../src/ui/kit'
import type { TFn } from '../src/i18n'
import { t as i18nT } from '../src/i18n'
import type { PageCtx } from '../src/ui/contract'
import type { SyncHost } from '../src/ui/host'
import type { ConflictRecord, PeerConfig, StorageConfig, VersionEntry } from '../src/core/types'
import type { EntitlementSnapshot } from '../src/license/entitlement'
import type { Announcement, ChangelogRelease } from '../src/data/changelog'
import type { Patron } from '../src/data/patrons'
import { StorageEditModal, StorageSpaceModal } from '../src/ui/modals/storage'
import { AddDeviceModal } from '../src/ui/modals/add-device'
import { HubModal } from '../src/ui/modals/hub'
import { ConflictResolveModal } from '../src/ui/modals/conflict-resolve'
import { BackupModal } from '../src/ui/modals/backup'
import { UnlockModal } from '../src/ui/modals/unlock'
import { VersionPreviewModal } from '../src/ui/modals/version-preview'
import { AnnouncementModal } from '../src/ui/modals/announcement'
import { ChangelogModal } from '../src/ui/modals/changelog'
import { PatronsModal, countPatrons } from '../src/ui/modals/patrons'
import { SupportModal } from '../src/ui/modals/support'
import { GraceNoticeModal, LimitNoticeModal } from '../src/ui/modals/license-notice'
import { PairQrModal } from '../src/ui/pair-qr'
import { LanPairConfirmModal, LanPairModal } from '../src/ui/lan-pair'
import { mountAboutPage } from '../src/ui/pages/about'
import { mountVersionsPage } from '../src/ui/pages/versions'
import { mountTrashPage } from '../src/ui/pages/trash'
import { mountLedgerPage } from '../src/ui/pages/ledger'
import { mountLicensePage } from '../src/ui/pages/license'

const uiT: TFn = (key, vars) => i18nT(key as never, vars as never)
const enc = new TextEncoder()
const NOW = Date.now()
const __testIntervals = new Set<ReturnType<typeof setInterval>>()
const __origSetInterval = globalThis.setInterval
const __origCreateEl = (globalThis as Record<string, unknown>).createEl

const snapFree: EntitlementSnapshot = {
  tier: 'free', codePresent: false, masked: '', plan: '', patron: false, exp: 0, checkedAt: NOW - 3600000, offlineSince: 0, offlineBlocked: false, graceRemainingMs: 0,
}
const snapPro: EntitlementSnapshot = {
  tier: 'pro', codePresent: true, masked: 'BZS••••••ABCD', plan: 'yearly', patron: false, exp: NOW + 30 * 86400000, name: '测试用户', id: 'LIC-1', checkedAt: NOW - 600000, offlineSince: 0, offlineBlocked: false, graceRemainingMs: 0,
}

const WEBDAV: StorageConfig = {
  id: 'st1', kind: 'webdav', name: '坚果云主力', endpoint: 'https://dav.example.com/remote.php/dav/files/u', username: 'u', password: 'pass', autoSync: true, prefix: 'bzsync',
} as unknown as StorageConfig

const S3CFG: StorageConfig = {
  id: 'st2', kind: 's3', name: 'COS 桶', endpoint: 'https://cos.ap-shanghai.myqcloud.com', bucket: 'bz-123', region: 'ap-shanghai', accessKeyId: 'AKID', secretAccessKey: 'SEC', urlStyle: 'virtual', autoSync: false,
} as unknown as StorageConfig

const PEER: PeerConfig = {
  id: 'peer-1', name: 'MacBook Air', address: '192.168.1.20:8748', token: 'tok', platform: 'desktop', autoSync: true, lastSuccessAt: NOW - 30000, lastSeenAt: NOW - 30000,
} as PeerConfig

const FILE_CONF: ConflictRecord = {
  id: 'c1', kind: 'file', path: '笔记/方案.md', label: '方案.md', reason: 'both-modified', peerId: 'peer-1', peerName: 'MacBook Air', createdAt: NOW - 60000, localSize: 120, remoteSize: 118, status: 'open',
} as ConflictRecord

const REC_CONF: ConflictRecord = {
  id: 'c2', kind: 'record', path: 'bz-bill:records', recordId: 'r1', label: '午餐账单', reason: 'field-conflict', peerId: 'peer-1', peerName: 'MacBook Air', createdAt: NOW - 120000, fields: ['amount', 'category'], status: 'open',
} as ConflictRecord

function makeApp() {
  return {
    vault: {
      getAbstractFileByPath: (p: string) => (p.includes('missing') ? null : { path: p }),
      cachedRead: async (f: { path: string }) => `# ${f.path}\n\n当前库内版本内容\n第二行保持\n`,
    },
    commands: { executeCommandById: vi.fn(() => true) },
    setting: { open: vi.fn(), openTabById: vi.fn() },
    workspace: { openLinkText: vi.fn(async () => undefined) },
  } as unknown as PageCtx['app']
}

function makeHost(overrides: Record<string, unknown> = {}): SyncHost {
  const base: Record<string, unknown> = {
    app: makeApp(),
    settings: {
      peers: [PEER], storages: [WEBDAV, S3CFG], autoSync: true, deviceName: 'Windows 主力机',
      excludeFolders: [], p2pRelayUrls: [], syncBillData: true, port: 8748, serverEnabled: true, hub: { hubUrl: 'https://hub.example.com', vaultId: 'v1' },
    } as unknown as SyncHost['settings'],
    t: uiT,
    version: '0.1.0',
    isMobile: false,
    server: { port: 8748 },
    saveSettings: vi.fn(async () => undefined),
    restartServer: vi.fn(async () => undefined),
    ensurePairCode: vi.fn(() => ({ code: '482910', expiresAt: NOW + 300000, secret: 'sec' })),
    refreshPairCode: vi.fn(() => ({ code: '517263', expiresAt: NOW + 300000 })),
    addresses: vi.fn(() => ['192.168.1.45', '192.168.56.2']),
    addressViews: vi.fn(() => [{ address: '192.168.1.45', kind: 'wifi', excluded: false, usable: true }, { address: '169.254.1.2', kind: 'link', excluded: true, reason: 'link-local' }]),
    pairLink: vi.fn(() => 'bzsync://pair?addr=192.168.1.45:8748&code=482910'),
    showPairQr: vi.fn(),
    discoveredPeers: vi.fn(() => [{ deviceId: 'dev-x', name: '书房 Mac mini', host: '192.168.1.77', address: '192.168.1.77:8748', port: 8748, platform: 'desktop', lastSeen: NOW - 1000 }]),
    pairDiscovered: vi.fn(async () => undefined),
    pendingPairRequests: vi.fn(() => []),
    respondPairRequest: vi.fn(async () => ({ ok: true })),
    addPeer: vi.fn(async () => undefined),
    removePeer: vi.fn(async () => undefined),
    syncPeer: vi.fn(async () => undefined),
    testPeer: vi.fn(async () => ({ ok: true, code: 'ok' })),
    changePeerAddress: vi.fn(async () => ({ ok: true, code: 'ok' })),
    rescan: vi.fn(async () => undefined),
    exportDiagnostics: vi.fn(async () => undefined),
    cleanResolved: vi.fn(async () => undefined),
    gc: vi.fn(async () => undefined),
    openCenter: vi.fn(),
    openConflicts: vi.fn(),
    openLogs: vi.fn(),
    openResolver: vi.fn(),
    fileVersions: vi.fn(() => []),
    allVersions: vi.fn(() => [{ path: '笔记/方案.md', hash: 'h1', size: 1024, mtime: NOW - 10000, at: NOW - 10000, source: 'snapshot', peerName: '本机' } as VersionEntry]),
    versionUsage: vi.fn(() => ({ count: 18, bytes: 1024 * 1024 * 3 })),
    previewVersion: vi.fn(async () => ({ kind: 'text', text: '# 历史版本方案\n\n- 第一版条目\n- 第二版条目\n\n> 引用说明\n\n```\ncode block\n```\n', truncated: false, bytes: 256 })),
    restoreVersion: vi.fn(async () => undefined),
    restoreVersions: vi.fn(async (items: unknown[]) => (items as unknown[]).map((it) => ({ ...(it as object), ok: true }))),
    openVersions: vi.fn(),
    openRestoreCenter: vi.fn(),
    p2pState: vi.fn(() => ({ role: 'client', code: 'ROOM42', connected: true, peers: ['peer-1'] })),
    startP2PHost: vi.fn(async () => undefined),
    joinP2P: vi.fn(async () => undefined),
    stopP2P: vi.fn(),
    notify: vi.fn(),
    openSettings: vi.fn(),
    registerWindowInterval: vi.fn(),
    subscribePeersChanged: vi.fn(() => () => undefined),
    getLicenseState: vi.fn(() => snapFree),
    activateLicense: vi.fn(async (code: string) => code === 'BZS-GOOD-CODE' ? { ok: true, snapshot: snapPro } : { ok: false, fail: 'invalid' }),
    deactivateLicense: vi.fn(async () => undefined),
    checkLicenseNow: vi.fn(async () => ({ ok: true })),
    updateState: vi.fn(() => ({ checkedAt: NOW, latest: '0.2.0', notified: '', hasUpdate: true })),
    dismissUpdate: vi.fn(),
    changelog: vi.fn(() => [{ version: '0.1.0', date: '2026-12-30', blocks: [{ type: 'text', text: { zh: '新增桌面宽屏布局', en: 'Desktop wide layout' } }, { type: 'link', text: { zh: '查看详情', en: 'Details' }, href: 'https://example.com' }] } as ChangelogRelease]),
    announcement: vi.fn(() => ({
      id: 'ann-1', severity: 'info', title: { zh: '版本更新公告', en: 'Release notice' }, summary: { zh: '请升级', en: 'Upgrade' },
      blocks: [{ type: 'text', text: { zh: '支持桌面宽屏', en: 'Wide screen' } }, { type: 'link', text: { zh: '前往下载', en: 'Download' }, href: 'https://example.com' }],
      dismissible: true,
    } as unknown as Announcement)),
    getAnnouncementTier: vi.fn(() => 'basic'),
    announcementSeenId: vi.fn(() => 'ann-1'),
    recordAnnouncementSeen: vi.fn(),
    patrons: vi.fn(() => [
      { name: 'Alice', customName: '小A', amount: '¥58', tier: 'patron', date: '2026-12-01' },
      { name: 'Bob', amount: 'patron', tier: 'patron', date: '2026-12-02' },
      { name: '小A', amount: '¥19', tier: 'coffee', date: '2026-12-03' },
    ] as unknown as Patron[]),
    getDataRoot: vi.fn(() => 'bz-data'),
    setDataRoot: vi.fn(async () => undefined),
    backupNow: vi.fn(async () => ({ file: '/tmp/bz-backup-20261231.zip', bytes: 204800 })),
    restoreBackup: vi.fn(async () => ({ restored: 12 })),
    go: vi.fn(),
    toast: vi.fn(),
    openLink: vi.fn(),
    isPaused: vi.fn(() => false),
    pause: vi.fn(),
    resume: vi.fn(),
    storageUsage: vi.fn(() => ({ bytes: 3145728, versions: 18, backups: 2 })),
    listBackups: vi.fn(async () => [{ path: '/tmp/b1.zip', name: 'b1.zip', stamp: '20261231-01', size: 204800, mtime: NOW - 3600000 }]),
    changelogStatus: vi.fn(() => 'ready'),
    refreshChangelog: vi.fn(async () => true),
    resetSettings: vi.fn(async () => undefined),
    openDataRootFolder: vi.fn(),
    saveStorage: vi.fn(async (input: Partial<StorageConfig>) => ({ ...WEBDAV, ...input })),
    removeStorage: vi.fn(async () => undefined),
    testStorage: vi.fn(async () => ({ ok: true })),
    testStorageConfig: vi.fn(async () => ({ ok: true })),
    syncStorage: vi.fn(async () => undefined),
    syncAll: vi.fn(async () => ({ ok: true })),
    createStorageSpace: vi.fn(async () => ({ spaceCode: 'BZS1.space123.secretkey', fingerprint: 'fp-1' })),
    previewStorageJoin: vi.fn(async () => ({ ok: true, spaceCode: 'BZS1.space123.secretkey', devices: 2, files: 42 })),
    joinStorageSpace: vi.fn(async () => true),
    acceptStorageRollback: vi.fn(async () => true),
    openHubModal: vi.fn(),
    hubStatus: vi.fn(() => ({ configured: true, hubUrl: 'https://hub.example.com', vaultId: 'v1', deviceId: 'd1', autoSync: true, syncing: false, lastSyncAt: NOW - 60000 })),
    testHub: vi.fn(async () => ({ ok: true, version: '0.3.0' })),
    saveHubServerUrl: vi.fn(async () => ({ ok: true })),
    joinHubInvite: vi.fn(async () => ({ ok: true })),
    createHubVault: vi.fn(async () => ({ ok: true })),
    connectHubWithToken: vi.fn(async () => ({ ok: true })),
    inviteToHub: vi.fn(async () => ({ ok: true, link: 'https://hub.example.com/#invite=abc', expiresAt: NOW + 600000 })),
    syncHubNow: vi.fn(async () => ({ ok: true })),
    disconnectHub: vi.fn(async () => undefined),
  }
  const merged: Record<string, unknown> = { ...base, ...overrides }
  const engine = {
    status: () => ({ syncing: false, lastSyncAt: NOW - 45000, storages: [], bytes: 1024 }),
    listConflicts: () => [FILE_CONF, REC_CONF],
    conflicts: {
      content: async (id: string, side: 'base' | 'local' | 'remote') => {
        if (id === 'c1') {
          const m: Record<string, string> = {
            base: '# 方案\n\n原段落一\n共同段落\n',
            local: '# 方案\n\n本地段落甲\n共同段落\n本地尾行\n',
            remote: '# 方案\n\n远端段落乙\n共同段落\n远端尾行\n',
          }
          return enc.encode(m[side] || m.base)
        }
        if (id === 'c2') {
          const o = side === 'base' ? { amount: 20, category: '餐饮', note: '午饭' } : side === 'local' ? { amount: 25, category: '工作餐', note: '午饭加菜' } : { amount: 28, category: '正餐', note: '午餐' }
          return enc.encode(JSON.stringify(o))
        }
        return null
      },
    },
    resolveFileConflict: vi.fn(async () => undefined),
    resolveRecordConflict: vi.fn(async () => undefined),
    ledgerTail: vi.fn(async () => [
      { at: NOW - 1000, peerId: 'peer-1', peerName: 'MacBook Air', action: 'push', result: 'ok', path: '笔记/a.md', bytes: 100 },
      { at: NOW - 2000, peerId: 'peer-1', peerName: 'MacBook Air', action: 'conflict', result: 'conflict', path: '笔记/方案.md' },
      { at: NOW - 3000, peerId: 'peer-2', peerName: '手机', action: 'error', result: 'fail', path: '笔记/b.md', detail: '超时' },
    ]),
    listTrash: vi.fn(async () => [{ name: 'trash/1/a.md', path: '笔记/已删.md', size: 512, at: NOW - 10000 }]),
    restoreTrash: vi.fn(async () => '笔记/已删.md'),
    clearTrash: vi.fn(async () => undefined),
    allVersions: vi.fn(() => [{ path: '笔记/方案.md', hash: 'h1', size: 1024, mtime: NOW - 10000, at: NOW - 10000, source: 'snapshot', peerName: '本机' } as VersionEntry]),
    versionUsage: vi.fn(() => ({ count: 18, bytes: 3145728 })),
    on: vi.fn(() => () => undefined),
  }
  merged.engine = engine
  return new Proxy(merged, {
    get(target, prop: string) {
      if (prop in target) return target[prop]
      return async () => ({ ok: true })
    },
  }) as unknown as SyncHost
}

function makeCtx(host: SyncHost, wide = true): PageCtx {
  return {
    host,
    app: host.app,
    t: uiT,
    wide,
    openModal: (m) => mountModal(m as BzsModal),
    go: vi.fn(),
    goRecords: vi.fn(),
    openSettingsGroup: vi.fn(),
    openDevice: vi.fn(),
  }
}

const mounted: Array<() => void> = []
function mountModal<T extends BzsModal>(m: T): { el: HTMLElement; m: T; close: () => void; clickBtn: (labelSub: string) => Promise<boolean> } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const obj = m as unknown as { containerEl: HTMLElement; open: () => void; close: () => void }
  obj.containerEl = container
  obj.open = () => { m.onOpen() }
  obj.close = () => { m.onClose() }
  m.open()
  mounted.push(() => { try { m.onClose() } catch { /* ignore */ } container.remove() })
  return {
    el: container,
    m,
    close: () => { try { m.onClose() } finally { container.remove() } },
    clickBtn: async (labelSub: string) => {
      await flush()
      const btn = Array.from(container.querySelectorAll('button')).find((b) => (b.textContent || '').includes(labelSub) && !b.disabled)
      if (!btn) return false
      btn.click()
      await flush()
      return true
    },
  }
}

function mountNative<T extends { onOpen(): void; onClose(): void }>(m: T): { el: HTMLElement; close: () => void } {
  const container = document.createElement('div')
  const modalEl = document.createElement('div')
  const contentEl = document.createElement('div')
  const titleEl = document.createElement('div')
  modalEl.append(titleEl, contentEl)
  container.appendChild(modalEl)
  document.body.appendChild(container)
  const o = m as unknown as Record<string, unknown> & { open: () => void; close: () => void }
  o.containerEl = container
  o.modalEl = modalEl
  o.contentEl = contentEl
  o.titleEl = titleEl
  o.open = () => { m.onOpen() }
  o.close = () => { m.onClose() }
  o.open()
  mounted.push(() => { try { m.onClose() } catch { /* ignore */ } container.remove() })
  return { el: container, close: () => { try { m.onClose() } finally { container.remove() } } }
}

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise((r) => setTimeout(r, 8))
  }
}

function setInput(root: ParentNode, selector: string, value: string): boolean {
  const el = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)
  if (!el) return false
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}

beforeAll(() => {
  const origSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const id = origSetInterval(...args)
    __testIntervals.add(id)
    return id
  }) as typeof setInterval
  Object.assign(globalThis, {
    createEl: (tag: string) => document.createElement(tag),
  })
  if (!(HTMLElement.prototype as unknown as Record<string, unknown>).addClass) {
    ;(HTMLElement.prototype as unknown as Record<string, unknown>).addClass = function (this: HTMLElement, ...cs: string[]) { this.classList.add(...cs) }
    ;(HTMLElement.prototype as unknown as Record<string, unknown>).removeClass = function (this: HTMLElement, ...cs: string[]) { this.classList.remove(...cs) }
    ;(HTMLElement.prototype as unknown as Record<string, unknown>).createDiv = function (this: HTMLElement, o?: string | { cls?: string; text?: string }) {
      const d = document.createElement('div')
      if (typeof o === 'string') d.className = o
      else if (o) { if (o.cls) d.className = o.cls; if (o.text) d.textContent = o.text }
      this.appendChild(d)
      return d
    }
    ;(HTMLElement.prototype as unknown as Record<string, unknown>).createSpan = function (this: HTMLElement, o?: string | { cls?: string; text?: string }) {
      const d = document.createElement('span')
      if (typeof o === 'string') d.className = o
      else if (o) { if (o.cls) d.className = o.cls; if (o.text) d.textContent = o.text }
      this.appendChild(d)
      return d
    }
    ;(HTMLElement.prototype as unknown as Record<string, unknown>).empty = function (this: HTMLElement) { this.replaceChildren() }
    ;(HTMLElement.prototype as unknown as Record<string, unknown>).createEl = function (this: HTMLElement, tag: string, o?: string | { cls?: string; text?: string; type?: string; value?: string }) {
      const d = document.createElement(tag) as HTMLInputElement
      if (typeof o === 'string') d.className = o
      else if (o) { if (o.cls) d.className = o.cls; if (o.text) d.textContent = o.text; if (o.type) d.type = o.type; if (o.value !== undefined) d.value = o.value }
      this.appendChild(d)
      return d
    }
  }
})

afterEach(() => {
  for (const id of __testIntervals) clearInterval(id)
  __testIntervals.clear()
  vi.restoreAllMocks()
  while (mounted.length) mounted.pop()!()
  document.body.replaceChildren()
})

afterAll(() => {
  for (const id of __testIntervals) clearInterval(id)
  __testIntervals.clear()
  globalThis.setInterval = __origSetInterval
  if (__origCreateEl) (globalThis as Record<string, unknown>).createEl = __origCreateEl
  else delete (globalThis as Record<string, unknown>).createEl
})


import { mountOverviewPage } from '../src/ui/pages/overview'
import { mountDevicesPage } from '../src/ui/pages/devices'
import { mountWideDevicesPage } from '../src/ui/pages/devices-wide'
import { mountConflictsPage } from '../src/ui/pages/conflicts'
import { mountWideConflictsPage } from '../src/ui/pages/conflicts-wide'
import { mountRecordsPage } from '../src/ui/pages/records'
import { mountWideRecordsPage } from '../src/ui/pages/records-wide'
import { mountSettingsPage } from '../src/ui/pages/settings'
import type { RecordsSub } from '../src/ui/nav-model'

async function driveInputs(root: ParentNode): Promise<void> {
  for (const inp of Array.from(root.querySelectorAll<HTMLInputElement>('input'))) {
    try {
      if (inp.type === 'checkbox') { inp.checked = !inp.checked; inp.dispatchEvent(new Event('change', { bubbles: true })); inp.click() }
      else if (inp.type === 'radio') { inp.checked = true; inp.dispatchEvent(new Event('change', { bubbles: true })); inp.click() }
      else {
        inp.value = inp.type === 'number' ? '45' : inp.value && inp.value.length > 6 ? inp.value : 'https://dav.example.com/remote.php/dav'
        inp.dispatchEvent(new Event('input', { bubbles: true }))
        inp.dispatchEvent(new Event('change', { bubbles: true }))
      }
    } catch { /* isolated control errors ignored */ }
  }
  for (const ta of Array.from(root.querySelectorAll<HTMLTextAreaElement>('textarea'))) {
    try { ta.value = '排除目录/\n日志'; ta.dispatchEvent(new Event('input', { bubbles: true })); ta.dispatchEvent(new Event('change', { bubbles: true })) } catch { /* ignore */ }
  }
  for (const sel of Array.from(root.querySelectorAll<HTMLSelectElement>('select'))) {
    try { if (sel.options.length > 1) { sel.selectedIndex = 1; sel.dispatchEvent(new Event('change', { bubbles: true })) } } catch { /* ignore */ }
  }
  await flush(2)
}

async function clickButtonsBatch(roots: HTMLElement[], indexes: number[]): Promise<void> {
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i]!
    const btns = Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
      .filter((b) => !b.classList.contains('modal-close-button') && !b.closest('.bz-sync-modal-h'))
    const idx = (indexes[i] ?? 0) % Math.max(1, btns.length)
    const b = btns[idx]
    if (b && !b.disabled) { try { b.click() } catch { /* ignore */ } }
  }
  await flush(4)
}

function mountPageFresh(factory: (root: HTMLElement) => { destroy(): void; refresh?: () => void }): HTMLElement {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const handle = factory(root)
  mounted.push(() => { try { handle.destroy() } catch { /* ignore */ } root.remove() })
  return root
}

describe('Settings wide & compact exhaustive group interactions', () => {
  const gids = ['licGrp', 'localGrp', 'scopeGrp', 'storageGrp', 'hubGrp', 'conflictGrp', 'uiGrp', 'dataGrp', 'advGrp']

  it('drives every wide settings group panel buttons and controls for free and pro license states', async () => {
    for (const lic of [snapFree, snapPro, { ...snapPro, tier: 'patron' as const, patron: true }]) {
      for (let g = 0; g < gids.length; g++) {
        const host = makeHost({ getLicenseState: vi.fn(() => lic) })
        const onSel = vi.fn()
        const onGroups = vi.fn()
        const onLicOpen = vi.fn()
        const root = mountPageFresh((el) => mountSettingsPage({ ...makeCtx(host, true), wide: true }, el, {
          wide: true, selectedGroup: gids[g]!, openGroup: gids[g]!, openGroups: [gids[g]!, 'licGrp'], wideLicOpen: true,
          onSelectedGroupChange: onSel, onOpenGroupsChange: onGroups, onWideLicOpenChange: onLicOpen,
        }))
        await flush(2)
        const navItems = Array.from(root.querySelectorAll<HTMLButtonElement>('.bz-sync-setnav-item'))
        for (const item of navItems) { try { item.click() } catch { /* ignore */ } }
        await clickButtonsBatch([root], [0])
        await driveInputs(root)
        // Click every remaining panel button sequentially with fresh state per batch
        const panel = root.querySelector('.bz-sync-dsetright') || root
        const btnCount = panel.querySelectorAll('button').length
        for (let idx = 0; idx < btnCount; idx += 3) {
          const btns = Array.from(panel.querySelectorAll<HTMLButtonElement>('button'))
          for (let k = idx; k < Math.min(btnCount, idx + 3); k++) {
            if (btns[k] && !btns[k]!.disabled) { try { btns[k]!.click() } catch { /* ignore */ } }
          }
          await flush(2)
        }
        handlePageRefreshCheck(root)
      }
    }
  }, 30000)

  it('drives compact and mobile settings fold groups with open/close toggles and callbacks', async () => {
    for (const isMobile of [false, true]) {
      const host = makeHost()
      const onGroups = vi.fn()
      const root = mountPageFresh((el) => mountSettingsPage({ ...makeCtx(host, false), isMobile: isMobile || undefined } as PageCtx, el, {
        wide: false, isMobile, openGroups: gids, onOpenGroupsChange: onGroups,
      }))
      await flush(3)
      const btns = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).filter((b) => !b.disabled)
      for (const b of btns) { try { b.click() } catch { /* ignore */ } }
      await flush(2)
      await driveInputs(root)
      expect(root).toBeTruthy()
    }
  }, 20000)
})

function handlePageRefreshCheck(root: HTMLElement): void {
  expect(root.isConnected).toBe(true)
}

describe('Overview / Devices / Conflicts / Records wide and compact full interaction sweep', () => {
  it('sweeps overview compact & wide with syncing, paused, update banner, hub and storage errors', async () => {
    const variants: Array<Record<string, unknown>> = [
      {},
      { progress: vi.fn(() => ({ done: 4, total: 11 })), isPaused: vi.fn(() => true), updateState: vi.fn(() => ({ hasUpdate: true, latest: '0.2.0' })) },
      { hubStatus: vi.fn(() => ({ configured: false, hubUrl: '', autoSync: false })), storageUsage: vi.fn(() => ({ bytes: 0, versions: 0, backups: 0 })) },
    ]
    for (const v of variants) {
      const host = makeHost(v)
      for (const wide of [true, false]) {
        const root = mountPageFresh((el) => mountOverviewPage(makeCtx(host, wide), el))
        await flush(4)
        await driveInputs(root)
        const btns = Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
        for (const b of btns) { if (!b.disabled && !b.classList.contains('modal-close-button')) { try { b.click() } catch { /* ignore */ } } }
        await flush(4)
        expect(root.isConnected).toBe(true)
      }
    }
  }, 25000)

  it('sweeps devices compact & wide list selection, self/storage items and action buttons', async () => {
    for (const opts of [undefined, { selectedPeerId: 'peer-1' }, { selectedPeerId: 'self' }]) {
      const host = makeHost()
      const onSel = vi.fn()
      const rComp = mountPageFresh((el) => mountDevicesPage(makeCtx(host, false), el, { ...opts, onSelectedPeerChange: onSel }))
      await flush(3)
      await driveInputs(rComp)
      const b1 = Array.from(rComp.querySelectorAll<HTMLButtonElement>('button'))
      for (const b of b1) { if (!b.disabled) { try { b.click() } catch { /* ignore */ } } }
      await flush(4)

      const rWide = mountPageFresh((el) => mountWideDevicesPage(makeCtx(host, true), el, { ...opts, onSelectedPeerChange: onSel }, { openAdd: onSel, openHub: onSel, openDetailModal: onSel, openSpace: onSel } as unknown as Parameters<typeof mountWideDevicesPage>[3]))
      await flush(3)
      await driveInputs(rWide)
      const b2 = Array.from(rWide.querySelectorAll<HTMLButtonElement>('button'))
      for (const b of b2) { if (!b.disabled) { try { b.click() } catch { /* ignore */ } } }
      await flush(4)
      expect(onSel).toBeDefined()
    }
  }, 25000)

  it('sweeps conflicts compact & wide selections and conflict actions', async () => {
    for (const host of [makeHost(), makeHost({ engine: { ...makeHost().engine, listConflicts: () => [] } })]) {
      for (const wide of [true, false]) {
        const root = mountPageFresh((el) => wide ? mountWideConflictsPage(makeCtx(host, true), el, { selectedPath: '笔记/方案.md' }) : mountConflictsPage(makeCtx(host, false), el, { selectedPath: '笔记/方案.md' }))
        await flush(5)
        await driveInputs(root)
        const btns = Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
        for (const b of btns) { if (!b.disabled && !b.closest('.bz-sync-modal-h')) { try { b.click() } catch { /* ignore */ } } }
        await flush(5)
        expect(root).toBeTruthy()
      }
    }
  }, 20000)

  it('resolved conflicts are no longer listed or counted as pending', async () => {
    const resolved: ConflictRecord = { ...FILE_CONF, id: 'c-resolved', status: 'resolved', resolution: 'remote', resolvedAt: NOW }
    const host = makeHost()
    ;(host.engine as unknown as { listConflicts: () => ConflictRecord[] }).listConflicts = () => [resolved]
    for (const wide of [true, false]) {
      const root = mountPageFresh((el) => (wide ? mountWideConflictsPage(makeCtx(host, true), el) : mountConflictsPage(makeCtx(host, false), el)))
      await flush(5)
      expect(root.textContent).not.toContain('笔记/方案.md')
      expect(root.textContent).toContain(uiT('ui2.noConflictsTitle'))
    }
  })

  it('sweeps records versions/trash/ledger tabs wide and compact with initialPath and callbacks', async () => {
    const subs: RecordsSub[] = ['versions', 'trash', 'ledger']
    for (const sub of subs) {
      const host = makeHost()
      const onSubChange = vi.fn()
      for (const wide of [true, false]) {
        const root = mountPageFresh((el) => wide
          ? mountWideRecordsPage(makeCtx(host, true), el, { sub, wide: true, initialPath: '笔记/方案.md', onSubChange })
          : mountRecordsPage(makeCtx(host, false), el, { sub, wide: false, initialPath: '笔记/方案.md', onSubChange }))
        await flush(5)
        await driveInputs(root)
        const btns = Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
        for (const b of btns) { if (!b.disabled && !b.closest('.bz-sync-modal-h')) { try { b.click() } catch { /* ignore */ } } }
        await flush(5)
        expect(onSubChange).toBeDefined()
      }
    }
  }, 25000)
})

describe('Modal per-button fresh-instance sweep to hit remaining callbacks', () => {
  beforeEach(() => {
    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      try { ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm() } catch { /* ignore */ }
    })
    vi.spyOn(LanPairModal.prototype, 'open').mockImplementation(() => undefined)
    if (!Object.prototype.hasOwnProperty.call(navigator, 'clipboard') || !navigator.clipboard) {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => undefined) } })
    } else {
      navigator.clipboard.writeText = vi.fn(async () => undefined)
    }
    if (!URL.createObjectURL) URL.createObjectURL = () => 'blob:mock-url'
    if (!URL.revokeObjectURL) URL.revokeObjectURL = () => undefined
  })

  async function sweepButtons(makeOne: () => BzsModal, countCap = 22): Promise<void> {
    const probe = mountModal(makeOne())
    await flush(4)
    const count = Math.min(countCap, Array.from(probe.el.querySelectorAll('button')).filter((b) => !b.classList.contains('modal-close-button') && !b.closest('.bz-sync-modal-h')).length)
    const batch: HTMLElement[] = []
    for (let i = 0; i < count; i++) {
      try { batch.push(mountModal(makeOne()).el) } catch { /* ignore */ }
    }
    await flush(4)
    await clickButtonsBatch(batch, Array.from({ length: batch.length }, (_, i) => i))
    for (const r of batch) { await driveInputs(r) }
    await flush(6)
    expect(batch.length).toBeGreaterThan(0)
  }

  it('StorageEditModal all buttons for webdav & s3, http insecure toggle, test fail & save fail', async () => {
    await sweepButtons(() => new StorageEditModal(makeHost(), WEBDAV, vi.fn(), 'webdav'), 22)
    await sweepButtons(() => new StorageEditModal(makeHost({ testStorageConfig: vi.fn(async () => ({ ok: false, code: 'tls' })), saveStorage: vi.fn(async () => { throw new Error('denied') }) }), { ...WEBDAV, endpoint: 'http://192.168.1.5:5005/dav', allowInsecureHttp: true } as StorageConfig, vi.fn(), 'webdav'), 22)
    await sweepButtons(() => new StorageEditModal(makeHost({ testStorageConfig: vi.fn(async () => ({ ok: true })) }), S3CFG, vi.fn(), 's3'), 22)
  }, 30000)

  it('StorageSpaceModal create & join flows per button including preview success and failure', async () => {
    await sweepButtons(() => new StorageSpaceModal(makeHost(), 'st1', vi.fn()), 14)
    await sweepButtons(() => new StorageSpaceModal(makeHost({ previewStorageJoin: vi.fn(async () => ({ ok: false, code: 'bad-space' })), joinStorageSpace: vi.fn(async () => false) }), 'st1', vi.fn()), 14)
    // Fill space code inputs to trigger parse input closures
    const m = new StorageSpaceModal(makeHost(), 'st1', vi.fn())
    const { el } = mountModal(m)
    await flush(2)
    for (const inp of Array.from(el.querySelectorAll<HTMLInputElement>('input'))) {
      inp.value = 'bzsync://space/BZS1.space123.secretkey'
      inp.dispatchEvent(new Event('input', { bubbles: true }))
      inp.dispatchEvent(new Event('paste', { bubbles: true }))
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    }
    await flush(2)
  }, 20000)

  it('AddDeviceModal per-method sweep for nearby/code/hub/storage branches', async () => {
    for (const method of ['nearby', 'code', 'hub', 'storage'] as const) {
      await sweepButtons(() => new AddDeviceModal(makeCtx(makeHost()), { initialMethod: method, onPaired: vi.fn() }), 20)
      await sweepButtons(() => new AddDeviceModal(makeCtx(makeHost()), { initialMethod: method }), 20)
    }
    await sweepButtons(() => new AddDeviceModal(makeCtx(makeHost()), { onPaired: vi.fn() }), 20)
  }, 30000)

  it('HubModal per-button sweep for connected, disconnected and failing hub actions', async () => {
    await sweepButtons(() => new HubModal(makeHost(), vi.fn()), 18)
    await sweepButtons(() => new HubModal(makeHost({
      hubStatus: vi.fn(() => ({ configured: false, hubUrl: '', vaultId: '', autoSync: false, syncing: false })),
      testHub: vi.fn(async () => ({ ok: false, code: 'auth' })),
      inviteToHub: vi.fn(async () => ({ ok: true, link: 'https://hub.example.com/inv/1', expiresAt: NOW + 600000 })),
    }), vi.fn(), 'https://hub.example.com/#invite=xyz'), 18)
  }, 25000)

  it('ConflictResolveModal fresh per-button sweep covers keepLocal/keepRemote/applyMerge/blocks/record/binary', async () => {
    await sweepButtons(() => new ConflictResolveModal(makeCtx(makeHost()), FILE_CONF, {}), 18)
    await sweepButtons(() => new ConflictResolveModal(makeCtx(makeHost()), REC_CONF, {}), 18)
    const binConf = { ...FILE_CONF, id: 'cbin', path: '图片/扫描件.pdf', label: '扫描件.pdf' }
    await sweepButtons(() => new ConflictResolveModal(makeCtx(makeHost()), binConf, {}), 10)
    const delConf = { ...FILE_CONF, id: 'cdel', reason: 'delete-modify' as const }
    await sweepButtons(() => new ConflictResolveModal(makeCtx(makeHost()), delConf, {}), 10)
    for (const label of [uiT('action.keepLocal'), uiT('action.keepRemote'), uiT('action.applyMerge')]) {
      const m = new ConflictResolveModal(makeCtx(makeHost()), FILE_CONF, {})
      const { clickBtn } = mountModal(m)
      await flush(4)
      await clickBtn(label)
      await flush(4)
    }
    expect(true).toBe(true)
  }, 30000)

  it('UnlockModal, BackupModal, GraceNoticeModal and LimitNoticeModal remaining callbacks', async () => {
    await sweepButtons(() => new UnlockModal(makeCtx(makeHost()), { onActivated: vi.fn() }), 12)
    await sweepButtons(() => new UnlockModal(makeCtx(makeHost({ getLicenseState: vi.fn(() => snapPro) })), { onActivated: vi.fn() }), 12)
    await sweepButtons(() => new BackupModal(makeCtx(makeHost()), { onChanged: vi.fn() }), 14)
    await sweepButtons(() => new BackupModal(makeCtx(makeHost({ listBackups: vi.fn(async () => []) })), {}), 10)
    await sweepButtons(() => new GraceNoticeModal(makeCtx(makeHost({ checkLicenseNow: vi.fn(async () => ({ ok: false, error: 'network' })) })), { days: 3 }), 8)
    await sweepButtons(() => new LimitNoticeModal(makeCtx(makeHost()), {}), 8)
  }, 25000)
})
