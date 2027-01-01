// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { h } from '../src/ui/kit'
import { ConfirmDangerModal } from '../src/ui/kit'
import { zh } from '../src/i18n/zh'
import type { TFn } from '../src/i18n'
import type { PageCtx } from '../src/ui/contract'
import type { SyncHost } from '../src/ui/host'
import type { ConflictRecord, LedgerEntry, PeerConfig, StorageConfig, VersionEntry } from '../src/core/types'
import { mountOverviewPage } from '../src/ui/pages/overview'
import { mountDevicesPage } from '../src/ui/pages/devices'
import { mountConflictsPage } from '../src/ui/pages/conflicts'
import { mountRecordsPage } from '../src/ui/pages/records'
import { renderMarkdownSafe } from '../src/ui/desktop-kit'
import { StorageEditModal } from '../src/ui/modals/storage'
import { ConflictResolveModal } from '../src/ui/modals/conflict-resolve'

const uiT: TFn = (key, vars) => {
  let s = (zh as Record<string, string>)[key] ?? key
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split('{' + k + '}').join(String(v))
  return s
}
const enc = new TextEncoder()
const NOW = Date.now()

const LOCAL_MD = '# 双端笔记\n\n本地新增段落：明早十点开会\n共同保留段落\n结尾本地行\n'
const REMOTE_MD = '# 双端笔记\n\n远端新增段落：晚上整理清单\n共同保留段落\n结尾远端行\n'
const BASE_MD = '# 双端笔记\n\n原始段落\n共同保留段落\n'

function makeSettings() {
  const st1: StorageConfig = {
    id: 'st1', kind: 'webdav', name: '坚果云 WebDAV', endpoint: 'https://dav.example.com/dav/bz', root: 'bz', username: 'u', password: 'p',
    autoSync: true, enabled: true, createdAt: NOW - 86400000,
  } as unknown as StorageConfig
  const st2: StorageConfig = {
    id: 'st2', kind: 's3', name: 'S3 归档桶', endpoint: 'https://s3.example.com', root: 'vault', bucket: 'bzvault',
    autoSync: false, enabled: true, createdAt: NOW - 86400000,
  } as unknown as StorageConfig
  const peers: PeerConfig[] = [
    { id: 'peer-1', name: '工作室 iMac', address: '192.168.1.20:8765', token: 't1', platform: 'desktop', autoSync: true, lastSuccessAt: NOW - 30000, lastSeenAt: NOW - 30000 } as PeerConfig,
    { id: 'peer-2', name: '随身笔记本', address: 'p2p:room-abc', token: 't2', platform: 'mobile', autoSync: true, lastSuccessAt: NOW - 7200000 } as PeerConfig,
  ]
  return {
    peers, storages: [st1, st2], autoSync: true, syncBillData: true, deleteGuardPercent: 30, deleteGuardMin: 5,
    versionRetentionDays: 30, conflictStrategy: 'ask', syncIntervalSec: 60, deviceName: 'Windows 主力机', dataRoot: 'bz-data',
  } as unknown as SyncHost['settings']
}

function makeConflicts(): ConflictRecord[] {
  return [
    { id: 'c1', kind: 'file', path: '知识库/双端笔记.md', label: '双端笔记.md', reason: 'both-modified', peerId: 'peer-1', peerName: '工作室 iMac', createdAt: NOW - 120000, localSize: 120, remoteSize: 118, status: 'open' } as ConflictRecord,
    { id: 'c2', kind: 'record', recordId: 'bill-9', label: '账单 #9', path: 'bz-data/bills.json', reason: 'field-conflict', peerId: 'peer-2', peerName: '随身笔记本', createdAt: NOW - 300000, fields: ['amount'], status: 'open' } as unknown as ConflictRecord,
  ]
}

