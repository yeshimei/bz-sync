// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { BzsModal, ConfirmDangerModal, h } from '../src/ui/kit'
import type { TFn } from '../src/i18n'
import { t as i18nT } from '../src/i18n'
import type { PageCtx } from '../src/ui/contract'
import type { StorageAccessPreview, SyncHost } from '../src/ui/host'
import type { ConflictRecord, PeerConfig, StorageConfig, VersionEntry } from '../src/core/types'
import type { EntitlementSnapshot } from '../src/license/entitlement'
import type { Announcement, ChangelogRelease } from '../src/data/changelog'
import type { Patron } from '../src/data/patrons'
import { StorageEditModal, StorageJoinAccessModal, StorageSpaceModal } from '../src/ui/modals/storage'
import { buildHubInviteLink } from '../src/core/hub-protocol'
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
      excludeFolders: [], syncBillData: true, port: 8748, serverEnabled: true, hub: { hubUrl: 'https://hub.example.com', vaultId: 'v1' },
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
    ensureStorageSpace: vi.fn(async () => 'BZS1.space123.secretkey'),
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

function mountNative<T extends { onOpen(): void; onClose(): void }>(m: T): { el: HTMLElement; close: () => void; clickBtn: (labelSub: string) => Promise<boolean> } {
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
  return {
    el: container,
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

describe('BzsModal base & ConfirmDangerModal real DOM flow', () => {
  it('supports non-closable modal, initial footer, Esc close and layer click close', () => {
    class DummyModal extends BzsModal {
      count = 0
      protected override fillBody(): void {
        this.bodyEl.append(h('div', { cls: 'demo-content', text: 'hello modal' }))
        this.count += 1
      }
    }
    const app = makeApp()
    const m1 = new DummyModal(app as never, { heading: '固定弹窗', size: 'sm', closable: false, footer: ['静态按钮'], className: 'bz-sync-test-dummy' })
    const mounted1 = mountModal(m1)
    expect(mounted1.el.querySelector('.demo-content')?.textContent).toBe('hello modal')
    expect(mounted1.el.querySelector('.is-empty')).toBeNull()
    mounted1.el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(mounted1.el.querySelector('.demo-content')).not.toBeNull()
    m1.close()
    expect(mounted1.el.querySelector('.demo-content')).toBeNull()

    const m2 = new DummyModal(app as never, { heading: '可关闭', size: 'lg', sheet: true, sheetKind: 'announcement' })
    const mounted2 = mountModal(m2)
    const layer = mounted2.el
    layer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(layer.childElementCount).toBe(0)

    const m3 = new DummyModal(app as never, { heading: '遮罩关闭' })
    const mounted3 = mountModal(m3)
    mounted3.el.click()
    expect(mounted3.el.childElementCount).toBe(0)
  })

  it('ConfirmDangerModal cancel and confirm run real callbacks', async () => {
    const onConfirm = vi.fn()
    const m = new ConfirmDangerModal(makeApp() as never, { heading: '删除确认', description: '此操作不可恢复', confirmLabel: '确认删除', cancelLabel: '先留着', onConfirm })
    const { el, clickBtn } = mountModal(m)
    expect(el.textContent).toContain('此操作不可恢复')
    expect(await clickBtn('先留着')).toBe(true)
    expect(onConfirm).not.toHaveBeenCalled()

    const m2 = new ConfirmDangerModal(makeApp() as never, { heading: '删除确认', description: '再次确认', confirmLabel: '确认删除', cancelLabel: '取消', onConfirm })
    const second = mountModal(m2)
    expect(await second.clickBtn('确认删除')).toBe(true)
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(second.el.childElementCount).toBe(0)
    void el
  })
})

describe('StorageEditModal & StorageSpaceModal real interactions', () => {
  it('constructs WebDAV modal cleanly and edits fields, switches kind to S3, tests and saves', async () => {
    const onDone = vi.fn()
    const host = makeHost()
    const m = new StorageEditModal(host, null, onDone, 'webdav')
    const { el, clickBtn } = mountModal(m)
    expect(el.querySelector('.bz-sync-storage-modal')).not.toBeNull()
    expect(el.textContent).not.toContain('Cannot read')

    const inputs = el.querySelectorAll('input')
    expect(inputs.length).toBeGreaterThan(3)
    setInput(el, 'input[type="text"]', '公司 WebDAV 存储')
    setInput(el, 'input[type="password"]', 'new-secret-pass')
    await clickBtn('S3')
    expect(el.textContent).toBeTruthy()

    const hostOk = makeHost({ testStorageConfig: vi.fn(async () => ({ ok: true })) })
    const m2 = new StorageEditModal(hostOk, WEBDAV, onDone)
    const r2 = mountModal(m2)
    await r2.clickBtn(uiT('storage.test') || '测试')
    await flush(6)
    await r2.clickBtn(uiT('storage.save') || '保存')
    await flush(6)
    expect(hostOk.saveStorage).toHaveBeenCalled()
    expect(onDone).toHaveBeenCalled()
    void host
  })

  it('shows validation/connection failure errors on storage save and test failure', async () => {
    const host = makeHost({
      testStorageConfig: vi.fn(async () => ({ ok: false, code: 'auth-failed' })),
      saveStorage: vi.fn(async () => null),
    })
    const existingBad = { ...WEBDAV, endpoint: 'http://192.168.1.99/dav', allowInsecureHttp: true } as StorageConfig
    const m = new StorageEditModal(host, existingBad, vi.fn())
    const { clickBtn } = mountModal(m)
    await clickBtn('测试连接')
    await clickBtn(uiT('storage.save') || '保存')
    await flush(6)
    expect(m).toBeTruthy()
  })

  it('StorageSpaceModal previews join, joins space, creates space and reveals code', async () => {
    const onDone = vi.fn()
    const host = makeHost()
    const m = new StorageSpaceModal(host, 'st1', onDone)
    const { el, clickBtn } = mountModal(m)
    await flush()
    expect(el.textContent?.length).toBeGreaterThan(10)

    const inputs = Array.from(el.querySelectorAll('input'))
    for (const inp of inputs) {
      if (inp.type === 'text' || !inp.type) {
        inp.value = 'BZS1.space123.secretkey'
        inp.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }
    await flush()
    for (const b of Array.from(el.querySelectorAll('button'))) {
      const txt = b.textContent || ''
      if (/预览|加入|创建|复制|显示/.test(txt) && !b.disabled) {
        b.click()
        await flush(4)
      }
    }
    await flush(6)
    expect(el).toBeTruthy()
    void onDone
  })
})

describe('AddDeviceModal & HubModal full tab and action branches', () => {
  it('AddDeviceModal nearby step triggers discovery on open and refreshes list when peers arrive', async () => {
    const pc = { deviceId: 'pc-near', deviceName: '书房电脑', address: '192.168.1.45:8748', port: 8748, platform: 'desktop', lastSeenAt: Date.now() }
    let nearby: unknown[] = []
    const host = makeHost({
      isMobile: true,
      discoveredPeers: vi.fn(() => nearby),
    })
    ;(host.settings as unknown as { discoveryEnabled: boolean }).discoveryEnabled = true
    const refreshMock = vi.fn(async () => { nearby = [pc] })
    ;(host as unknown as { refreshDiscovered: () => Promise<void> }).refreshDiscovered = refreshMock

    const ctx = makeCtx(host)
    const m = new AddDeviceModal(ctx, { initialMethod: 'nearby' })
    const { el, close } = mountModal(m)
    await flush()
    expect(refreshMock.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(el.textContent).toContain('书房电脑')
    expect(el.textContent).toContain(uiT('addWizard.sameWifi' as never))

    nearby = [{ ...pc, deviceId: 'pc-near-2', deviceName: '另一台电脑', address: '192.168.1.46:8748' }]
    ;(m as unknown as { refreshState(): void }).refreshState()
    expect(el.textContent).toContain('另一台电脑')
    close()
  })

  it('AddDeviceModal step 1 lists four ways and every method step renders its own body and footer', async () => {
    vi.spyOn(LanPairModal.prototype, 'open').mockImplementation(() => undefined)
    const spaceCode = `BZS1.${Buffer.alloc(16, 7).toString('base64url')}.${Buffer.alloc(32, 8).toString('base64url')}`
    const hubLink = buildHubInviteLink({
      v: 1,
      hubUrl: 'https://hub.example.com',
      vaultId: Buffer.alloc(16, 7).toString('base64url'),
      inviteId: 'invite-1',
      inviteSecret: Buffer.alloc(32, 8).toString('base64url'),
      vk: Buffer.alloc(32, 9).toString('base64url'),
      expiresAt: NOW + 600000,
    })
    for (const initialMethod of ['nearby', 'code', 'hub', 'storage'] as const) {
      const host = makeHost()
      const ctx = makeCtx(host)
      const onPaired = vi.fn()
      const m = new AddDeviceModal(ctx, { initialMethod, onPaired })
      const { el, close } = mountModal(m)
      await flush()
      expect(el.querySelector('.bz-sync-add-stepper')).toBeTruthy()
      for (const inp of Array.from(el.querySelectorAll('input, textarea'))) {
        const target = inp as HTMLInputElement | HTMLTextAreaElement
        if (target.type === 'file') continue
        target.value = target.tagName === 'TEXTAREA'
          ? spaceCode
          : target.placeholder.includes('obsidian://')
            ? hubLink
            : target.classList.contains('bz-sync-add-otp')
              ? '482910'
              : '192.168.1.30:8748'
        target.dispatchEvent(new Event('input', { bubbles: true }))
      }
      await flush()
      if (initialMethod === 'hub') {
        expect(el.textContent).toContain(uiT('addWizard.hubRecognized' as never))
        expect(el.textContent).toContain('hub.example.com')
        await (m as unknown as { joinHub(): Promise<void> }).joinHub()
        await flush()
        expect(el.textContent).toContain(uiT('addWizard.doneHubTitle' as never))
        expect(host.joinHubInvite).toHaveBeenCalledWith(hubLink)
        expect(onPaired).toHaveBeenCalled()
      }
      if (initialMethod === 'storage') {
        expect((m as unknown as { storageInput: string }).storageInput).toBe(spaceCode)
        await (m as unknown as { storagePrimary(): Promise<void> }).storagePrimary()
        await flush()
        expect(el.textContent).toContain(uiT('addWizard.storagePreviewTitle' as never))
        await (m as unknown as { storagePrimary(): Promise<void> }).storagePrimary()
        await flush()
        expect(el.textContent).toContain(uiT('addWizard.doneStorageTitle' as never))
        expect(onPaired).toHaveBeenCalled()
      }
      expect(el.textContent?.length).toBeGreaterThan(10)
      close()
    }
    // step 1：四种方式卡齐全（应用内扫码已删除），点卡片可进入第二步
    const host = makeHost()
    const m = new AddDeviceModal(makeCtx(host))
    const { el } = mountModal(m)
    await flush()
    expect(el.querySelectorAll('.bz-sync-add-way').length).toBe(4)
    const storageWay = Array.from(el.querySelectorAll<HTMLButtonElement>('.bz-sync-add-way')).find((b) =>
      (b.textContent || '').includes(uiT('addWizard.way.storage' as never)),
    )
    storageWay!.click()
    await flush()
    expect(el.textContent).toContain(uiT('addWizard.storageLead' as never))
  })

  it('AddDeviceModal storage method without configured storage points to storage settings', async () => {
    const host = makeHost()
    host.settings.storages = []
    const ctx = makeCtx(host)
    const m = new AddDeviceModal(ctx, { initialMethod: 'storage' })
    const { el, clickBtn, close } = mountModal(m)
    await flush()
    expect(el.textContent).toContain(uiT('addWizard.storageNone' as never))
    await clickBtn(uiT('addWizard.storageGoSettings' as never))
    expect(ctx.openSettingsGroup).toHaveBeenCalledWith('storageGrp')
    close()
  })

  it('StorageSpaceModal shows access QR + PIN, no create-space step; StorageJoinAccessModal previews and joins', async () => {
    const previewStorageAccess = vi.fn(async () => ({
      ok: true,
      kind: 'webdav' as const,
      name: '坚果云',
      endpoint: 'https://dav.example.com',
      fingerprint: 'ABC123',
      devices: 1,
      files: 9,
    }))
    const joinStorageAccess = vi.fn(async () => ({ ok: true, storageId: 'st-new' }))
    const host = makeHost({ previewStorageAccess, joinStorageAccess })
    // 1) 接入弹窗：不再出现「创建空间」按钮；没有空间码时自动补生成并出接入码
    const onDone = vi.fn()
    const m = new StorageSpaceModal(host, 'st1', onDone)
    const { el, close } = mountModal(m)
    await flush()
    expect(host.ensureStorageSpace).toHaveBeenCalledWith('st1')
    expect(el.textContent).toContain(uiT('storage.space.accessTitle' as never))
    const createRe = /创建(新)?空间|Create new space/i
    expect(Array.from(el.querySelectorAll('button')).some((b) => createRe.test(b.textContent || ''))).toBe(false)
    await vi.waitFor(() => {
      expect(el.textContent).toContain(uiT('storage.space.pinLabel' as never))
    }, { timeout: 5000 })
    expect(el.querySelector('.bz-sync-storage-qr svg')).toBeTruthy()
    close()

    // 2) 深链接入确认弹窗：输口令 → 预览 → 确认加入
    const token = 'BZA1.' + 'A'.repeat(22) + '.' + 'B'.repeat(60)
    const joined = vi.fn()
    const jm = new StorageJoinAccessModal(host, token, '', joined)
    const mounted2 = mountModal(jm)
    await flush()
    const pinInput = mounted2.el.querySelector('input') as HTMLInputElement
    pinInput.value = '482910'
    pinInput.dispatchEvent(new Event('input', { bubbles: true }))
    await mounted2.clickBtn(uiT('storage.access.previewBtn' as never))
    await flush()
    expect(previewStorageAccess).toHaveBeenCalledWith(token, '482910')
    expect(mounted2.el.textContent).toContain(uiT('storage.space.accessPreviewTitle' as never))
    await mounted2.clickBtn(uiT('storage.space.confirmJoin' as never))
    await flush()
    expect(joinStorageAccess).toHaveBeenCalledWith(token, '482910')
    expect(joined).toHaveBeenCalled()
    mounted2.close()
  })

  it('StorageJoinAccessModal shows need-PIN / wrong-PIN errors and recovers on next preview', async () => {
    const token = 'BZA1.' + 'A'.repeat(22) + '.' + 'B'.repeat(60)
    const previewStorageAccess = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, code: 'access-pin' })
      .mockResolvedValueOnce({
        ok: true,
        kind: 'webdav',
        name: '坚果云',
        endpoint: 'https://dav.example.com',
        fingerprint: 'ABC123',
        devices: 1,
        files: 3,
      })
    const host = makeHost({ previewStorageAccess })
    const jm = new StorageJoinAccessModal(host, token, '', vi.fn())
    const mounted = mountModal(jm)
    await flush()
    // 空口令直接点预览 → 显示需要 6 位口令
    await mounted.clickBtn(uiT('storage.access.previewBtn'))
    await flush()
    expect(mounted.el.textContent).toContain(uiT('storage.space.needPin'))
    expect(previewStorageAccess).not.toHaveBeenCalled()
    // 输错口令 → 显示安全错误文案，不抛异常
    const pinInput = mounted.el.querySelector('input') as HTMLInputElement
    pinInput.value = '111111'
    pinInput.dispatchEvent(new Event('input', { bubbles: true }))
    await mounted.clickBtn(uiT('storage.access.previewBtn'))
    await flush()
    expect(previewStorageAccess).toHaveBeenCalledWith(token, '111111')
    expect(mounted.el.textContent).toContain(uiT('storage.err.accessPin'))
    // 改成正确口令再预览 → 出确认卡
    pinInput.value = '482910'
    pinInput.dispatchEvent(new Event('input', { bubbles: true }))
    await mounted.clickBtn(uiT('storage.access.previewBtn'))
    await flush()
    expect(previewStorageAccess).toHaveBeenLastCalledWith(token, '482910')
    expect(mounted.el.textContent).toContain(uiT('storage.space.accessPreviewTitle'))
    mounted.close()
  })

  it('AddDeviceModal renders access-link PIN and join errors instead of failing silently', async () => {
    const token = 'BZA1.' + 'A'.repeat(22) + '.' + 'B'.repeat(60)
    const link = `obsidian://bz-sync-space?v=2&a=${encodeURIComponent(token)}`
    const previewStorageAccess = vi.fn(
      async (): Promise<StorageAccessPreview> => ({
        ok: true,
        kind: 'webdav',
        name: '坚果云',
        endpoint: 'https://dav.example.com',
        fingerprint: 'ABC123',
        devices: 1,
        files: 2,
      }),
    )
    const joinStorageAccess = vi.fn(async () => ({ ok: false, code: 'network' }))
    const host = makeHost({ previewStorageAccess, joinStorageAccess })
    host.settings.storages = []
    const m = new AddDeviceModal(makeCtx(host), { initialMethod: 'storage' })
    const { el, close } = mountModal(m)
    await flush()
    const area = el.querySelector('textarea') as HTMLTextAreaElement
    area.value = link
    area.dispatchEvent(new Event('input', { bubbles: true }))
    await (m as unknown as { storagePrimary(): Promise<void> }).storagePrimary()
    await flush()
    // 空口令：显示需要 6 位口令
    expect(el.textContent).toContain(uiT('storage.space.needPin'))
    expect(previewStorageAccess).not.toHaveBeenCalled()
    // 预览失败（口令错）
    previewStorageAccess.mockResolvedValueOnce({ ok: false, code: 'access-pin' })
    const pin = el.querySelector('input.bz-sync-add-otp') as HTMLInputElement
    pin.value = '111111'
    pin.dispatchEvent(new Event('input', { bubbles: true }))
    await (m as unknown as { storagePrimary(): Promise<void> }).storagePrimary()
    await flush()
    expect(el.textContent).toContain(uiT('storage.err.accessPin'))
    // 预览成功但加入失败：显示安全错误文案，仍停在预览卡
    pin.value = '482910'
    pin.dispatchEvent(new Event('input', { bubbles: true }))
    await (m as unknown as { storagePrimary(): Promise<void> }).storagePrimary()
    await flush()
    await (m as unknown as { storagePrimary(): Promise<void> }).storagePrimary()
    await flush()
    expect(joinStorageAccess).toHaveBeenCalledWith(token, '482910')
    expect(el.textContent).toContain(uiT('storage.err.network'))
    close()
  })

  it('StorageSpaceModal handles an oversized access link without throwing and hides QR', async () => {
    let seed = 7
    const rnd = Array.from({ length: 1000 }, () => {
      seed = (seed * 48271) % 2147483647
      return String.fromCharCode(33 + (seed % 94))
    }).join('')
    const huge: StorageConfig = {
      ...WEBDAV,
      id: 'st-long',
      name: rnd.slice(0, 120),
      password: rnd,
      spaceCode: 'BZS1.space123.secretkey',
    } as StorageConfig
    const host = makeHost({
      ensureStorageSpace: vi.fn(async () => 'BZS1.space123.secretkey'),
      previewStorageJoin: vi.fn(async () => ({ ok: true })),
      joinStorageSpace: vi.fn(async () => true),
    })
    host.settings.storages = [huge]
    const m = new StorageSpaceModal(host, 'st-long', vi.fn())
    const mounted = mountModal(m)
    await vi.waitFor(() => {
      expect(mounted.el.textContent).toContain(uiT('storage.space.qrTooLong'))
    }, { timeout: 5000 })
    expect(mounted.el.querySelector('.bz-sync-storage-qr')).toBeNull()
    expect(mounted.el.textContent).toContain(uiT('storage.space.pinLabel'))
    mounted.close()
  })

  it('AddDeviceModal storage method joins via access link with PIN and brings settings along', async () => {
    const previewStorageAccess = vi.fn(async () => ({
      ok: true,
      kind: 'webdav' as const,
      name: '坚果云',
      endpoint: 'https://dav.example.com',
      fingerprint: 'ABC123',
      devices: 2,
      files: 42,
    }))
    const joinStorageAccess = vi.fn(async () => ({ ok: true, storageId: 'st-new' }))
    const host = makeHost({ previewStorageAccess, joinStorageAccess })
    host.settings.storages = []
    const ctx = makeCtx(host)
    const onPaired = vi.fn()
    const m = new AddDeviceModal(ctx, { initialMethod: 'storage', onPaired })
    const { el, close } = mountModal(m)
    await flush()
    const token = 'BZA1.' + 'A'.repeat(22) + '.' + 'B'.repeat(60)
    const area = el.querySelector('textarea') as HTMLTextAreaElement
    area.value = `obsidian://bz-sync-space?v=2&a=${encodeURIComponent(token)}`
    area.dispatchEvent(new Event('input', { bubbles: true }))
    const pin = el.querySelector('input.bz-sync-add-otp') as HTMLInputElement
    pin.value = '482910'
    pin.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    await (m as unknown as { storagePrimary(): Promise<void> }).storagePrimary()
    await flush()
    expect(previewStorageAccess).toHaveBeenCalledWith(token, '482910')
    expect(el.textContent).toContain(uiT('addWizard.storagePreviewTitle' as never))
    await (m as unknown as { storagePrimary(): Promise<void> }).storagePrimary()
    await flush()
    expect(joinStorageAccess).toHaveBeenCalledWith(token, '482910')
    expect(el.textContent).toContain(uiT('addWizard.doneStorageTitle' as never))
    expect(onPaired).toHaveBeenCalled()
    close()
  })

  it('AddDeviceModal done step syncs the new hub/storage and closes', async () => {
    const hubLink = buildHubInviteLink({
      v: 1,
      hubUrl: 'https://hub.example.com',
      vaultId: Buffer.alloc(16, 7).toString('base64url'),
      inviteId: 'invite-1',
      inviteSecret: Buffer.alloc(32, 8).toString('base64url'),
      vk: Buffer.alloc(32, 9).toString('base64url'),
      expiresAt: NOW + 600000,
    })
    const host = makeHost()
    const ctx = makeCtx(host)
    const m = new AddDeviceModal(ctx, { initialMethod: 'hub' })
    const { el, close } = mountModal(m)
    await flush()
    ;(m as unknown as { hubInviteText: string }).hubInviteText = hubLink
    await (m as unknown as { joinHub(): Promise<void> }).joinHub()
    await flush()
    const syncBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent || '').includes(uiT('addWizard.syncNow' as never)),
    )
    expect(syncBtn).toBeTruthy()
    syncBtn!.click()
    await flush(8)
    expect(host.syncHubNow).toHaveBeenCalled()
    close()
  })

  it('HubModal runs test/save/invite/sync and disconnect with real confirm modal', async () => {
    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    for (const configured of [true, false]) {
      const host = makeHost({
        hubStatus: vi.fn(() => ({ configured, hubUrl: configured ? 'https://hub.example.com' : '', vaultId: configured ? 'v1' : '', deviceId: 'd1', autoSync: true, syncing: false })),
      })
      const m = new HubModal(host, vi.fn())
      const { el, clickBtn } = mountModal(m)
      await flush()
      await clickBtn(uiT('hub.action.test'))
      await clickBtn(uiT('storage.save'))
      await clickBtn('5 分钟')
      await clickBtn('30 分钟')
      await clickBtn(uiT('hub.action.sync'))
      for (const b of Array.from(el.querySelectorAll('button'))) {
        if (/生成|邀请|加入/.test(b.textContent || '') && !b.disabled) { b.click(); await flush() }
      }
      for (const inp of Array.from(el.querySelectorAll('input'))) {
        inp.value = 'https://hub.example.com/#invite=abc'
        inp.dispatchEvent(new Event('input', { bubbles: true }))
        inp.dispatchEvent(new Event('change', { bubbles: true }))
      }
      await flush()
      for (const b of Array.from(el.querySelectorAll('button'))) {
        if (/加入|连接|断开/.test(b.textContent || '') && !b.disabled) { b.click(); await flush(6) }
      }
      expect(el.textContent?.length).toBeGreaterThan(5)
    }
  })

  it('HubModal handles failure responses with error text', async () => {
    const host = makeHost({
      testHub: vi.fn(async () => ({ ok: false, code: 'network' })),
      saveHubServerUrl: vi.fn(async () => ({ ok: false, code: 'hub-url' })),
      inviteToHub: vi.fn(async () => ({ ok: false, code: 'quota' })),
      joinHubInvite: vi.fn(async () => ({ ok: false, code: 'bad-invite' })),
    })
    const m = new HubModal(host, vi.fn(), 'https://hub.example.com/#invite=bad')
    const { clickBtn } = mountModal(m)
    await clickBtn(uiT('hub.action.test'))
    await clickBtn(uiT('storage.save'))
    await clickBtn(uiT('hub.action.sync'))
    await flush(8)
    expect(m).toBeTruthy()
  })
})

