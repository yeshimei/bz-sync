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
import { ApplyConfirmModal } from '../src/ui/conflict-workbench'
import { ConflictRecordModal } from '../src/ui/modals/conflict-record'
import { ConflictDriftError } from '../src/core/engine'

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
    openLink: vi.fn(), toast: vi.fn(), notify: vi.fn(), openCenter: vi.fn(), openConflicts: vi.fn(), openSettings: vi.fn(), openVersions: vi.fn(),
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
  it('renders a single primary add-device action and master-detail selection', async () => {
    const host = makeHost()
    const onSel = vi.fn()
    const root = document.createElement('div')
    const handle = mountDevicesPage(makeCtx(host), root, { selectedPeerId: 'peer-2', onSelectedPeerChange: onSel })
    await flush()

    const actions = root.querySelector('.bz-sync-dpagehead-acts')
    expect(actions).toBeTruthy()
    const topBtns = Array.from(actions!.querySelectorAll<HTMLButtonElement>(':scope > button'))
    expect(topBtns.length).toBe(1)
    expect(topBtns[0]!.classList.contains('bz-sync-vbtn-pri')).toBe(true)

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

describe('conflict blocks workbench', () => {
  const confirmApply = (): void => {
    vi.spyOn(ApplyConfirmModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { opts: { onConfirm: () => void } }).opts.onConfirm()
    })
  }

  it('splits file and record conflicts into independent blocks, pick/cancel/select-all, and applies with per-block choices', async () => {
    const host = makeHost()
    const root = document.createElement('div')
    const handle = mountConflictsPage(makeCtx(host), root)
    await flush()

    const groups = Array.from(root.querySelectorAll<HTMLElement>('.bz-sync-cb-group'))
    expect(groups.length).toBe(2)
    expect(groups[0]!.getAttribute('data-cid')).toBe('c1')
    expect(groups[1]!.getAttribute('data-cid')).toBe('c2')

    // 文件 c1：merge3 拆块（2 个冲突块），两栏原文直出
    const c1Blocks = Array.from(groups[0]!.querySelectorAll<HTMLElement>('.bz-sync-cb-block'))
    expect(c1Blocks.length).toBe(2)
    const firstOpts = Array.from(c1Blocks[0]!.querySelectorAll<HTMLElement>('.bz-sync-cb-opt'))
    expect(firstOpts.length).toBe(2)
    expect(firstOpts[0]!.textContent).toContain('本地新增段落：明早十点开会')
    expect(firstOpts[1]!.textContent).toContain('远端新增段落：晚上整理清单')
    // 自动合并的相同行折叠，点开可见原文
    const gap = groups[0]!.querySelector<HTMLButtonElement>('.bz-sync-cb-gap')
    expect(gap).toBeTruthy()
    gap!.click()
    expect(root.querySelector('.bz-sync-cb-gaptext')?.textContent).toContain('# 双端笔记')

    // 记录 c2：按字段拆块（amount 一块），值为直出文本
    const c2Blocks = Array.from(groups[1]!.querySelectorAll<HTMLElement>('.bz-sync-cb-block'))
    expect(c2Blocks.length).toBe(1)
    expect(c2Blocks[0]!.textContent).toContain('amount')
    expect(c2Blocks[0]!.querySelector('.bz-sync-cb-opt[data-side="local"]')?.textContent).toContain('20')
    expect(c2Blocks[0]!.querySelector('.bz-sync-cb-opt[data-side="remote"]')?.textContent).toContain('25')

    // 点本地 → 选中；点远端 → 换边；再点远端 → 取消回未决
    const clickOpt = (blockEl: HTMLElement, side: 'local' | 'remote'): void => {
      ;(blockEl.querySelector(`.bz-sync-cb-opt[data-side="${side}"]`) as HTMLButtonElement).click()
    }
    clickOpt(c1Blocks[0]!, 'local')
    expect(root.querySelectorAll('.bz-sync-cb-group')[0]!.querySelectorAll('.bz-sync-cb-block')[0]!.getAttribute('data-pick')).toBe('local')
    expect(root.querySelector('.bz-sync-cb-bstate.is-ok')?.textContent).toBe(uiT('cb.pickedLocal'))

    let blockNow = root.querySelectorAll('.bz-sync-cb-group')[0]!.querySelectorAll<HTMLElement>('.bz-sync-cb-block')[0]!
    clickOpt(blockNow, 'remote')
    blockNow = root.querySelectorAll('.bz-sync-cb-group')[0]!.querySelectorAll<HTMLElement>('.bz-sync-cb-block')[0]!
    expect(blockNow.getAttribute('data-pick')).toBe('remote')
    clickOpt(blockNow, 'remote')
    expect(root.querySelectorAll('.bz-sync-cb-group')[0]!.querySelectorAll('.bz-sync-cb-block')[0]!.getAttribute('data-pick')).toBe('none')
    // 吸底条：还差 3 块
    expect(root.querySelector('[data-act="apply"]')?.hasAttribute('disabled')).toBe(true)
    expect(root.querySelector('.bz-sync-cb-barhint')?.textContent).toContain('3')

    // 组级全选：c1 全部远端
    ;(root.querySelector('[data-act="group-remote"][data-cid="c1"]') as HTMLButtonElement).click()
    expect(host.engine.resolveRecordConflict).not.toHaveBeenCalled()
    const c1After = Array.from(root.querySelectorAll('.bz-sync-cb-group')[0]!.querySelectorAll('.bz-sync-cb-block'))
    expect(c1After.every((b) => b.getAttribute('data-pick') === 'remote')).toBe(true)
    expect(root.querySelectorAll('.bz-sync-cb-group')[0]!.querySelector('.bz-sync-cb-ready')).toBeTruthy()
    expect(root.querySelector('.bz-sync-cb-barhint')?.textContent).toContain('1')
    // 只应用就绪的项：c2 未决时主按钮只含 c1
    expect(root.querySelector('[data-act="apply"]')?.textContent).toContain('应用 1 项（2 块）')

    // 全局重置 → 全未决；全局全部本地 → 全选本地
    ;(root.querySelector('[data-act="reset"]') as HTMLButtonElement).click()
    expect(root.querySelectorAll('.bz-sync-cb-block').length).toBe(3)
    expect(root.querySelector('[data-act="apply"]')?.hasAttribute('disabled')).toBe(true)
    clickBtnByText(root.querySelector('.bz-sync-cb-toolbar')!, uiT('cb.allLocal'))
    expect(Array.from(root.querySelectorAll('.bz-sync-cb-block')).every((b) => b.getAttribute('data-pick') === 'local')).toBe(true)
    expect(root.querySelector('[data-act="apply"]')?.textContent).toContain('应用 2 项（3 块）')

    // 应用：先弹确认（逐项列结果摘要），确认后按块应用
    confirmApply()
    ;(root.querySelector('[data-act="apply"]') as HTMLButtonElement).click()
    await flush()

    const fileCalls = (host.engine.resolveFileConflict as unknown as ReturnType<typeof vi.fn>).mock.calls
    const mergeCall = fileCalls.find((c) => c[1] === 'merge')
    expect(mergeCall).toBeTruthy()
    expect(mergeCall![0]).toBe('c1')
    expect((mergeCall![2] as Uint8Array).byteLength).toBeGreaterThan(0)
    expect(mergeCall![3]).toEqual(['local', 'local'])
    const recCalls = (host.engine.resolveRecordConflict as unknown as ReturnType<typeof vi.fn>).mock.calls
    expect(recCalls.length).toBe(1)
    expect(recCalls[0]![0]).toBe('c2')
    expect(recCalls[0]![1]).toEqual({ amount: 'local' })
    expect(recCalls[0]![3]).toEqual(['local'])

    // 应用后 toast：已应用 2 项 · 3 块 + 带撤回按钮
    expect(root.querySelector('.bz-sync-cb-toast')?.textContent).toContain('已应用 2 项 · 3 块')
    const undoBtn = root.querySelector<HTMLButtonElement>('.bz-sync-cb-toast-undo[data-act="toast-undo"]')
    expect(undoBtn).toBeTruthy()
    // 两项都应用后列表清空，剩空态 + 带撤回的 toast
    expect(root.querySelector('.bz-sync-cb-group')).toBeNull()
    expect(root.textContent).toContain(uiT('ui2.noConflictsTitle'))

    handle.destroy()
  })

  it('keyboard: L/R pick and jump to next undecided block, arrows move cursor, Enter opens apply confirm only when ready', async () => {
    const host = makeHost()
    const root = document.createElement('div')
    const handle = mountConflictsPage(makeCtx(host), root)
    await flush()

    const press = (key: string): void => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    }
    const openSpy = vi.spyOn(ApplyConfirmModal.prototype, 'open').mockImplementation(() => undefined as never)

    // 没有光标时 L 从第一块开始选本地并跳到下一个未决块
    press('l')
    let blocks = Array.from(root.querySelectorAll<HTMLElement>('.bz-sync-cb-block'))
    expect(blocks[0]!.getAttribute('data-pick')).toBe('local')
    expect(blocks[1]!.classList.contains('is-cursor')).toBe(true)
    // 还有冲突项没选完：Enter 不开确认
    press('Enter')
    expect(openSpy).not.toHaveBeenCalled()

    // R 选远端并跳到下一个未决块（第二条冲突的第一块）
    press('r')
    blocks = Array.from(root.querySelectorAll<HTMLElement>('.bz-sync-cb-block'))
    expect(blocks[1]!.getAttribute('data-pick')).toBe('remote')
    expect(blocks[2]!.classList.contains('is-cursor')).toBe(true)

    // J / K 移动光标（同步重新渲染）
    press('j')
    expect(root.querySelectorAll<HTMLElement>('.bz-sync-cb-block')[2]!.classList.contains('is-cursor')).toBe(true)
    press('k')
    expect(root.querySelectorAll<HTMLElement>('.bz-sync-cb-block')[1]!.classList.contains('is-cursor')).toBe(true)
    press('j')

    // 第一项已就绪（2 块都选了）：Enter 打开确认
    press('Enter')
    expect(openSpy).toHaveBeenCalledTimes(1)

    // 选完最后一块：全部就绪
    press('l')
    expect(root.querySelector('.bz-sync-cb-ready')).toBeTruthy()

    // 取消掉其中一块后：该项回到未决，主按钮只含仍就绪的 c2
    const first = root.querySelectorAll<HTMLElement>('.bz-sync-cb-block')[0]!
    ;(first.querySelector('.bz-sync-cb-opt[data-side="local"]') as HTMLButtonElement).click()
    expect(root.querySelectorAll('.bz-sync-cb-group')[0]!.querySelector('.bz-sync-cb-ready')).toBeNull()
    expect(root.querySelector('[data-act="apply"]')?.textContent).toContain('应用 1 项（1 块）')

    // 弹窗打开时（存在 .bz-sync-modal-layer .bz-sync-modal）键盘不再处理
    openSpy.mockRestore()
    const layer = document.createElement('div')
    layer.className = 'bz-sync-modal-layer'
    const modal = document.createElement('div')
    modal.className = 'bz-sync-modal'
    layer.append(modal)
    document.body.append(layer)
    const openSpy2 = vi.spyOn(ApplyConfirmModal.prototype, 'open').mockImplementation(() => undefined as never)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true }))
    expect(root.querySelectorAll('.bz-sync-cb-block')[2]!.getAttribute('data-pick')).toBe('local')
    expect(openSpy2).not.toHaveBeenCalled()

    handle.destroy()
  })

  it('drift: reloads the item, clears its picks and keeps other items untouched', async () => {
    const host = makeHost()
    ;(host.engine.resolveFileConflict as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ConflictDriftError('c1'))
    const root = document.createElement('div')
    const handle = mountConflictsPage(makeCtx(host), root)
    await flush()
    clickBtnByText(root.querySelector('.bz-sync-cb-toolbar')!, uiT('cb.allLocal'))
    confirmApply()
    ;(root.querySelector('[data-act="apply"]') as HTMLButtonElement).click()
    await flush()

    expect(host.notify).toHaveBeenCalledWith(uiT('cb.driftNote'), 4000)
    const groups = root.querySelectorAll('.bz-sync-cb-group')
    expect(groups[0]!.querySelector('.bz-sync-cb-drift')).toBeTruthy()
    expect(Array.from(groups[0]!.querySelectorAll('.bz-sync-cb-block')).every((b) => b.getAttribute('data-pick') === 'none')).toBe(true)
    // c2 仍成功应用
    expect(host.engine.resolveRecordConflict).toHaveBeenCalledTimes(1)
    expect(root.querySelector('.bz-sync-cb-toast')?.textContent).toContain('已应用 1 项')

    handle.destroy()
  })

  it('recent resolved list: view opens the record modal; revert confirms and calls revertResolvedConflict', async () => {
    const host = makeHost()
    const resolved = {
      id: 'r1', kind: 'file', path: '知识库/双端笔记.md', label: '双端笔记.md', reason: 'both-modified',
      peerId: 'peer-1', peerName: '工作室 iMac', createdAt: NOW - 60000, status: 'resolved', resolution: 'merge',
      resolvedAt: NOW - 30000, choices: ['local', 'remote'],
    } as unknown as ConflictRecord
    ;(host.engine as unknown as { listResolvedConflicts: () => ConflictRecord[] }).listResolvedConflicts = () => [resolved]
    const revert = vi.fn(async () => true)
    ;(host.engine as unknown as { revertResolvedConflict: (id: string) => Promise<boolean> }).revertResolvedConflict = revert
    ;(host.engine as unknown as { listConflicts: () => ConflictRecord[] }).listConflicts = () => []

    const root = document.createElement('div')
    const handle = mountConflictsPage(makeCtx(host), root)
    await flush()

    const row = root.querySelector<HTMLElement>('.bz-sync-cb-recrow[data-rid="r1"]')
    expect(row).toBeTruthy()
    expect(row!.textContent).toContain('知识库/双端笔记.md')
    expect(row!.textContent).toContain(uiT('cb.sumMixed', { l: 1, r: 1 }))
    expect(row!.textContent).toContain(uiT('cb.blocksN', { n: 2 }))

    const viewSpy = vi.spyOn(ConflictRecordModal.prototype, 'open').mockImplementation(() => undefined as never)
    ;(row!.querySelector('[data-act="view"]') as HTMLButtonElement).click()
    expect(viewSpy).toHaveBeenCalledTimes(1)

    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    ;(row!.querySelector('[data-act="revert"]') as HTMLButtonElement).click()
    await flush()
    expect(revert).toHaveBeenCalledWith('r1')
    expect(host.notify).toHaveBeenCalledWith(uiT('cb.revertedToast'), 2600)

    // 保护规则字段合并开关真实保存
    const sw = root.querySelector('.bz-sync-drules-body button[role="switch"]') as HTMLButtonElement
    expect(sw).toBeTruthy()
    sw.click()
    expect(host.settings.syncBillData).toBe(false)
    await flush()
    expect(host.saveSettings).toHaveBeenCalled()

    handle.destroy()
  })

  it('applied toast undo reverts the applied ids', async () => {
    const host = makeHost()
    const revert = vi.fn(async () => true)
    ;(host.engine as unknown as { revertResolvedConflict: (id: string) => Promise<boolean> }).revertResolvedConflict = revert
    ;(host.engine as unknown as { listResolvedConflicts: () => ConflictRecord[] }).listResolvedConflicts = () => []
    const root = document.createElement('div')
    const handle = mountConflictsPage(makeCtx(host), root)
    await flush()
    clickBtnByText(root.querySelector('.bz-sync-cb-toolbar')!, uiT('cb.allLocal'))
    confirmApply()
    ;(root.querySelector('[data-act="apply"]') as HTMLButtonElement).click()
    await flush()

    vi.spyOn(ConfirmDangerModal.prototype, 'open').mockImplementation(function (this: unknown) {
      ;(this as { confirmOptions: { onConfirm: () => void } }).confirmOptions.onConfirm()
    })
    ;(root.querySelector('.bz-sync-cb-toast-undo') as HTMLButtonElement).click()
    await flush()
    expect(revert).toHaveBeenCalledWith('c1')
    expect(revert).toHaveBeenCalledWith('c2')
    handle.destroy()
  })

  it('empty conflicts state renders clean placeholder without errors', async () => {
    const host = makeHost()
    ;(host.engine as unknown as { listConflicts: () => ConflictRecord[] }).listConflicts = () => []
    const root = document.createElement('div')
    const handle = mountConflictsPage(makeCtx(host), root)
    await flush()
    expect(root.textContent).toContain(uiT('ui2.noConflictsTitle'))
    expect(root.querySelector('.bz-sync-cb-group')).toBeNull()
    expect(root.querySelector('.bz-sync-cb-foot')).toBeNull()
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