function makeLedgers(): LedgerEntry[] {
  return [
    { at: NOW - 20000, peerId: 'peer-1', peerName: '工作室 iMac', action: 'push', result: 'ok', path: '知识库/同步方案.md', bytes: 2048, detail: '2 个文件已上传' },
    { at: NOW - 90000, peerId: 'peer-2', peerName: '随身笔记本', action: 'pull', result: 'ok', path: '知识库/读书摘录.md', bytes: 5120 },
    { at: NOW - 150000, peerId: 'peer-1', peerName: '工作室 iMac', action: 'conflict', result: 'conflict', path: '知识库/双端笔记.md', detail: '两端同时修改' },
    { at: NOW - 240000, peerId: 'peer-2', peerName: '随身笔记本', action: 'error', result: 'fail', detail: 'P2P 中继握手超时' },
  ] as LedgerEntry[]
}

function makeHost(): SyncHost {
  const settings = makeSettings()
  const stList = settings.storages ?? []
  const conflicts = makeConflicts()
  const ledgers = makeLedgers()
  const versions: VersionEntry[] = [
    { path: '知识库/双端笔记.md', hash: 'h1', size: 1100, mtime: NOW - 3600000, at: NOW - 3600000, source: 'snapshot', peerName: '本机' },
    { path: '知识库/双端笔记.md', hash: 'h2', size: 1040, mtime: NOW - 7200000, at: NOW - 7200000, source: 'pull', peerName: '工作室 iMac' },
    { path: '知识库/别的笔记.md', hash: 'h3', size: 880, mtime: NOW - 9000000, at: NOW - 9000000, source: 'push' },
  ]
  const engine = {
    status: () => ({
      syncing: false, lastSyncAt: NOW - 45000,
      storages: [
        { storage: stList[0], lastError: '', devices: [{ deviceId: 'dev-a', deviceName: 'MacBook Air', rev: 42, isSelf: false }, { deviceId: 'dev-self', deviceName: 'Windows 主力机', rev: 45, isSelf: true }] },
        { storage: stList[1], lastError: 'access-denied', devices: [] },
      ],
      bytes: 1024,
    }),
    listConflicts: () => conflicts.filter((c) => (c.status ?? 'open') === 'open'),
    conflicts: {
      content: async (id: string, side: 'base' | 'local' | 'remote') => {
        if (id === 'c1') {
          const txt = side === 'base' ? BASE_MD : side === 'local' ? LOCAL_MD : REMOTE_MD
          return enc.encode(txt)
        }
        const obj = side === 'base' ? { amount: 10, note: '原始' } : side === 'local' ? { amount: 20, note: '本地账单' } : { amount: 25, note: '远端账单' }
        return enc.encode(JSON.stringify(obj))
      },
    },
    resolveFileConflict: vi.fn(async () => undefined),
    resolveRecordConflict: vi.fn(async () => undefined),
    listTrash: vi.fn(async () => [
      { name: 'trash-a', path: '归档/旧日记.md', size: 3072, at: NOW - 180000 },
      { name: 'trash-b', path: '草稿/临时想法.md', size: 512, at: NOW - 360000 },
    ]),
    restoreTrash: vi.fn(async (name: string) => `还原/${name}.md`),
    clearTrash: vi.fn(async () => undefined),
    ledgerTail: vi.fn(async () => ledgers),
  }
  const host = {
    settings, engine, app: {}, t: uiT as unknown as SyncHost['t'], version: '0.5.0', isMobile: false, server: { port: 8765 }, serverError: '',
    saveSettings: vi.fn(async () => undefined), restartServer: vi.fn(async () => undefined),
    ensurePairCode: () => ({ code: '482915', expiresAt: NOW + 600000 }), refreshPairCode: vi.fn(() => ({ code: '731024', expiresAt: NOW + 600000 })),
    addresses: () => ['192.168.1.5:8765'], pairLink: () => 'http://192.168.1.5:8765/pair', showPairQr: vi.fn(),
    removePeer: vi.fn(async () => undefined), syncPeer: vi.fn(async () => undefined), syncAll: vi.fn(async () => undefined),
    testPeer: vi.fn(async () => ({ ok: true, code: 'ok' })), rescan: vi.fn(async () => undefined),
    pause: vi.fn(), resume: vi.fn(), isPaused: () => false, progress: () => null,
    versionUsage: () => ({ count: 42, bytes: 1048576 }), storageUsage: () => ({ bytes: 2097152, versions: 42, backups: 2 }),
    allVersions: () => versions, previewVersion: vi.fn(async (hash: string) => ({ kind: 'text', text: hash === 'h1' ? '# 双端笔记\n\n旧版本第一行\n历史要点 **加粗**\n' : '# 双端笔记\n\n更早的第二版\n', truncated: false, bytes: 1100 })),
    restoreVersion: vi.fn(async () => undefined), restoreVersions: vi.fn(async () => []),
    hubStatus: () => ({ configured: true, hubUrl: 'https://hub.example.com', vaultId: 'v1', deviceId: 'd1', autoSync: true, syncing: false, lastSyncAt: NOW - 60000 }),
    openHubModal: vi.fn(), updateState: () => ({ checkedAt: NOW, latest: '9.9.9', notified: '', hasUpdate: true }), dismissUpdate: vi.fn(),
    openLink: vi.fn(), toast: vi.fn(), openCenter: vi.fn(), openConflicts: vi.fn(), openSettings: vi.fn(), openVersions: vi.fn(),
    go: vi.fn(), subscribePeersChanged: () => () => undefined,
  } as unknown as SyncHost
  return host
}