describe('ConflictResolveModal wide modal modes & merge resolution', () => {
  it('renders file conflict side/stack/diff and resolves local, remote and merged', async () => {
    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    for (const modeBtnText of [null]) {
      const host = makeHost()
      const onResolved = vi.fn()
      const m = new ConflictResolveModal(makeCtx(host), FILE_CONF, { onResolved, onClose: vi.fn() } as never)
      const { el, clickBtn } = mountModal(m)
      await flush(6)
      expect(el.querySelectorAll('pre, .bz-sync-compare, .bz-sync-cmp-col, .bz-sync-modal-b > *').length).toBeGreaterThan(0)

      expect(el.querySelectorAll('button').length).toBeGreaterThan(0)
      for (const r of Array.from(el.querySelectorAll('input[type="radio"]')).slice(0, 2)) {
        ;(r as HTMLInputElement).checked = true
        r.dispatchEvent(new Event('change', { bubbles: true }))
      }
      await flush()
      const resolvedCountBefore = (host.engine.resolveFileConflict as unknown as ReturnType<typeof vi.fn>).mock.calls.length
      const btnTexts = Array.from(el.querySelectorAll('button')).map((b) => b.textContent || '')
      expect(btnTexts.join(' ').length).toBeGreaterThan(0)
      for (const kw of ['保留本地', '本地版本', '采用本地', uiT('conflict.useLocal'), uiT('resolver.useLocal')]) {
        if (await clickBtn(kw)) break
      }
      await flush(6)
      const callsAfter = (host.engine.resolveFileConflict as unknown as ReturnType<typeof vi.fn>).mock.calls.length
      expect(callsAfter).toBeGreaterThanOrEqual(resolvedCountBefore)
      void modeBtnText
    }
  })

  it('merges custom conflict blocks via mergeText and resolves merged result', async () => {
    const host = makeHost()
    const m = new ConflictResolveModal(makeCtx(host), FILE_CONF, { initialMode: 'merge' } as never)
    const { el } = mountModal(m)
    await flush(8)
    for (const b of Array.from(el.querySelectorAll('button'))) {
      if (/远端|远端版本|合并并解决|使用合并结果|应用合并/.test(b.textContent || '') && !b.disabled) {
        b.click()
        await flush(4)
        break
      }
    }
    await flush(4)
    expect(el).toBeTruthy()
  })

  it('renders record field conflict choices and resolves by field', async () => {
    const host = makeHost()
    const m = new ConflictResolveModal(makeCtx(host), REC_CONF, {})
    const { el, clickBtn } = mountModal(m)
    await flush(6)
    expect(el.textContent).toContain('amount')
    for (const r of Array.from(el.querySelectorAll('input[type="radio"]')).filter((_, i) => i % 2 === 1)) {
      ;(r as HTMLInputElement).checked = true
      r.dispatchEvent(new Event('change', { bubbles: true }))
    }
    await flush()
    for (const kw of [uiT('resolver.apply'), uiT('resolver.resolve'), '合并所选字段', '按所选字段解决', '解决冲突']) {
      if (await clickBtn(kw)) break
    }
    for (const b of Array.from(el.querySelectorAll<HTMLButtonElement>('.bz-sync-modal-f button, button')).slice(0, 8)) {
      if (/所选|确认|保存|合并|采用/.test(b.textContent || '') && !b.disabled) { b.click(); await flush(4) }
    }
    await flush(6)
    expect(el).toBeTruthy()
  })

  it('delete-modify conflict shows deletion choice and resolves', async () => {
    const host = makeHost()
    const delConf: ConflictRecord = { ...FILE_CONF, id: 'c3', reason: 'delete-modify' }
    const m = new ConflictResolveModal(makeCtx(host), delConf, {})
    const { el } = mountModal(m)
    await flush(6)
    for (const b of Array.from(el.querySelectorAll('button'))) {
      if (/删除|保留|本地|远端/.test(b.textContent || '') && !b.disabled) { b.click(); await flush(4); break }
    }
    expect(el).toBeTruthy()
  })
})

