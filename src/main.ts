/**
 * bz sync 插件入口：把 Obsidian 的事件、设置、界面和同步引擎接起来。
 * 引擎与 UI 都不依赖 Obsidian 的具体实现，平台差异只在这一层和 platform/ 里。
 */
import {
  Notice,
  Platform,
  Plugin,
  TFile,
  moment,
  requestUrl,
} from 'obsidian'

import { emptyState } from './core/state'
import { newDeviceId, normalizeSettings, normalizeStorages, defaultSettings, connectionSignature, DEFAULT_PORT } from './core/settings'
import { randomHex, randomBytes, sixDigitCode, timingSafeEqual } from './core/crypto'
import { toBase64 } from './core/bytes'
import { normalizeVaultPath, shouldIgnore } from './core/path'
import { sha256 } from './core/hash'
import type { ConflictRecord, PeerConfig, Settings, StorageConfig, SyncState, VersionEntry } from './core/types'
import type { VersionPreview } from './core/version-preview'
import { SyncEngine } from './core/engine'
import { classifyFailure, peerConnectionState, recordPeerDiagnosis, type Diagnosis } from './core/diagnosis'
import { isSamePeerTarget, markPeerAddressGood, recordPeerDiscovery, selectPeerCandidateAddresses } from './core/peer-address'
import { buildDiagnostics } from './core/diagnostics'
import { writeDiagnosticsFiles } from './platform/diagnostics-export'
import { startSyncServer, keyIdOf, type ServerDeps, type SyncServer } from './platform/server'
import { CANDIDATE_PROBE_TIMEOUT_MS, testPeerCandidates, testPeerConnection } from './platform/diagnose'
import { changePeerAddress as runChangePeerAddress } from './platform/peer-address-actions'
import { diagnosisText, syncErrorReason } from './ui/common'
import { allLanAddresses, hostOfAddress, isPrivateLanIPv4, lanAddresses as usableLanAddresses, type LanAddressView, type NetworkInterfaceMap } from './platform/lan-address'
import { PairSessionStore } from './platform/pair-session'
import { PairRateLimiter } from './platform/pair-rate-limit'
import { ReplayCache } from './platform/replay-cache'
import { SyncLock } from './platform/sync-lock'
import { pairWithPeer, SyncHttpError } from './platform/client'
import { pairWithPeerLan, type LanPairHooks } from './platform/lan-pair-client'
import { LanPairingStore, type LanPairPendingView } from './platform/lan-pairing'
import { WsPeerClient, pairWithPeerWs } from './platform/ws-client'
import { buildPairingLink, checkPairing, normalizePayload } from './core/pairing'
import type { DiscoveredPeer } from './platform/discovery'
import { DiscoveryRegistry } from './core/discovery-registry'
import { LanPairConfirmModal } from './ui/lan-pair'
import { PairQrModal } from './ui/pair-qr'
import { RestoreCenterModal, VersionsModal } from './ui/versions'
import { PluginStore } from './platform/storage'
import { VaultPort } from './platform/vault-port'
import { createT, type I18nKey, type Lang } from './i18n/strings'
import { SyncCenterModal } from './ui/center'
import { ConflictCenterModal, ResolverModal } from './ui/conflicts'
import { LogModal } from './ui/log'
import { SyncSettingTab } from './ui/settings-tab'
import type { SyncHost } from './ui/host'
import type { StorageJoinPreview, StorageSpaceInfo, StorageTestResult } from './ui/host'
import { StorageSpaceModal } from './ui/storage-modals'
import { parseSpaceCodeInput, spaceFingerprint, storageErrorKey } from './ui/storage-ui'
import type { RawHttpRequest, RawHttpResponse } from './platform/raw-http'
import { WebdavStore } from './platform/webdav-store'
import { createSpace, parseSpaceCode } from './platform/storage-crypto'
import { newStorageDeviceState, storageErrorCode, StorageSpace } from './platform/storage-space'

export default class BzSyncPlugin extends Plugin implements SyncHost {
  override settings: Settings = defaultSettings()
  engine!: SyncEngine
  state!: SyncState
  t!: (key: I18nKey, vars?: Record<string, string | number>) => string
  isMobile = Platform.isMobile
  version = '0.1.0'
  server: SyncServer | null = null
  wsServer: { port: number; close(): void } | null = null
  serverError: string | undefined

  private discovery: { close(): void } | null = null
  private discovered = new DiscoveryRegistry()
  private readonly lanPairing = new LanPairingStore({
    ownerDeviceId: () => this.state?.deviceId ?? '',
    hasPeer: (deviceId) => this.settings.peers.some((peer) => peer.id === deviceId),
  })
  private activeLanPair = false
  private readonly shownPairRequests = new Set<string>()
  private activePairConfirmId: string | null = null
  private readonly peerChangeListeners = new Set<() => void>()
  private store!: PluginStore
  private port!: VaultPort
  private statusBarEl: HTMLElement | null = null
  private pairCode: { code: string; expiresAt: number; secret?: string } | null = null
  private readonly pairSessions = new PairSessionStore()
  private readonly pairRateLimit = new PairRateLimiter()
  private readonly replayCache = new ReplayCache()
  private readonly syncLock = new SyncLock()
  private readonly fileCache = new Map<string, { mtime: number; size: number; hash: string; bytes: Uint8Array }>()
  private fileCacheBytes = 0
  private engineReady = false
  private starting = false
  private lang: Lang = 'zh'
  private lastConnectionKey = ''
  private networkSignature = ''