function makeCtx(host: SyncHost, extra: Partial<PageCtx> = {}): PageCtx {
  const app = {
    vault: {
      getAbstractFileByPath: (p: string) => (p === '知识库/双端笔记.md' ? { path: p } : null),
      cachedRead: async () => '# 双端笔记\n\n当前库内最新第一行\n库内保留段落\n',
    },
  } as unknown as PageCtx['app']
  return { host, app, t: uiT, openModal: (m: unknown) => (m as { open(): void }).open(), go: vi.fn(), openSettingsGroup: vi.fn(), wide: true, ...extra }
}

const flush = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 10))
  await new Promise((r) => setTimeout(r, 10))
}

const clickBtnByText = (root: ParentNode, text: string): HTMLButtonElement => {
  const btn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim().includes(text))
  if (!btn) throw new Error(`button not found: ${text} in ${root.textContent?.slice(0, 200)}`)
  btn.click()
  return btn
}

beforeAll(() => { Object.assign(globalThis, { createEl: (tag: string) => document.createElement(tag) }) })
afterAll(() => { delete (globalThis as Record<string, unknown>).createEl })

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('wide overview dashboard', () => {
  it('renders integrated status strip with exactly one 立即同步, multi-column cards, no 4 stat tiles, real handlers', async () => {
    const host = makeHost()
    const openDevice = vi.fn()
    const ctx = makeCtx(host, { openDevice })
    const root = document.createElement('div')
    const handle = mountOverviewPage(ctx, root)
    await flush()

    expect(root.querySelector('.bz-sync-ovwide')).toBeTruthy()
    expect(root.querySelector('.bz-sync-ostatus')).toBeTruthy()
    expect(root.querySelector('.bz-sync-vstats4')).toBeNull()
    expect(root.querySelector('.bz-sync-ogrid-top')?.children.length).toBe(2)
    expect(root.querySelector('.bz-sync-ogrid-bot')?.children.length).toBe(2)
    expect(root.querySelector('.bz-sync-activity-card')).toBeTruthy()
    expect(root.querySelector('.bz-sync-telemetry-card')).toBeTruthy()

    const syncBtns = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).filter((b) => b.textContent?.trim() === uiT('action.syncNow'))
    expect(syncBtns.length).toBe(1)
    expect(syncBtns[0]!.classList.contains('bz-sync-vbtn-pri')).toBe(true)
    syncBtns[0]!.click()
    expect(host.syncAll).toHaveBeenCalledTimes(1)

    const devCard = root.querySelector('.bz-sync-odevices')
    expect(devCard?.textContent).toContain('工作室 iMac')
    expect(devCard?.textContent).not.toContain(uiT('ui2.dthisDevice'))
    expect(root.querySelector('.bz-sync-ostatus')?.textContent).toContain(uiT('ui2.donlineDevicesSub', { online: 1, total: 2 }))

    const peerRow = root.querySelector('.bz-sync-odevices .bz-sync-selrow') as HTMLElement
    expect(peerRow).toBeTruthy()
    peerRow.click()
    expect(openDevice).toHaveBeenCalled()

    // 动态表格来自真实 ledgerTail（非空、且时间/动作/路径齐）
    expect(root.querySelectorAll('.bz-sync-otable tbody tr').length).toBeGreaterThanOrEqual(4)
    expect(root.textContent).toContain('知识库/同步方案.md')

    // 存储行点击打开真实 StorageEditModal
    const stSpy = vi.spyOn(StorageEditModal.prototype, 'open').mockImplementation(() => undefined as never)
    ;(root.querySelector('.bz-sync-ostorage [data-stid="st1"]') as HTMLElement).click()
    expect(stSpy).toHaveBeenCalled()

    // 更新横幅按钮接 openLink
    clickBtnByText(root, uiT('update.goDownload'))
    expect(host.openLink).toHaveBeenCalled()

    handle.destroy()
  })

  it('reflects paused state and resume action', async () => {
    const host = makeHost()
    host.isPaused = () => true
    const root = document.createElement('div')
    const handle = mountOverviewPage(makeCtx(host), root)
    await flush()
    expect(root.querySelector('.bz-sync-ostatus')?.textContent).toContain(uiT('ui2.paused'))
    clickBtnByText(root, uiT('ui2.resumeSync'))
    expect(host.resume).toHaveBeenCalled()
    handle.destroy()
  })
})