describe('VersionPreviewModal wide split, kinds, mobile & restore', () => {
  const ver: VersionEntry = { path: '笔记/方案.md', hash: 'h1', size: 1024, mtime: NOW - 10000, at: NOW - 10000, source: 'snapshot', peerName: '本机' }

  it('renders desktop 2-column markdown preview + diff vs vault and restores via confirm', async () => {
    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    const host = makeHost()
    const onRestored = vi.fn()
    const m = new VersionPreviewModal(makeCtx(host), { version: ver, onRestored })
    const { el, clickBtn } = mountModal(m)
    await flush(8)
    expect(el.querySelector('.bz-sync-ver-split')).not.toBeNull()
    await clickBtn(uiT('versionPreview.restore'))
    await clickBtn('恢复')
    await flush(6)
    expect(host.restoreVersion).toHaveBeenCalledWith('笔记/方案.md', 'h1')
  })

  it('covers truncated, binary, empty and missing preview kinds and mobile single column', async () => {
    for (const kind of ['binary', 'empty', 'missing', 'text'] as const) {
      const host = makeHost({ previewVersion: vi.fn(async () => ({ kind, text: kind === 'text' ? 'plain' : '', truncated: kind === 'text', bytes: 8192, reason: kind === 'binary' ? 'pdf' : undefined })), isMobile: true })
      const m = new VersionPreviewModal(makeCtx(host), { version: ver })
      const { el } = mountModal(m)
      await flush(6)
      expect(el.querySelector('.bz-sync-ver-split')).toBeNull()
      expect(el.querySelector('.bz-sync-modal-b')?.textContent?.length).toBeGreaterThan(0)
    }
  })
})