  override async onload(): Promise<void> {
    await this.loadSettings()
    this.version = this.manifest.version
    this.lang = moment.locale().toLowerCase().startsWith('zh') ? 'zh' : 'en'
    this.t = createT(this.lang)
    this.registerObsidianProtocolHandler('bz-sync-pair', (params) => {
      void this.handlePairParams(params)
    })
    this.registerObsidianProtocolHandler('bz-sync-space', (params) => {
      void this.handleSpaceParams(params)
    })

    const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/bz-sync`
    this.port = new VaultPort(this.app)
    this.store = new PluginStore(this.port, `${dir}/.store`)
    const saved = await this.store.readJson<SyncState | null>('state.json', null)
    this.state = saved && saved.deviceId ? saved : emptyState(newDeviceId())
    if (!saved || !saved.deviceId) await this.saveState()

    this.engine = new SyncEngine({
      port: this.port,
      store: this.store,
      configDir: this.app.vault.configDir,
      settings: () => this.settings,
      state: this.state,
      saveState: () => this.saveState(),
      // 引擎自己写的诊断时间戳/自愈地址按内部保存：不触发“设置变化解除停止”
      saveSettings: () => this.saveSettings({ internal: true }),
      http: (req) => this.httpPost(req),
      rawHttp: (req) => this.rawHttp(req),
      isMobile: this.isMobile,
      platform: this.isMobile ? 'mobile' : 'desktop',
      deviceName: () => this.settings.deviceName,
      notify: (message, timeout) => new Notice(message, timeout),
      translate: (key, vars) => this.t(key as I18nKey, vars),
      createWsClient: (opts) => new WsPeerClient(opts),
      notifyConflicts: (count) => this.notify(this.t('toast.conflict', { n: count }), 6000),
      reloadPlugin: async (id) => {
        const plugins = (this.app as unknown as { plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> } }).plugins
        if (!plugins) return
        await plugins.disablePlugin(id)
        await plugins.enablePlugin(id)
      },
      onStatus: () => this.updateStatus(),
      log: (message) => console.debug(`[bz sync] ${message}`),
    })
    this.lastConnectionKey = connectionSignature(this.settings)

    this.setupStatusBar()
    this.setupRibbon()
    this.setupCommands()
    this.setupVaultEvents()
    this.addSettingTab(new SyncSettingTab(this, this))

    this.app.workspace.onLayoutReady(() => {
      void this.initEngine()
    })
    if (!this.isMobile) {
      this.registerInterval(window.setInterval(() => this.watchPairRequests(), 1_000))
    }

    // 前台可见、窗口聚焦、联网恢复后立即重试此前失败的设备（隐藏时由引擎拒绝发起）
    this.registerDomEvent(window, 'online', () => this.engine.resumeRetries())
    this.registerDomEvent(window, 'focus', () => this.engine.resumeRetries())
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible') this.engine.resumeRetries()
    })
    this.watchNetworkChanges()
  }

  override onunload(): void {
    this.engine?.dispose()
    this.stopServer()
  }

  private async initEngine(): Promise<void> {
    if (this.engineReady) return
    this.engineReady = true
    try {
      await this.engine.init()
    } catch (error) {
      console.error('[bz sync] engine init failed', error)
      this.notify(`bz sync: ${String(error)}`, 8000)
    }
    await this.restartServer()
    this.updateStatus()
    if (this.settings.autoSync) this.engine.scheduleSync(3000)
  }

  // ───────────────────────────── 设置与状态 ─────────────────────────────

  private async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as { settings?: unknown } | Settings | null
    const candidate = raw && typeof raw === 'object' && 'settings' in raw ? (raw as { settings: unknown }).settings : raw
    const fallbackName = this.isMobile ? '我的手机' : '我的电脑'
    this.settings = normalizeSettings(candidate, fallbackName)
  }

  async saveSettings(opts: { internal?: boolean } = {}): Promise<void> {
    await this.saveData({ version: 1, settings: this.settings })
    const key = connectionSignature(this.settings)
    if (key !== this.lastConnectionKey) {
      this.lastConnectionKey = key
      // 引擎自愈地址/内部保存只同步签名，不当作用户设置变化去清其他 peer 的退避/停止
      if (!opts.internal) this.engine?.settingsChanged()
    }
    this.updateStatus()
  }

  /** 每 2s 轻量比较网卡快照；地址变化后立即让失败设备重试（整体 ≤3s）。 */
  private watchNetworkChanges(): void {
    this.networkSignature = this.networkSignatureOf()
    this.registerInterval(
      window.setInterval(() => {
        const next = this.networkSignatureOf()
        if (next === this.networkSignature) return
        this.networkSignature = next
        this.engine.resumeRetries()
      }, 2000),
    )
  }

  private networkSignatureOf(): string {
    return this.addressViews()
      .map((view) => `${view.name}|${view.address}|${view.usable}`)
      .sort()
      .join(';')
  }

  private async saveState(): Promise<void> {
    await this.store.writeJson('state.json', this.state)
  }

  private updateStatus(): void {
    if (!this.statusBarEl) return
    const t = this.t
    this.statusBarEl.toggleClass('bz-sync-hidden', !this.settings.showStatusBar)
    if (!this.settings.showStatusBar) return
    const status = this.engine?.status()
    if (!status) {
      this.statusBarEl.setText(t('app.status.ready'))
      return
    }
    if (status.syncing) {
      this.statusBarEl.setText(t('app.status.syncing'))
      this.statusBarEl.removeClass('mod-error')
      return
    }
    // 状态栏只汇总：任一设备最新一次是失败就显示异常样式，不列设备细节
    const failing =
      status.peers.some((item) => peerConnectionState(item.peer, item.syncing) === 'failed') ||
      (status.storages ?? []).some((item) => Boolean(item.storage.lastError))
    if (status.conflicts > 0) {
      this.statusBarEl.setText(t('app.status.conflicts', { n: status.conflicts }))
      this.statusBarEl.addClass('bz-sync-has-conflicts')
    } else {
      this.statusBarEl.removeClass('bz-sync-has-conflicts')
      if (failing) {
        this.statusBarEl.setText(t('app.status.error'))
      } else if (
        !this.settings.serverEnabled &&
        this.settings.peers.length === 0 &&
        (this.settings.storages ?? []).length === 0
      ) {
        this.statusBarEl.setText(t('app.status.off'))
      } else {
        this.statusBarEl.setText(t('app.status.ready'))
      }
    }
    // 只按每设备持久化的最新结果汇总，避免旧的全局 lastError 在测试成功后还留着错误样式
    this.statusBarEl.toggleClass('mod-error', failing)
  }

  private setupStatusBar(): void {
    this.statusBarEl = this.addStatusBarItem()
    this.statusBarEl.addClass('bz-sync-status')
    this.statusBarEl.setText(this.t('app.status.ready'))
    this.registerDomEvent(this.statusBarEl, 'click', () => this.openCenter())
    this.registerDomEvent(this.statusBarEl, 'contextmenu', (event) => {
      event.preventDefault()
      this.openCenter()
    })
  }

  private setupRibbon(): void {
    this.addRibbonIcon('refresh-cw', this.t('app.name'), () => this.openCenter())
  }

  private setupCommands(): void {
    this.addCommand({
      id: 'open-center',
      name: this.t('app.cmd.center'),
      callback: () => this.openCenter(),
    })
    this.addCommand({
      id: 'sync-now',
      name: this.t('app.cmd.sync'),
      callback: () => void this.syncAll(),
    })
    this.addCommand({
      id: 'open-conflicts',
      name: this.t('app.cmd.conflicts'),
      callback: () => this.openConflicts(),
    })
    this.addCommand({
      id: 'open-ledger',
      name: this.t('app.cmd.logs'),
      callback: () => this.openLogs(),
    })
    this.addCommand({
      id: 'undo-last',
      name: this.t('app.cmd.undo'),
      callback: () => void this.undoLast(),
    })
    this.addCommand({
      id: 'rescan',
      name: this.t('settings.maint.rescan'),
      callback: () => void this.rescan(),
    })
    this.addCommand({
      id: 'export-diagnostics',
      name: this.t('app.cmd.exportDiagnostics'),
      callback: () => void this.exportDiagnostics(),
    })
  }

  private setupVaultEvents(): void {
    this.registerEvent(
      this.app.vault.on('create', (file) => {
        if (file instanceof TFile) this.engine?.noteChange('create', file.path)
      }),
    )
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile) this.engine?.noteChange('modify', file.path)
      }),
    )
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (file instanceof TFile) this.engine?.noteChange('delete', file.path)
      }),
    )
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (file instanceof TFile) this.engine?.noteChange('rename', file.path, oldPath)
      }),
    )
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile)) return
        menu.addItem((item) =>
          item
            .setTitle(this.t('versions.menu'))
            .setIcon('history')
            .onClick(() => this.openVersions(file.path)),
        )
      }),
    )
  }

  async rescan(): Promise<void> {
    await this.engine.rescan()
    this.notify(this.t('toast.rescanDone'))
    this.updateStatus()
  }

  private async undoLast(): Promise<void> {
    try {
      const result = await this.engine.undoLatest()
      if (!result.ok || result.count === 0) {
        this.notify(this.t('toast.undoEmpty'))
        return
      }
      if (result.count === 1 && result.paths.length === 1) {
        this.notify(this.t('toast.undone', { path: result.paths[0]! }))
      } else {
        this.notify(this.t('toast.undoneBatch', { n: result.count }))
      }
    } catch {
      // R4：空列表/无记录是 {ok:false}→undoEmpty；异常是写盘/删除/损坏 before 等执行失败，不能再误报「找不到记录」
      this.notify(this.t('toast.undoFailed'), 7000)
    }
  }

  // ───────────────────────────── 同步调度 ─────────────────────────────

  async syncAll(): Promise<void> {
    const reports = await this.engine.syncAll(true)
    const failed = reports.find((report) => report.error)
    if (failed?.error) {
      this.notify(this.syncErrorText(failed.error), 7000)
    } else if (reports.length > 0) {
      this.notify(this.t('toast.syncDone'))
    }
    this.updateStatus()
  }

  async syncPeer(id: string): Promise<void> {
    const report = await this.engine.syncPeer(id, true)
    if (report.error) this.notify(this.syncErrorText(report.error), 7000)
    else this.notify(this.t('toast.syncDone'))
    this.updateStatus()
  }

  private syncErrorText(code: string): string {
    if (code === 'delete-guard') return this.t('toast.deleteGuardShort')
    const raw = code.trim()
    if (raw === 'busy' || raw === 'peer-busy') return this.t('center.busy')
    const key = storageErrorKey(raw)
    if (key) return this.t('toast.syncFailed', { e: this.t(key) })
    return this.t('toast.syncFailed', { e: syncErrorReason(this.t, raw) })
  }

  /** 每设备「测试连接」：按 当前→上次可用→发现候补 顺序短超时预检；成功才把命中地址写为当前+lastGood。 */
  async testPeer(id: string): Promise<Diagnosis> {
    const peer = this.settings.peers.find((item) => item.id === id)
    if (!peer) return { ok: false, code: 'unknown', at: Date.now() }
    const launch = { address: peer.address, token: peer.token }
    const outcome = await testPeerCandidates({
      // R1：明文模式不探测候补（hello.deviceId 未鉴权）；显式修改地址走 changePeerAddress 单独测试
      candidates: selectPeerCandidateAddresses(peer, this.settings.encryption),
      http: (req) => this.httpPost(req),
      token: peer.token,
      deviceId: this.state.deviceId,
      deviceName: this.settings.deviceName,
      platform: this.isMobile ? 'mobile' : 'desktop',
      encryption: this.settings.encryption,
      expectedDeviceId: peer.id,
      timeoutMs: CANDIDATE_PROBE_TIMEOUT_MS,
      now: () => Date.now(),
    })
    const result = outcome.result
    // R2：在飞期间用户改了地址/重配/删了 peer：旧测试结果只回到调用方与外层提示，不 mark/不保存/不动重试
    const current = this.settings.peers.find((item) => item.id === id)
    if (current && isSamePeerTarget(current, launch)) {
      if (result.ok && outcome.address) markPeerAddressGood(current, outcome.address)
      recordPeerDiagnosis(current, result)
      await this.saveSettings({ internal: true })
      this.engine.noteManualTest(id, result)
    }
    const message = result.ok
      ? this.t('center.testOk', {
          name: result.deviceName || peer.name,
          platform: this.t(result.platform === 'mobile' ? 'platform.mobile' : 'platform.desktop'),
        })
      : this.t('center.testFailed', { e: diagnosisText(this.t, result.code) })
    this.notify(message, result.ok ? 4000 : 7000)
    this.updateStatus()
    return result
  }

  /** 设备行「修改地址」：校验 host:port → 保存为用户设置变化 → 只测新地址；成功才写 lastGood。 */
  async changePeerAddress(id: string, rawAddress: string): Promise<Diagnosis> {
    const peer = this.settings.peers.find((item) => item.id === id)
    if (!peer) return { ok: false, code: 'unknown', at: Date.now() }
    const result = await runChangePeerAddress(peer, rawAddress, {
      testAddress: (address) =>
        testPeerConnection({
          address,
          http: (req) => this.httpPost(req),
          token: peer.token,
          deviceId: this.state.deviceId,
          deviceName: this.settings.deviceName,
          platform: this.isMobile ? 'mobile' : 'desktop',
          encryption: this.settings.encryption,
          expectedDeviceId: peer.id,
          timeoutMs: CANDIDATE_PROBE_TIMEOUT_MS,
          now: () => Date.now(),
        }),
      saveUserSettings: () => this.saveSettings(),
      saveInternalSettings: () => this.saveSettings({ internal: true }),
      noteManualTest: (outcome) => this.engine.noteManualTest(id, outcome),
    })
    this.updateStatus()
    return result
  }

  async addPeer(peer: PeerConfig): Promise<void> {
    this.settings.peers = [...this.settings.peers.filter((item) => item.id !== peer.id), peer]
    this.engine.resetPeerBase(peer.id)
    await this.saveSettings()
    await this.saveState()
    this.updateStatus()
    this.notifyPeersChanged()
    window.setTimeout(() => void this.engine.syncPeer(peer.id, true), 200)
  }

  async removePeer(id: string): Promise<void> {
    this.settings.peers = this.settings.peers.filter((peer) => peer.id !== id)
    delete this.state.peers[id]
    await this.engine.forgetPeer(id)
    await this.saveSettings()
    await this.saveState()
    this.notify(this.t('toast.removePeer'))
    this.updateStatus()
    this.notifyPeersChanged()
  }

  // ───────────────────────────── 直连存储（WebDAV） ─────────────────────────────

  private storageWebdav(cfg: StorageConfig): WebdavStore {
    return new WebdavStore({
      url: cfg.endpoint,
      username: cfg.username ?? '',
      password: cfg.password ?? '',
      http: (req) => this.rawHttp(req),
    })
  }

  /** 新增/更新直连存储：归一后保存（密码留空由 normalizeStorages 沿用旧值）；无效返回 null */
  async saveStorage(input: Partial<StorageConfig>): Promise<StorageConfig | null> {
    const previous = this.settings.storages ?? []
    const existing = input.id ? previous.find((item) => item.id === input.id) : undefined
    // 入参是完整归一后的配置（UI 用 normalizeStorages 生成）；整条替换，才能把 allowInsecureHttp / prefix 等清掉。
    // 密码留空由 normalizeStorages 的 previous 继承处理；spaceCode 等未改字段由 UI 从旧配置带上。
    const raw: Record<string, unknown> = { ...input, kind: 'webdav' }
    if (existing) raw.id = existing.id
    const normalized = normalizeStorages([raw], previous)[0]
    if (!normalized) return null
    this.settings.storages = previous.some((item) => item.id === normalized.id)
      ? previous.map((item) => (item.id === normalized.id ? normalized : item))
      : [...previous, normalized]
    await this.saveSettings()
    this.notifyPeersChanged()
    return normalized
  }

  /** 删除直连存储配置与本机同步状态（不动本地文件/远端对象） */
  async removeStorage(id: string): Promise<void> {
    this.settings.storages = (this.settings.storages ?? []).filter((item) => item.id !== id)
    await this.engine.forgetStorage(id)
    await this.saveSettings()
    await this.saveState()
    this.notify(this.t('storage.removed'))
    this.updateStatus()
    this.notifyPeersChanged()
  }

  async testStorage(id: string): Promise<StorageTestResult> {
    const cfg = (this.settings.storages ?? []).find((item) => item.id === id)
    if (!cfg) return { ok: false, code: 'storage-missing' }
    return this.testStorageConfig(cfg)
  }

  /** 测试连接（草稿或已保存配置）：WebdavStore.testConnection 的 MKCOL→PUT→GET→DELETE 探针；只回安全短码 */
  async testStorageConfig(config: StorageConfig): Promise<StorageTestResult> {
    try {
      const store = this.storageWebdav(config)
      await store.testConnection(config.prefix ?? '')
      return { ok: true }
    } catch (error) {
      return { ok: false, code: storageErrorCode(error) }
    }
  }

  async syncStorage(id: string): Promise<void> {
    const cfg = (this.settings.storages ?? []).find((item) => item.id === id)
    if (!cfg) {
      this.notify(this.t('storage.err.storageMissing'), 6000)
      return
    }
    const report = await this.engine.syncStorage(cfg, true)
    if (report.error) this.notify(this.syncErrorText(report.error), 7000)
    else this.notify(this.t('toast.syncDone'))
    this.updateStatus()
    this.notifyPeersChanged()
  }

  /** 创建新空间：生成新空间码并保存；若之前属于别的空间，先清掉旧空间的本机同步状态（不动文件） */
  async createStorageSpace(id: string): Promise<StorageSpaceInfo | null> {
    const cfg = (this.settings.storages ?? []).find((item) => item.id === id)
    if (!cfg) return null
    if (cfg.spaceCode) {
      await this.engine.forgetStorage(id)
    }
    const space = createSpace()
    cfg.spaceCode = space.spaceCode
    delete cfg.lastError
    cfg.lastSyncAt = undefined
    await this.saveSettings()
    this.notifyPeersChanged()
    window.setTimeout(() => void this.engine.syncStorage(cfg, true).then(() => this.updateStatus()), 200)
    return { spaceCode: space.spaceCode, fingerprint: spaceFingerprint(space.spaceCode) }
  }

  /** 只读预览：解析空间码，列远端设备并统计存活文件路径并集；不写本机状态、不保存空间码 */
  async previewStorageJoin(id: string, rawCode: string): Promise<StorageJoinPreview> {
    const cfg = (this.settings.storages ?? []).find((item) => item.id === id)
    if (!cfg) return { ok: false, code: 'storage-missing' }
    const code = parseSpaceCodeInput(rawCode)
    if (!code) return { ok: false, code: 'space-code-invalid' }
    try {
      const parsed = parseSpaceCode(code)
      const local = newStorageDeviceState(parsed.spaceId)
      const space = new StorageSpace({
        store: this.storageWebdav(cfg),
        configId: cfg.id,
        spaceCode: code,
        prefix: cfg.prefix,
        local,
        saveLocal: async () => {},
        now: () => Date.now(),
      })
      const listing = await space.listDeviceManifests()
      const paths = new Set<string>()
      for (const device of listing.devices) {
        for (const [path, meta] of Object.entries(device.manifest.files)) {
          if (!meta.deleted && meta.hash) paths.add(path)
        }
      }
      return { ok: true, spaceCode: code, devices: listing.devices.length, files: paths.size }
    } catch (error) {
      return { ok: false, code: storageErrorCode(error) }
    }
  }

  /** 保存空间码并开始同步；更换空间时清掉旧空间的本机同步状态（不清本库/不动远端） */
  async joinStorageSpace(id: string, rawCode: string): Promise<boolean> {
    const cfg = (this.settings.storages ?? []).find((item) => item.id === id)
    if (!cfg) return false
    const code = parseSpaceCodeInput(rawCode)
    if (!code) return false
    if (cfg.spaceCode !== code) {
      await this.engine.forgetStorage(id)
      const current = (this.settings.storages ?? []).find((item) => item.id === id)
      if (!current) return false
      current.spaceCode = code
      delete current.lastError
      current.lastSyncAt = undefined
      await this.saveSettings()
    }
    this.notifyPeersChanged()
    window.setTimeout(() => void this.engine.syncStorage(cfg, true).then(() => this.updateStatus()), 200)
    return true
  }

  async acceptStorageRollback(storageId: string, deviceId: string): Promise<boolean> {
    const ok = await this.engine.acceptStorageRollback(storageId, deviceId)
    if (ok) this.updateStatus()
    return ok
  }

  /** 设备列表变化（配对添加/移除/深链配对/对端接受请求）时通知已打开的设置页刷新。 */
  subscribePeersChanged(listener: () => void): () => void {
    this.peerChangeListeners.add(listener)
    return () => {
      this.peerChangeListeners.delete(listener)
    }
  }

  private notifyPeersChanged(): void {
    for (const listener of [...this.peerChangeListeners]) {
      try {
        listener()
      } catch {
        /* 设置页刷新失败不影响配对/移除主流程 */
      }
    }
  }

  // ───────────────────────────── 服务与配对 ─────────────────────────────

  ensurePairCode(): { code: string; expiresAt: number; secret?: string } {
    if (!this.pairCode || Date.now() > this.pairCode.expiresAt) return this.refreshPairCode()
    return this.pairCode
  }

  refreshPairCode(): { code: string; expiresAt: number; secret?: string } {
    this.pairCode = {
      code: sixDigitCode(),
      secret: toBase64(randomBytes(32)),
      expiresAt: Date.now() + 10 * 60_000,
    }
    return this.pairCode
  }

  private networkInterfaces(): NetworkInterfaceMap {
    const os = this.nodeBuiltin('os') as { networkInterfaces?: () => NetworkInterfaceMap } | null
    if (!os || typeof os.networkInterfaces !== 'function') return {}
    try {
      return os.networkInterfaces() ?? {}
    } catch {
      return {}
    }
  }

  /** 全部网卡地址及排除原因；「查看全部地址」折叠区用。 */
  addressViews(): LanAddressView[] {
    return allLanAddresses(this.networkInterfaces())
  }

  /** 可供其他设备连接的可用地址（仅私有 IPv4，绝不回退 127.0.0.1）。 */
  addresses(): string[] {
    const port = this.server?.port ?? this.settings.port
    return usableLanAddresses(this.networkInterfaces()).map((entry) => `${entry.address}:${port}`)
  }

  private async httpPost(req: { url: string; method: 'POST'; headers: Record<string, string>; body: string }): Promise<{ status: number; text: string }> {
    const res = await requestUrl({
      url: req.url,
      method: 'POST',
      headers: req.headers,
      body: req.body,
      throw: false,
    })
    return { status: res.status, text: res.text }
  }

  /**
   * 直连 WebDAV 的原始 HTTP（任意 method、二进制 body）：用 Obsidian requestUrl 发，返回 status/headers/bytes。
   * 不自动重试；重试/超时/错误分类由 WebdavStore + RemoteStore 负责。body 复制成独立 ArrayBuffer（不共享视图）。
   */
  private async rawHttp(req: RawHttpRequest): Promise<RawHttpResponse> {
    const headers: Record<string, string> = { ...(req.headers ?? {}) }
    if (req.contentType && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = req.contentType
    }
    let body: string | ArrayBuffer | undefined
    if (typeof req.body === 'string') {
      body = req.body
    } else if (req.body instanceof ArrayBuffer) {
      const buffer = new ArrayBuffer(req.body.byteLength)
      new Uint8Array(buffer).set(new Uint8Array(req.body))
      body = buffer
    } else if (req.body) {
      const buffer = new ArrayBuffer(req.body.length)
      new Uint8Array(buffer).set(req.body)
      body = buffer
    }
    const res = await requestUrl({
      url: req.url,
      method: req.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      throw: false,
    })
    return { status: res.status, headers: res.headers, bytes: new Uint8Array(res.arrayBuffer) }
  }

  private cleanVaultPath(path: string): string {
    const clean = normalizeVaultPath(path)
    if (!clean || shouldIgnore(clean, { excludeFolders: this.settings.excludeFolders, configDir: this.app.vault.configDir })) {
      throw new Error('path-not-syncable')
    }
    return clean
  }

  private async readVaultFile(path: string): Promise<Uint8Array> {
    return this.port.read(this.cleanVaultPath(path))
  }

  /** file-get 每个分块都会来读，按 mtime/size 缓存整文件，避免读放大。 */
  private async readVaultFileCached(path: string): Promise<{ bytes: Uint8Array; hash: string }> {
    const clean = this.cleanVaultPath(path)
    const stat = await this.port.stat(clean)
    if (!stat) throw new Error('file-not-found')
    const hit = this.fileCache.get(clean)
    if (hit && hit.mtime === stat.mtime && hit.size === stat.size) return hit
    const bytes = await this.port.read(clean)
    const result = { mtime: stat.mtime, size: stat.size, hash: sha256(bytes), bytes }
    if (bytes.length <= 8 * 1024 * 1024) {
      const previous = this.fileCache.get(clean)
      if (previous) this.fileCacheBytes -= previous.bytes.length
      this.fileCache.delete(clean)
      this.fileCache.set(clean, result)
      this.fileCacheBytes += bytes.length
      while (this.fileCacheBytes > 32 * 1024 * 1024 && this.fileCache.size > 1) {
        const oldest = [...this.fileCache.keys()][0]
        if (oldest === undefined) break
        const removed = this.fileCache.get(oldest)
        this.fileCache.delete(oldest)
        this.fileCacheBytes -= removed?.bytes.length ?? 0
      }
    }
    return result
  }

  private invalidateVaultFile(path: string): void {
    const cached = this.fileCache.get(path)
    if (!cached) return
    this.fileCacheBytes -= cached.bytes.length
    this.fileCache.delete(path)
  }

  /** 二维码/深链内容：地址 + 一次性六位码 + 本机身份，十分钟内有效。 */
  pairLink(address?: string): string {
    const info = this.ensurePairCode()
    return buildPairingLink({
      v: 2,
      address: address ?? this.addresses()[0] ?? '',
      code: info.code,
      secret: info.secret,
      deviceId: this.state.deviceId,
      deviceName: this.settings.deviceName,
      platform: this.isMobile ? 'mobile' : 'desktop',
      expiresAt: info.expiresAt,
    })
  }

  showPairQr(): void {
    new PairQrModal(this).open()
  }

  /**
   * 空间深链 `obsidian://bz-sync-space?c=…`：解析空间码后打开空间弹层（预填并预览）。
   * 深链只携带空间码；WebDAV 地址/账号需本机已有配置——只有唯一一个存储时直接用它，否则引导去设置。
   */
  private async handleSpaceParams(params: Record<string, string>): Promise<void> {
    const raw = params.c ?? params.code ?? ''
    const code = parseSpaceCodeInput(raw)
    if (!code) {
      this.notify(this.t('storage.join.badLink'), 6000)
      return
    }
    const storages = this.settings.storages ?? []
    if (storages.length === 1) {
      new StorageSpaceModal(this, storages[0]!.id, () => this.updateStatus(), code).open()
      return
    }
    this.notify(this.t('storage.space.needStorage'), 8000)
    this.openSettings()
  }

  /** 手机扫码跳回来时走这里：先校验，再按 WS → HTTP 的顺序配对。 */
  private async handlePairParams(params: Record<string, string>): Promise<void> {
    const payload = normalizePayload(params)
    if (!payload) {
      this.notify(this.t('pair.fail', { e: 'bad-link' }))
      return
    }
    const check = checkPairing(payload, { now: Date.now(), selfDeviceId: this.state.deviceId })
    if (check === 'self') {
      this.notify(this.t('pair.self'))
      return
    }
    if (check !== 'ok') {
      this.notify(this.t('pair.expired'))
      return
    }

    const platform = this.isMobile ? 'mobile' : 'desktop'
    let paired: { token: string; peerId: string; deviceId: string; deviceName: string; platform: 'desktop' | 'mobile' }
    let transport: 'ws' | 'http' = 'ws'
    try {
      paired = await pairWithPeerWs({
        address: payload.address,
        code: payload.code,
        secret: payload.secret,
        deviceId: this.state.deviceId,
        deviceName: this.settings.deviceName,
        platform,
        encryption: this.settings.encryption,
        expectedDeviceId: payload.deviceId,
      })
    } catch {
      try {
        paired = await pairWithPeer({
          address: payload.address,
          code: payload.code,
          secret: payload.secret,
          deviceId: this.state.deviceId,
          deviceName: this.settings.deviceName,
          platform,
          encryption: this.settings.encryption,
          expectedDeviceId: payload.deviceId,
          http: (req) => this.httpPost(req),
        })
        transport = 'http'
      } catch (error) {
        this.notify(this.t('pair.fail', { e: diagnosisText(this.t, classifyFailure(error)) }), 7000)
        return
      }
    }

    const existing = this.settings.peers.find((peer) => peer.id === payload.deviceId)
    if (existing) {
      existing.token = paired.token
      existing.address = payload.address
      existing.transport = transport
      existing.hasServer = true
      await this.saveSettings()
      this.updateStatus()
      this.notifyPeersChanged()
    } else {
      await this.addPeer({
        id: payload.deviceId,
        name: payload.deviceName,
        address: payload.address,
        token: paired.token,
        platform: payload.platform,
        hasServer: true,
        autoSync: true,
        transport,
      })
    }
    this.notify(this.t('pair.success', { name: payload.deviceName }))
  }

  private nodeBuiltin(name: string): unknown {
    const req = (window as unknown as { require?: (id: string) => unknown }).require
    if (typeof req !== 'function') return null
    try {
      return req(name)
    } catch {
      return null
    }
  }

  private stopServer(): void {
    if (this.discovery) {
      this.discovery.close()
      this.discovery = null
    }
    if (this.wsServer) {
      this.wsServer.close()
      this.wsServer = null
    }
    if (this.server) {
      this.server.close()
      this.server = null
    }
  }

  async restartServer(): Promise<void> {
    if (this.starting) return
    this.stopServer()
    this.serverError = undefined
    if (!this.settings.serverEnabled || this.isMobile) {
      this.updateStatus()
      return
    }
    const http = this.nodeBuiltin('http')
    if (!http) {
      this.serverError = 'node-http-unavailable'
      this.updateStatus()
      return
    }
    this.starting = true
    try {
      const deps: ServerDeps = {
        http,
        deviceId: this.state.deviceId,
        deviceName: () => this.settings.deviceName,
        platform: this.isMobile ? 'mobile' : 'desktop',
        encryption: this.settings.encryption,
        getManifest: () => this.engine.manifest(),
        readFile: (path) => this.readVaultFile(path),
        readFileCached: (path) => this.readVaultFileCached(path),
        writeFile: async (path, bytes, peerId) => {
          await this.engine.applyIncomingFile(path, bytes, peerId)
          this.invalidateVaultFile(normalizeVaultPath(path))
        },
        deleteFile: async (path, peerId) => {
          await this.engine.applyIncomingDelete(path, peerId)
          this.invalidateVaultFile(normalizeVaultPath(path))
        },
        getData: async (collection, ids) => this.engine.incomingData(collection, ids),
        putData: (collection, entries) => this.engine.applyIncomingData(collection, entries),
        commit: (peerId, req) => this.engine.recordPeerCommit(peerId, req.files, req.data, req.dataDeleted),
        getPairCode: () => this.ensurePairCode(),
        hasPeer: (deviceId) => this.settings.peers.some((peer) => peer.id === deviceId),
        lanPairing: this.lanPairing,
        pair: async (info) => {
          const existing = this.settings.peers.find((peer) => peer.id === info.deviceId)
          const token = existing?.token ?? randomHex(24)
          if (!existing) {
            this.settings.peers.push({
              id: info.deviceId,
              name: info.deviceName || 'device',
              address: '',
              token,
              platform: info.platform,
              hasServer: false,
              autoSync: true,
            })
            await this.saveSettings()
            this.notify(this.t('toast.paired', { name: info.deviceName }))
            this.updateStatus()
            this.notifyPeersChanged()
          }
          return { token, peerId: this.state.deviceId }
        },
        findPeerByKey: (key, encrypted) => {
          for (const peer of this.settings.peers) {
            const expected = encrypted ? keyIdOf(peer.token) : peer.token
            if (timingSafeEqual(expected, key)) return { id: peer.id, token: peer.token }
          }
          return null
        },
        pairSessions: this.pairSessions,
        pairRateLimit: this.pairRateLimit,
        replayCache: this.replayCache,
        syncLock: this.syncLock,
        checkReplay: (peerId, nonce, timestamp) => this.replayCache.accept(peerId, nonce, timestamp),
        maxUploadBytes: () => this.settings.maxFileMB * 1024 * 1024,
        log: (message) => console.debug(`[bz sync] ${message}`),
      }
      const server = await startSyncServer(deps, this.settings.port || DEFAULT_PORT)
      this.server = server
      if (this.settings.wsEnabled !== false) {
        try {
          // 动态 import：ws-server 只在桌面端加载，手机端不会执行握手/帧解析代码。
          const { attachWsServer } = await import('./platform/ws-server')
          this.wsServer = attachWsServer(deps, server.raw)
        } catch (error) {
          console.error('[bz sync] ws server failed', error)
          this.serverError = error instanceof Error ? error.message : String(error)
        }
      }
      if (server.port !== this.settings.port) {
        this.settings.port = server.port
        await this.saveSettings()
      }
      if (this.settings.discoveryEnabled !== false) this.startDiscovery()
      await this.engine.ledger.append({
        at: Date.now(),
        peerId: '',
        peerName: '',
        action: 'server-start',
        result: 'ok',
        detail: `port ${server.port}`,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.serverError = message
      console.error('[bz sync] server start failed', error)
    } finally {
      this.starting = false
      this.updateStatus()
    }
  }

  private startDiscovery(): void {
    if (this.discovery || !this.server) return
    const dgram = this.nodeBuiltin('dgram')
    if (!dgram) return
    void (async () => {
      try {
        const { startDiscovery } = await import('./platform/discovery')
        this.discovery = startDiscovery({
          dgram,
          deviceId: this.state.deviceId,
          deviceName: this.settings.deviceName,
          platform: this.isMobile ? 'mobile' : 'desktop',
          serverPort: this.server?.port ?? this.settings.port,
          networkInterfaces: () => this.networkInterfaces(),
          onPeer: (peer) => this.onDiscovered(peer),
          log: (message) => console.debug(`[bz sync] ${message}`),
        })
      } catch (error) {
        console.error('[bz sync] discovery failed', error)
      }
    })()
  }

  private onDiscovered(peer: DiscoveredPeer): void {
    this.discovered.add(peer)
    const known = this.settings.peers.find((item) => item.id === peer.deviceId)
    if (!known) return
    // UDP 未鉴权：只把私有 IPv4 的合法候选记为候补（lastDiscoveredAddress），绝不直接写当前 address
    const changed =
      isPrivateLanIPv4(hostOfAddress(peer.address)) && recordPeerDiscovery(known, peer.address)
    known.lastSeenAt = peer.lastSeenAt
    if (changed) void this.saveSettings().then(() => this.updateStatus())
  }

  /** 最近 30 秒内还在广播、且不是自己的设备（按 deviceId 去重）。 */
  discoveredPeers(): DiscoveredPeer[] {
    return this.discovered.list(Date.now()).filter((peer) => peer.deviceId !== this.state.deviceId)
  }

  private watchPairRequests(): void {
    if (this.isMobile) return
    const pending = this.lanPairing.listPending()
    const pendingIds = new Set(pending.map((request) => request.id))
    for (const id of [...this.shownPairRequests]) {
      if (!pendingIds.has(id)) this.shownPairRequests.delete(id)
    }
    // M1：同一时刻最多一个确认弹层；已有弹层未释放时新请求合并排队（由 store maxPending 限制），不叠弹窗
    if (this.activePairConfirmId) {
      // 若旧弹层对应请求已过期/消失，等它的关闭回调或 1s 过期定时器释放占位
      return
    }
    const next = pending.find((request) => !this.shownPairRequests.has(request.id))
    if (!next) return
    this.shownPairRequests.add(next.id)
    this.activePairConfirmId = next.id
    new LanPairConfirmModal(this, next).open()
  }

  pendingPairRequests(): LanPairPendingView[] {
    return this.lanPairing.listPending()
  }

  async respondPairRequest(id: string, allow: boolean): Promise<{ ok: boolean; error?: string }> {
    const result = allow ? this.lanPairing.allow(id) : this.lanPairing.reject(id)
    this.shownPairRequests.delete(id)
    if (this.activePairConfirmId === id) this.activePairConfirmId = null
    // 让当前弹层先完成关闭/重绘，再异步开启下一个待确认请求，避免重叠弹窗
    if (result.ok) window.setTimeout(() => this.watchPairRequests(), 0)
    return result
  }

  /** S7 发现一键配对请求端：先 hello 核对发现身份，允许后落 peer（默认 WS）并启动首次同步。 */
  async pairDiscovered(peer: DiscoveredPeer, hooks: LanPairHooks = {}): Promise<void> {
    if (this.isMobile) throw new SyncHttpError('pair-mobile-unsupported')
    if (this.activeLanPair) throw new SyncHttpError('pair-busy')
    if (peer.deviceId === this.state.deviceId) throw new SyncHttpError('pair-self')
    if (this.settings.peers.some((item) => item.id === peer.deviceId)) throw new SyncHttpError('already-paired')
    this.activeLanPair = true
    try {
      const result = await pairWithPeerLan({
        address: peer.address,
        http: (req) => this.httpPost(req),
        deviceId: this.state.deviceId,
        deviceName: this.settings.deviceName,
        platform: this.isMobile ? 'mobile' : 'desktop',
        expectedDeviceId: peer.deviceId,
        requestCode: hooks.requestCode,
        onStatus: hooks.onStatus,
        signal: hooks.signal,
      })
      // H2：落 peer 只用发现记录并经 hello + 解密响应双重校验过的 deviceId，不信任响应里的任意 peerId
      await this.addPeer({
        id: peer.deviceId,
        name: result.deviceName || peer.deviceName,
        address: peer.address,
        token: result.token,
        platform: result.platform,
        hasServer: true,
        autoSync: true,
        transport: 'ws',
      })
      this.notify(this.t('pair.success', { name: result.deviceName || peer.deviceName }))
    } finally {
      this.activeLanPair = false
    }
  }

  async cleanResolved(): Promise<void> {
    const before = this.engine.conflicts.list().length
    await this.engine.conflicts.clearResolved()
    const after = this.engine.conflicts.list().length
    this.notify(this.t('toast.cleanDone', { n: before - after }))
    this.updateStatus()
  }

  async gc(): Promise<void> {
    await this.engine.gcBlobs()
    this.notify(this.t('toast.gcDone'))
  }

  /** 导出脱敏诊断：markdown + json 写到插件目录的 diagnostics/ 下，提示所在目录。 */
  async exportDiagnostics(): Promise<void> {
    try {
      const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/bz-sync`
      const now = Date.now()
      const ledger = await this.engine.ledger.tail(2000)
      const proc = this.nodeBuiltin('process') as { platform?: string } | null
      const output = buildDiagnostics({
        generatedAt: now,
        version: this.manifest.version,
        platform: this.isMobile ? 'mobile' : 'desktop',
        os: proc?.platform,
        port: this.server?.port ?? this.settings.port,
        serverEnabled: this.settings.serverEnabled,
        serverRunning: Boolean(this.server),
        wsEnabled: this.settings.wsEnabled,
        discoveryEnabled: this.settings.discoveryEnabled,
        encryption: this.settings.encryption,
        autoSync: this.settings.autoSync,
        syncIntervalSec: this.settings.syncIntervalSec,
        deviceName: this.settings.deviceName,
        addresses: this.addressViews().map((view) => ({
          name: view.name,
          address: view.address,
          usable: view.usable,
          ...(view.reason ? { reason: view.reason } : {}),
        })),
        peers: this.settings.peers.map((peer) => ({
          name: peer.name,
          platform: peer.platform,
          address: peer.address,
          transport: peer.transport,
          lastSyncAt: peer.lastSyncAt,
          lastSuccessAt: peer.lastSuccessAt,
          lastFailure: peer.lastFailure
            ? { code: peer.lastFailure.code, at: peer.lastFailure.at }
            : undefined,
        })),
        errors: ledger
          .filter((entry) => entry.action === 'error' && entry.result === 'fail')
          .map((entry) => ({ at: entry.at, peerName: entry.peerName, detail: entry.detail })),
        serverError: this.serverError,
      })
      const written = await writeDiagnosticsFiles(this.port, dir, output, now)
      this.notify(this.t('toast.diagnosticsExported', { path: `${written.folder}/` }), 8000)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.notify(this.t('toast.diagnosticsFailed', { e: message }), 7000)
    }
  }

  notify(message: string, timeout = 4000): void {
    new Notice(message, timeout)
  }

  // ───────────────────────────── 界面入口 ─────────────────────────────

  openCenter(): void {
    new SyncCenterModal(this).open()
  }

  openConflicts(): void {
    new ConflictCenterModal(this).open()
  }

  openResolver(conflict: ConflictRecord): void {
    new ResolverModal(this, conflict).open()
  }

  fileVersions(path: string): VersionEntry[] {
    return this.engine.fileVersions(path)
  }

  allVersions(): VersionEntry[] {
    return this.engine.allVersions()
  }

  versionUsage(): { count: number; bytes: number } {
    return this.engine.versionUsage()
  }

  previewVersion(hash: string): Promise<VersionPreview> {
    return this.engine.previewVersion(hash)
  }

  async restoreVersion(path: string, hash: string): Promise<void> {
    await this.engine.restoreVersion(path, hash)
  }

  restoreVersions(
    items: Array<{ path: string; hash: string }>,
  ): Promise<Array<{ path: string; hash: string; ok: boolean; error?: string }>> {
    return this.engine.restoreVersions(items)
  }

  openVersions(path: string): void {
    new VersionsModal(this, path).open()
  }

  openRestoreCenter(): void {
    new RestoreCenterModal(this).open()
  }

  openLogs(): void {
    new LogModal(this).open()
  }

  openSettings(): void {
    const setting = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting
    setting.open()
    setting.openTabById(this.manifest.id)
  }

  registerWindowInterval(handle: number): void {
    this.registerInterval(handle)
  }
}