describe('wide devices master-detail', () => {
  it('renders 4 uniform top buttons (1 pri + 3 outlined default) and master-detail selection', async () => {
    const host = makeHost()
    const onSel = vi.fn()
    const root = document.createElement('div')
    const handle = mountDevicesPage(makeCtx(host), root, { selectedPeerId: 'peer-2', onSelectedPeerChange: onSel })
    await flush()

    const actions = root.querySelector('.bz-sync-dpagehead-acts')
    expect(actions).toBeTruthy()
    const topBtns = Array.from(actions!.querySelectorAll<HTMLButtonElement>(':scope > button'))
    expect(topBtns.length).toBe(4)
    expect(topBtns[0]!.classList.contains('bz-sync-vbtn-pri')).toBe(true)
    for (const b of topBtns.slice(1)) {
      expect(b.classList.contains('bz-sync-vbtn')).toBe(true)
      expect(b.classList.contains('bz-sync-vbtn-ghost')).toBe(false)
      expect(b.classList.contains('bz-sync-vbtn-plain')).toBe(false)
      expect(b.classList.contains('bz-sync-vbtn-grow')).toBe(false)
    }

    expect(root.querySelector('.bz-sync-dmd')).toBeTruthy()
    expect(root.querySelector('.bz-sync-dmd-left [data-self]')).toBeNull()
    expect(root.querySelector('.bz-sync-dpagehead')?.textContent).toContain(uiT('ui2.ddevicesSub', { n: 2, online: 1, members: 2 }))
    expect(root.querySelector('.bz-sync-dpagehead')?.textContent).not.toContain('含本机')
    const rows = Array.from(root.querySelectorAll<HTMLElement>('.bz-sync-dmd-left .bz-sync-selrow[data-pid]'))
    expect(rows.length).toBe(2)
    expect(root.querySelectorAll('.bz-sync-dmd-left .bz-sync-selrow').length).toBe(2)
    expect(rows[1]!.classList.contains('bz-sync-dsel')).toBe(true)
    expect(root.querySelector('.bz-sync-dmd-right')?.textContent).toContain('随身笔记本')

    // 切换选中到第一台设备
    rows[0]!.click()
    await flush()
    expect(onSel).toHaveBeenCalledWith('peer-1')
    const right = root.querySelector('.bz-sync-dmd-right') as HTMLElement
    expect(right.textContent).toContain('工作室 iMac')

    // 测试连接与同步真实调用 host handler
    clickBtnByText(right, uiT('ui2.testThis'))
    await flush()
    expect(host.testPeer).toHaveBeenCalledWith('peer-1')
    expect(right.textContent).toBeTruthy()

    clickBtnByText(right, uiT('ui2.syncThis'))
    await flush()
    expect(host.syncPeer).toHaveBeenCalledWith('peer-1')

    // peer autoSync 开关真实写 settings 并 saveSettings
    const switchBtn = right.querySelector('.bz-sync-switch-peer-auto button[role="switch"]') as HTMLButtonElement
    expect(switchBtn).toBeTruthy()
    switchBtn.click()
    expect(host.settings.peers[0]!.autoSync).toBe(false)
    expect(host.saveSettings).toHaveBeenCalled()

    // 移除走二次确认并调 removePeer
    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    clickBtnByText(right, uiT('ui2.removeThis'))
    await flush()
    expect(host.removePeer).toHaveBeenCalledWith('peer-1')

    handle.destroy()
  })

  it('hides outbound sync/test actions for client-only peers and explains waiting instead of address-invalid', async () => {
    const host = makeHost()
    host.settings.peers = [
      { id: 'phone-1', name: '我的手机', address: '', token: 'tok', platform: 'mobile', hasServer: false, autoSync: true, transport: 'http', lastSuccessAt: NOW - 1000 },
    ]
    const root = document.createElement('div')
    const handle = mountDevicesPage(makeCtx(host), root, { selectedPeerId: 'phone-1' })
    await flush()
    const right = root.querySelector('.bz-sync-dmd-right') as HTMLElement
    expect(right.textContent).toContain(uiT('ui2.clientPeerHint'))
    expect(Array.from(right.querySelectorAll('button')).some((b) => b.textContent?.includes(uiT('ui2.testThis')))).toBe(false)
    expect(Array.from(right.querySelectorAll('button')).some((b) => b.textContent?.includes(uiT('ui2.syncThis')))).toBe(false)
    expect(host.testPeer).not.toHaveBeenCalled()
    handle.destroy()
  })

  it('hides the self row, shows an empty list with self details when no peers exist', async () => {
    const host = makeHost()
    host.settings.peers = []
    const root = document.createElement('div')
    const handle = mountDevicesPage(makeCtx(host), root)
    await flush()
    expect(root.querySelector('.bz-sync-dmd')).toBeTruthy()
    expect(root.querySelector('.bz-sync-dmd-left [data-self]')).toBeNull()
    expect(root.querySelector('.bz-sync-dmd-left')?.textContent).toContain(uiT('ui2.noDevices'))
    expect(root.querySelector('.bz-sync-dmd-right')?.textContent).toContain(uiT('ui2.dthisDevice'))
    handle.destroy()
  })
})