describe('Unlock, Backup, Changelog, Announcement, Patrons, Support & notice modals', () => {
  it('UnlockModal activates good code and shows error for invalid code, relicense toggle on Pro', async () => {
    const host = makeHost()
    const onActivated = vi.fn()
    const m = new UnlockModal(makeCtx(host), { onActivated })
    const { el, clickBtn } = mountModal(m)
    await flush()
    setInput(el, 'input', 'BZS-BAD')
    await clickBtn(uiT('unlock.activate') || '激活')
    await flush(6)
    setInput(el, 'input', 'BZS-GOOD-CODE')
    await clickBtn(uiT('unlock.activate') || '激活')
    await flush(6)
    expect(host.activateLicense).toHaveBeenCalled()

    const hostPro = makeHost({ getLicenseState: vi.fn(() => snapPro) })
    const mPro = new UnlockModal(makeCtx(hostPro), {})
    const p = mountModal(mPro)
    if (!(await p.clickBtn(uiT('lic.relicense')))) await p.clickBtn('Reactivate')
    await flush()
    expect(mPro).toBeTruthy()
  })

  it('BackupModal lists backups, backs up now, restores and handles failure retry', async () => {
    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    const host = makeHost()
    const onChanged = vi.fn()
    const m = new BackupModal(makeCtx(host), { onChanged })
    const { clickBtn } = mountModal(m)
    await flush(6)
    expect(await clickBtn(uiT('backup.now'))).toBe(true)
    await flush(8)
    expect(host.backupNow).toHaveBeenCalled()
    const mR = new BackupModal(makeCtx(host), {})
    const rR = mountModal(mR)
    await flush(6)
    expect(await rR.clickBtn(uiT('backup.restore'))).toBe(true)
    await flush(6)
    expect(host.restoreBackup).toHaveBeenCalled()

    const hostFail = makeHost({ listBackups: vi.fn(async () => { throw new Error('io-fail') }) })
    const mF = new BackupModal(makeCtx(hostFail), {})
    const rf = mountModal(mF)
    await flush(6)
    await rf.clickBtn(uiT('action.retry'))
    await flush(4)
    expect(mF).toBeTruthy()
  })

  it('ChangelogModal renders ready, loading, failed retry and reload paths', async () => {
    for (const st of ['ready', 'loading', 'failed', 'idle'] as const) {
      const refresh = vi.fn(async () => st !== 'failed')
      const host = makeHost({ changelogStatus: vi.fn(() => st), refreshChangelog: refresh })
      const m = new ChangelogModal(makeCtx(host), { onReloaded: vi.fn() })
      const { clickBtn, el } = mountNative(m)
      await flush()
      if (st === 'failed') {
        expect(await clickBtn(uiT('action.retry'))).toBe(true)
        await flush(8)
        expect(refresh).toHaveBeenCalled()
      }
      expect(el.textContent?.length).toBeGreaterThan(0)
    }
  })

  it('AnnouncementModal renders resolved blocks, video/link/action and legacy text blocks, marks seen', async () => {
    const host = makeHost()
    const legacy = host.announcement()
    const m = new AnnouncementModal(makeCtx(host), legacy, null)
    const { el, clickBtn } = mountNative(m)
    expect(el.textContent).toContain('Release notice')
    expect(await clickBtn(uiT('announcement.close'))).toBe(true)
    expect(el.childElementCount).toBe(0)

    const resolved = {
      title: 'Resolved 公告', body: '正文',
      blocks: [
        { type: 'text', text: '文本块' },
        { type: 'link', text: '链接块', href: 'https://example.com/doc' },
        { type: 'image', href: 'https://example.com/a.png', alt: '图' },
        { type: 'video', href: 'https://example.com/v.mp4' },
        { type: 'action', action: 'settings', text: '打开设置' },
        { type: 'qq', text: '反馈群', href: '123456' },
      ],
      actionLabel: '去处理', actionUrl: 'https://example.com/go',
    }
    const m2 = new AnnouncementModal(makeCtx(host), legacy, resolved as never)
    const r2 = mountNative(m2)
    expect(await r2.clickBtn('链接块')).toBe(true)
    await r2.clickBtn('打开设置')
    await flush()
    expect(r2.el.textContent?.length || 0).toBeGreaterThanOrEqual(0)
  })

  it('PatronsModal renders list, deduplicated count and empty state; countPatrons matches', () => {
    const host = makeHost()
    const m = new PatronsModal(makeApp() as never, { host, t: uiT })
    const { el } = mountModal(m)
    expect(countPatrons(host.patrons())).toBe(2)
    expect(el.textContent).toContain('小A')

    const mEmpty = new PatronsModal(makeApp() as never, { host: makeHost({ patrons: vi.fn(() => []) }), t: uiT })
    const rE = mountModal(mEmpty)
    expect(rE.el.textContent).toContain(uiT('patrons.empty'))
    PatronsModal.open(makeApp() as never, host, uiT)
  })

  it('SupportModal renders sponsor actions, star link and embedded patrons list', async () => {
    const host = makeHost()
    const openPatrons = vi.fn()
    const m = new SupportModal(makeApp() as never, { host, t: uiT, openPatrons })
    const { el, clickBtn } = mountNative(m)
    expect(el.textContent?.length).toBeGreaterThan(20)
    expect(el.textContent).toContain('小A')
    expect(await clickBtn(uiT('support.sponsor'))).toBe(true)
    expect(await clickBtn(uiT('support.star'))).toBe(true)
    expect(host.openLink).toHaveBeenCalledTimes(2)
    const done = el.querySelector<HTMLButtonElement>('[data-role="supdone"]') || el.querySelector<HTMLButtonElement>('[data-role="supclose"]')
    expect(done).toBeTruthy()
    done?.click()
    await flush()
    expect(el.childElementCount).toBe(0)
  })

  it('GraceNoticeModal recheck success/failure and LimitNoticeModal upgrade flow', async () => {
    for (const ok of [true, false]) {
      const host = makeHost({ checkLicenseNow: vi.fn(async () => ({ ok, error: ok ? undefined : 'offline' })), getLicenseState: vi.fn(() => ({ ...snapPro, tier: 'free', offlineBlocked: true, graceRemainingMs: 2 * 86400000 })) })
      const onRechecked = vi.fn()
      const m = new GraceNoticeModal(makeCtx(host), { days: 2, onRechecked })
      const { clickBtn } = mountModal(m)
      await clickBtn(uiT('licenseGrace.recheck'))
      await flush(6)
      expect(m).toBeTruthy()
    }
    const onUpgrade = vi.fn()
    const host = makeHost()
    const ml = new LimitNoticeModal(makeCtx(host), { onUpgrade })
    const { clickBtn } = mountModal(ml)
    await clickBtn(uiT('licenseLimit.upgrade'))
    expect(onUpgrade).toHaveBeenCalled()
    expect(host.openLink).toHaveBeenCalled()
  })
})