describe('wide conflicts master-detail', () => {
  it('renders left list + rules and right inline diff with 3 switchable views, block merge and wide modal entry', async () => {
    const host = makeHost()
    const root = document.createElement('div')
    const handle = mountConflictsPage(makeCtx(host), root, { selectedPath: '知识库/双端笔记.md' })
    await flush()

    expect(root.querySelector('.bz-sync-dmd')).toBeTruthy()
    const items = Array.from(root.querySelectorAll<HTMLElement>('.bz-sync-dmd-left .bz-sync-selrow[data-cid]'))
    expect(items.length).toBe(2)
    expect(items[0]!.classList.contains('bz-sync-dsel')).toBe(true)
    expect(root.querySelector('.bz-sync-drules')).toBeTruthy()

    // 并排对照默认
    expect(root.querySelector('.bz-sync-dmd-right')?.getAttribute('data-mode')).toBe('side')
    expect(root.querySelectorAll('.bz-sync-diff-cols .bz-sync-difcol').length).toBe(2)
    expect(root.querySelector('.bz-sync-diff-cols')?.textContent).toContain('本地新增段落：明早十点开会')
    expect(root.querySelector('.bz-sync-diff-cols')?.textContent).toContain('远端新增段落：晚上整理清单')

    // 切合并预览
    ;(root.querySelector('.bz-sync-dseg-btn[data-val="merge"]') as HTMLButtonElement).click()
    await flush()
    expect(root.querySelector('.bz-sync-dmd-right')?.getAttribute('data-mode')).toBe('merge')

    // 切上下对照
    ;(root.querySelector('.bz-sync-dseg-btn[data-val="stack"]') as HTMLButtonElement).click()
    await flush()
    expect(root.querySelector('.bz-sync-dmd-right')?.getAttribute('data-mode')).toBe('stack')

    // 切回并排并应用合并（直接调 engine.resolveFileConflict('merge', bytes)）
    ;(root.querySelector('.bz-sync-dseg-btn[data-val="side"]') as HTMLButtonElement).click()
    await flush()
    clickBtnByText(root, uiT('ui2.dapplyMerge'))
    await flush()
    const mergeCalls = (host.engine.resolveFileConflict as unknown as ReturnType<typeof vi.fn>).mock.calls
    const mergeCall = mergeCalls.find((c) => c[1] === 'merge')
    expect(mergeCall).toBeTruthy()
    expect(mergeCall![0]).toBe('c1')
    expect(ArrayBuffer.isView(mergeCall![2]) && (mergeCall![2] as Uint8Array).byteLength > 0).toBe(true)

    // 保留本地 → 二次确认 → resolveFileConflict('local')
    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    clickBtnByText(root, uiT('ui2.dkeepLocal'))
    await flush()
    expect(host.engine.resolveFileConflict).toHaveBeenCalledWith('c1', 'local')

    // 宽弹窗入口
    const modalSpy = vi.spyOn(ConflictResolveModal.prototype, 'open').mockImplementation(() => undefined as never)
    clickBtnByText(root, uiT('ui2.dopenWideModal'))
    expect(modalSpy).toHaveBeenCalled()

    handle.destroy()
  })

  it('handles record conflict field radios and resolveRecordConflict + selectedPath routing', async () => {
    const host = makeHost()
    const root = document.createElement('div')
    const handle = mountConflictsPage(makeCtx(host), root, { selectedPath: 'bz-data/bills.json' })
    await flush()
    expect(root.querySelector('.bz-sync-selrow[data-cid="c2"]')?.classList.contains('bz-sync-dsel')).toBe(true)
    const radios = root.querySelectorAll<HTMLInputElement>('input[type="radio"]')
    expect(radios.length).toBeGreaterThanOrEqual(2)
    radios[1]!.click()
    clickBtnByText(root, uiT('ui2.dapplyMerge'))
    await flush()
    expect(host.engine.resolveRecordConflict).toHaveBeenCalled()

    // 保护规则字段合并开关真实保存
    const sw = root.querySelector('.bz-sync-drules button[role="switch"]') as HTMLButtonElement
    sw.click()
    expect(host.settings.syncBillData).toBe(false)
    expect(host.saveSettings).toHaveBeenCalled()

    handle.destroy()
  })

  it('empty conflicts state renders clean placeholder without errors', async () => {
    const host = makeHost()
    ;(host.engine.listConflicts as unknown as { mockReturnValue: (v: unknown[]) => void }).mockReturnValue?.([])
    ;(host.engine as unknown as { listConflicts: () => ConflictRecord[] }).listConflicts = () => []
    const root = document.createElement('div')
    const handle = mountConflictsPage(makeCtx(host), root)
    await flush()
    expect(root.textContent).toContain(uiT('ui2.noConflictsTitle'))
    handle.destroy()
  })
})

describe('wide records master-detail', () => {
  it('versions: left list + right Markdown preview and diff, restore via confirm, no internal constants', async () => {
    const host = makeHost()
    const root = document.createElement('div')
    const handle = mountRecordsPage(makeCtx(host), root, { sub: 'versions', wide: true, initialPath: '知识库/双端笔记.md' })
    await flush()

    expect(root.querySelector('.bz-sync-dmd')).toBeTruthy()
    const items = Array.from(root.querySelectorAll<HTMLElement>('.bz-sync-dmd-left .bz-sync-selrow[data-key]'))
    expect(items.length).toBe(3)
    expect(items[0]!.classList.contains('bz-sync-dsel')).toBe(true)
    const preview = root.querySelector('.bz-sync-mdpreview') as HTMLElement
    expect(preview).toBeTruthy()
    expect(preview.textContent).toContain('旧版本第一行')
    expect(preview.querySelector('strong')?.textContent).toBe('加粗')

    // 切内容+差异
    ;(root.querySelector('.bz-sync-dseg-btn[data-val="diff"]') as HTMLButtonElement).click()
    await flush()
    expect(root.querySelector('.bz-sync-diff-cols')?.textContent).toContain('当前库内最新第一行')
    expect(root.querySelector('.bz-sync-diff-cols')?.textContent).toContain('旧版本第一行')

    // 恢复走 ConfirmDangerModal → host.restoreVersion
    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    clickBtnByText(root, uiT('ui2.drestoreThisVer'))
    await flush()
    expect(host.restoreVersion).toHaveBeenCalledWith('知识库/双端笔记.md', 'h1')

    // 切到回收站子 tab（点顶部 dseg）
    ;(root.querySelector('.bz-sync-dseg-btn[data-val="trash"]') as HTMLButtonElement).click()
    await flush()
    const trashItems = Array.from(root.querySelectorAll<HTMLElement>('.bz-sync-dmd-left .bz-sync-selrow[data-key]'))
    expect(trashItems.length).toBe(2)
    expect(root.querySelector('.bz-sync-dmd-right')?.textContent).toContain('归档/旧日记.md')
    clickBtnByText(root.querySelector('.bz-sync-dmd-right') as HTMLElement, uiT('ui2.trashRestore'))
    await flush()
    expect(host.engine.restoreTrash).toHaveBeenCalledWith('trash-a')

    // 台账子 tab：右侧 KV 详情，绝无 FREE_QUOTA 常量
    ;(root.querySelector('.bz-sync-dseg-btn[data-val="ledger"]') as HTMLButtonElement).click()
    await flush()
    const ledItems = Array.from(root.querySelectorAll<HTMLElement>('.bz-sync-dmd-left .bz-sync-selrow[data-key]'))
    expect(ledItems.length).toBe(4)
    expect(root.querySelector('.bz-sync-dmd-right .bz-sync-kv')?.textContent?.length).toBeGreaterThan(0)
    for (const forbidden of ['FREE_QUOTA', 'historyDays', 'historyCount', 'Ctrl+,']) {
      expect(root.textContent).not.toContain(forbidden)
    }
    handle.destroy()
  })

  it('versions empty state and selected hash click updates preview', async () => {
    const host = makeHost()
    const root = document.createElement('div')
    const handle = mountRecordsPage(makeCtx(host), root, { sub: 'versions', wide: true })
    await flush()
    const items = Array.from(root.querySelectorAll<HTMLElement>('.bz-sync-selrow[data-key]'))
    items[1]!.click()
    await flush()
    expect(root.querySelector('.bz-sync-mdpreview')?.textContent).toContain('更早的第二版')
    expect(items[1] || root.querySelector('.bz-sync-selrow.bz-sync-dsel')).toBeTruthy()
    expect(root.textContent).not.toMatch(/FREE_QUOTA|historyDays|historyCount/)
    handle.destroy()
  })
})