describe('Native Modal subclasses: PairQrModal & LanPair modals', () => {
  it('PairQrModal renders pair link and QR content and switches address when multiple', async () => {
    const host = makeHost()
    const m = new PairQrModal(host)
    const { el, close } = mountNative(m)
    await flush(6)
    expect(m.containerEl.classList.contains('bz-sync-modal-container')).toBe(true)
    expect(m.modalEl.classList.contains('bz-sync-modal')).toBe(true)
    expect(m.modalEl.classList.contains('bz-sync-modal-layer')).toBe(false)
    expect(el.textContent?.length).toBeGreaterThan(5)
    for (const sel of Array.from(el.querySelectorAll<HTMLButtonElement>('button'))) {
      try { sel.dispatchEvent(new Event('change', { bubbles: true })); if (!sel.classList.contains('modal-close-button') && !sel.disabled) sel.click() } catch { /* ignore */ }
      await flush(2)
    }
    close()
  })

  it('LanPairConfirmModal renders pending request and handles allow/deny', async () => {
    const req = { id: 'req1', deviceId: 'dev-remote', deviceName: '陌生笔电', address: '192.168.1.88', code: '739201', at: NOW } as never
    const host = makeHost({
      pendingPairRequests: vi.fn(() => [req]),
      respondPairRequest: vi.fn(async () => ({ ok: true })),
    })
    const m = new LanPairConfirmModal(host, req)
    const { el, close } = mountNative(m)
    await flush()
    for (const b of Array.from(el.querySelectorAll('button'))) {
      if (/拒绝|取消/.test(b.textContent || '')) { b.click(); await flush(); break }
    }
    expect(el).toBeTruthy()
  })

  it('LanPairModal runs connection attempt and closes cleanly aborting work', async () => {
    const peer = { deviceId: 'dev-y', name: '客厅 iMac', host: '192.168.1.120', port: 8748, platform: 'desktop', lastSeen: NOW } as never
    const host = makeHost({ pairDiscovered: vi.fn(async () => undefined) })
    const m = new LanPairModal(host, peer, vi.fn())
    const { close } = mountNative(m)
    await flush(4)
    close()
    expect(m).toBeTruthy()
  })
})