describe('desktop-kit renderMarkdownSafe', () => {
  it('renders headings, lists, blockquotes, code fences, inline code/bold safely without innerHTML XSS', () => {
    const md = [
      '# 标题一', '', '## 小节', '- 项目 A', '- 项目 B', '1. 步骤一', '2. 步骤二', '> 引用一句话', '---',
      '```js', 'const a = 1 < 2;', '```', '普通段落含 `code` 与 **重点** <script>window.__xss=1</script>',
    ].join('\n')
    const el = renderMarkdownSafe(md)
    expect(el.querySelector('h3')?.textContent).toBe('标题一')
    expect(el.querySelectorAll('ul li').length).toBe(2)
    expect(el.querySelectorAll('ol li').length).toBe(2)
    expect(el.querySelector('blockquote')?.textContent).toContain('引用一句话')
    expect(el.querySelector('hr')).toBeTruthy()
    expect(el.querySelector('pre')?.textContent).toContain('const a = 1 < 2;')
    expect(el.querySelector('.bz-sync-mdcode')?.textContent).toBe('code')
    expect(el.querySelector('strong')?.textContent).toBe('重点')
    expect(el.querySelector('script')).toBeNull()
    expect(el.textContent).toContain('<script>')
  })

  it('helper h builds nodes with events and class arrays cleanly', () => {
    let n = 0
    const el = h('button', { cls: ['a', '', 'b'], events: { click: () => { n++ } } })
    el.click()
    expect(n).toBe(1)
    expect(el.classList.contains('a') && el.classList.contains('b')).toBe(true)
  })
})