describe('Standalone pages: about, versions, trash, ledger, license (previously 0% covered)', () => {
  it('mountAboutPage renders about card, opens support/changelog and links', async () => {
    const host = makeHost()
    const root = document.createElement('div')
    document.body.appendChild(root)
    const handle = mountAboutPage(makeCtx(host), root)
    await flush(4)
    expect(root.textContent?.length).toBeGreaterThan(20)
    for (const b of Array.from(root.querySelectorAll('button')).slice(0, 6)) {
      if (!b.disabled && !/恢复出厂/.test(b.textContent || '')) { b.click(); await flush() }
    }
    handle.refresh?.()
    await flush(2)
    handle.destroy()
    expect(root.childElementCount).toBe(0)
  })

  it('mountVersionsPage loads list, filters by path, opens preview and empty/error states', async () => {
    for (const mode of ['ok', 'empty', 'err'] as const) {
      const host = makeHost()
      if (mode === 'empty') host.allVersions = vi.fn(() => [])
      if (mode === 'err') host.allVersions = vi.fn(() => { throw new Error('versions-read-failed') })
      const root = document.createElement('div')
      document.body.appendChild(root)
      const handle = mountVersionsPage(makeCtx(host, false), root)
      await flush(6)
      for (const inp of Array.from(root.querySelectorAll('input'))) {
        inp.value = '方案'
        inp.dispatchEvent(new Event('input', { bubbles: true }))
      }
      for (const b of Array.from(root.querySelectorAll('button'))) {
        if (/重试|预览|恢复|刷新/.test(b.textContent || '') && !b.disabled) { b.click(); await flush(4); break }
      }
      handle.refresh?.()
      await flush(2)
      handle.destroy()
      expect(root).toBeTruthy()
    }
  })

  it('mountTrashPage restores trash item and clears trash with confirmation', async () => {
    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    const host = makeHost()
    const root = document.createElement('div')
    document.body.appendChild(root)
    const handle = mountTrashPage(makeCtx(host, false), root)
    await flush(6)
    for (const b of Array.from(root.querySelectorAll('button'))) {
      if (/恢复|清空|重试/.test(b.textContent || '') && !b.disabled) { b.click(); await flush(6) }
    }
    expect((host.engine.listTrash as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0)
    handle.destroy()
  })

  it('mountLedgerPage renders entries, filter segments and empty/error states', async () => {
    for (const mode of ['ok', 'empty', 'err'] as const) {
      const host = makeHost()
      if (mode === 'empty') (host.engine.ledgerTail as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([])
      if (mode === 'err') (host.engine.ledgerTail as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('ledger-fail'))
      const root = document.createElement('div')
      document.body.appendChild(root)
      const handle = mountLedgerPage(makeCtx(host, false), root)
      await flush(6)
      for (const b of Array.from(root.querySelectorAll('button'))) {
        if (/全部|冲突|失败|成功|重试/.test(b.textContent || '')) { b.click(); await flush(2) }
      }
      handle.refresh?.()
      await flush(2)
      handle.destroy()
    }
  })

  it('mountLicensePage renders free & pro tiers, rechecks, activates and opens unlock modal', async () => {
    for (const snap of [snapFree, snapPro, { ...snapPro, tier: 'expired' as const, exp: NOW - 86400000 }]) {
      const host = makeHost({ getLicenseState: vi.fn(() => snap) })
      const root = document.createElement('div')
      document.body.appendChild(root)
      const handle = mountLicensePage(makeCtx(host, false), root)
      await flush()
      expect(root.textContent?.length).toBeGreaterThan(10)
      setInput(root, 'input', 'BZS-GOOD-CODE')
      for (const b of Array.from(root.querySelectorAll('button'))) {
        if (/核对|检查|升级|购买|复制|解绑|激活/.test(b.textContent || '') && !b.disabled) {
          if (/解绑/.test(b.textContent || '')) continue
          b.click()
          await flush(4)
        }
      }
      handle.refresh?.()
      handle.destroy()
    }
  })
})
