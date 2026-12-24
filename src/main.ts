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
import { newDeviceId, normalizeSettings, defaultSettings, connectionSignature, DEFAULT_PORT } from './core/settings'
import { randomHex, randomBytes, sixDigitCode, timingSafeEqual } from './core/crypto'
import { toBase64 } from './core/bytes'
import { normalizeVaultPath, shouldIgnore } from './core/path'
import { sha256 } from './core/hash'
import type { ConflictRecord, PeerConfig, Settings, SyncState, VersionEntry } from './core/types'
import type { VersionPreview } from './core/version-preview'
import { SyncEngine } from './core/engine'
import { classifyFailure, peerConnectionState, recordPeerDiagnosis, type Diagnosis } from './core/diagnosis'
import { isSamePeerTarget, markPeerAddressGood, recordPeerDiscovery, selectPeerCandidateAddresses } from './core/peer-address'
import { buildDiagnostics } from './core/diagnostics'
import { writeDiagnosticsFiles } from './platform/diagnostics-export'
import { startSyncServer, keyIdOf, type ServerDeps, type SyncServer } from './platform/server'
import type { ApiDeps } from './platform/api'
import { CANDIDATE_PROBE_TIMEOUT_MS, testPeerCandidates, testPeerConnection } from './platform/diagnose'
import { changePeerAddress as runChangePeerAddress } from './platform/peer-address-actions'
import { diagnosisText, syncErrorReason } from './ui/common'
import { allLanAddresses, hostOfAddress, isPrivateLanIPv4, lanAddresses as usableLanAddresses, type LanAddressView, type NetworkInterfaceMap } from './platform/lan-address'
import { PairSessionStore } from './platform/pair-session'
import { PairRateLimiter } from './platform/pair-rate-limit'
import { ReplayCache } from './platform/replay-cache'
import { SyncLock } from './platform/sync-lock'
import { helloPeer, pairWithPeer, PeerClient, SyncHttpError } from './platform/client'
import { pairWithPeerLan, type LanPairHooks } from './platform/lan-pair-client'
import { LanPairingStore, type LanPairPendingView } from './platform/lan-pairing'
import { WsPeerClient, pairWithPeerWs } from './platform/ws-client'
import { P2pLink, type JoinRoomFn } from './platform/p2p-link'
import { p2pPairPassword, p2pPairRoomId, p2pPassword, p2pRoomId } from './platform/p2p-room'
import { createP2pInboundHandler } from './platform/p2p-adapter'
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
import { P2PModal } from './ui/p2p'
import { ConflictCenterModal, ResolverModal } from './ui/conflicts'
import { LogModal } from './ui/log'
import { SyncSettingTab } from './ui/settings-tab'
import type { SyncHost } from './ui/host'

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
  private p2pLink: P2pLink | null = null
  private p2pRole: 'host' | 'client' | null = null
  private p2pCode = ''
  private p2pPeerId: string | null = null
  private p2pError: string | undefined
  private p2pBackoffTimer: number | null = null
  private p2pBackoffStep = 0
  private p2pStopped = false
  private p2pPairedRemoteId: string | null = null
  private p2pModal: { close(): void } | null = null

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
      isMobile: this.isMobile,
      platform: this.isMobile ? 'mobile' : 'desktop',
      deviceName: () => this.settings.deviceName,
      notify: (message, timeout) => new Notice(message, timeout),
      translate: (key, vars) => this.t(key as I18nKey, vars),
      createWsClient: (opts) => new WsPeerClient(opts),
      createP2pClient: (opts) => {
        const http = this.p2pLink?.http()
        if (!http) throw new Error('p2p-unavailable')
        return new PeerClient({ ...opts, http })
      },
      shouldInitiate: (peer) => {
        if (peer.transport === 'p2p') return this.p2pRole === 'client'
        return peer.hasServer
      },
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
    this.stopP2P()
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
    await this.autoStartP2P()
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
    const failing = status.peers.some((item) => peerConnectionState(item.peer, item.syncing) === 'failed')
    if (status.conflicts > 0) {
      this.statusBarEl.setText(t('app.status.conflicts', { n: status.conflicts }))
      this.statusBarEl.addClass('bz-sync-has-conflicts')
    } else {
      this.statusBarEl.removeClass('bz-sync-has-conflicts')
      if (failing) {
        this.statusBarEl.setText(t('app.status.error'))
      } else if (!this.settings.serverEnabled && this.settings.peers.length === 0) {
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
    this.addCommand({
      id: 'open-p2p',
      name: this.t('p2p.title'),
      callback: () => this.openP2P(),
    })
  }

  openP2P(): void {
    if (this.p2pModal) {
      this.p2pModal.close()
      this.p2pModal = null
      return
    }
    const modal = new P2PModal(this, () => {
      if (this.p2pModal === modal) this.p2pModal = null
    })
    this.p2pModal = modal
    modal.open()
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

  // ───────────────────────────── P2P 近场直连 ─────────────────────────────

  private trysteroJoin: JoinRoomFn | null = null

  private async loadTrystero(): Promise<JoinRoomFn> {
    if (this.trysteroJoin) return this.trysteroJoin
    const mod = await import('@trystero-p2p/mqtt')
    this.trysteroJoin = mod.joinRoom as unknown as JoinRoomFn
    return this.trysteroJoin
  }

  p2pState(): { role: 'host' | 'client' | null; code: string; connected: boolean; peers: string[]; error?: string } {
    const state = this.p2pLink?.state()
    return {
      role: this.p2pRole,
      code: this.p2pCode,
      connected: state?.connected ?? false,
      peers: state?.peers ?? [],
      error: this.p2pError,
    }
  }

  private logP2P(message: string): void {
    console.debug(`[bz sync p2p] ${message}`)
  }

  private async buildP2pLink(roomId: string, password: string): Promise<P2pLink> {
    const join = await this.loadTrystero()
    let hadPeer = false
    const link = new P2pLink(
      { roomId, password, relayUrls: this.settings.p2pRelayUrls },
      join,
      {
        log: (message) => this.logP2P(message),
        onPeerChange: (state) => {
          if (state.connected) {
            hadPeer = true
            this.p2pBackoffStep = 0
          } else if (hadPeer) {
            hadPeer = false
            const pendingRemote = this.p2pPairedRemoteId
            if (pendingRemote) {
              this.p2pPairedRemoteId = null
              void this.switchToPairedP2P(pendingRemote)
            } else {
              this.scheduleP2PBackoff()
            }
          }
          this.updateStatus()
          this.notifyPeersChanged()
        },
      },
    )
    const handler = createP2pInboundHandler(this.syncApiDeps(), {
      pairSessions: this.pairSessions,
      pairRateLimit: this.pairRateLimit,
      replayCache: this.replayCache,
    })
    link.onRequest((req) => handler(req, { peerId: this.p2pPeerId ?? 'p2p' }))
    return link
  }

  /** 已配对的 P2P 设备重载后自动回连；超过一台 P2P 设备时 fail-closed，不挑第一台。 */
  private async autoStartP2P(): Promise<void> {
    if (this.p2pLink || this.p2pStopped || !this.settings.p2pAutoReconnect) return
    const peers = this.settings.peers.filter(
      (peer) => peer.transport === 'p2p' || peer.address.startsWith('p2p:'),
    )
    if (peers.length > 1) {
      this.logP2P('auto reconnect skipped: multiple p2p peers')
      return
    }
    const peer = peers[0]
    if (!peer?.token) return
    const remoteId = peer.id
    const role = this.persistentP2pRole(remoteId)
    await this.openPersistentP2P(peer, remoteId, role)
  }

  /** 固定房角色按 deviceId 字典序稳定划分，两端各自计算一致。 */
  private persistentP2pRole(remoteId: string): 'host' | 'client' {
    return this.state.deviceId < remoteId ? 'host' : 'client'
  }

  /** 主机首次配对完成后，等配对方离开临时房再切固定房，避免提前关掉承载配对响应的通道。 */
  private async switchToPairedP2P(remoteId: string): Promise<void> {
    const peer = this.settings.peers.find((item) => item.id === remoteId && item.token)
    if (!peer) {
      this.scheduleP2PBackoff()
      return
    }
    await this.openPersistentP2P(peer, remoteId, this.persistentP2pRole(remoteId))
  }

  private async openPersistentP2P(peer: PeerConfig, remoteId: string, role: 'host' | 'client'): Promise<void> {
    this.stopP2P()
    this.p2pStopped = false
    this.p2pRole = role
    this.p2pError = undefined
    const roomId = p2pPairRoomId(this.state.deviceId, remoteId, peer.token)
    const password = p2pPairPassword(peer.token)
    let link: P2pLink | null = null
    try {
      link = await this.buildP2pLink(roomId, password)
      link.start()
      this.p2pLink = link
      const peerId = await link.waitForPeer(15_000)
      link.bindDevice(remoteId, peerId)
      this.p2pPeerId = peerId
      this.p2pBackoffStep = 0
      this.logP2P(`p2p persistent ${role} connected to ${remoteId}`)
    } catch (error) {
      link?.close()
      if (this.p2pLink === link) this.p2pLink = null
      this.p2pError = error instanceof Error ? error.message : String(error)
      this.scheduleP2PBackoff()
    }
  }

  /** 首次配对：本机作主机，展示六位码等待对端填入。 */
  async startP2PHost(): Promise<void> {
    this.stopP2P()
    this.p2pStopped = false
    this.p2pRole = 'host'
    this.p2pError = undefined
    const info = this.ensurePairCode()
    this.p2pCode = info.code
    try {
      const link = await this.buildP2pLink(p2pRoomId(info.code), p2pPassword(info.code))
      link.start()
      this.p2pLink = link
      this.notify(this.t('p2p.hostStarted', { code: info.code }))
    } catch (error) {
      this.p2pError = error instanceof Error ? error.message : String(error)
      this.stopP2P()
      throw error
    }
  }

  /** 首次配对：对端作主机，本机填六位码经 P2P 完成配对 v2。 */
  async joinP2P(code: string): Promise<void> {
    if (!/^\d{6}$/.test(code)) throw new Error('p2p-code-invalid')
    this.stopP2P()
    this.p2pStopped = false
    this.p2pRole = 'client'
    this.p2pCode = code
    this.p2pError = undefined
    const link = await this.buildP2pLink(p2pRoomId(code), p2pPassword(code))
    link.start()
    this.p2pLink = link
    try {
      const peerId = await link.waitForPeer(15_000)
      const http = link.http()
      const hello = await helloPeer({ address: `p2p:${peerId}`, http, timeoutMs: 8_000 })
      link.bindDevice(hello.deviceId, peerId)
      this.p2pPeerId = peerId
      const paired = await pairWithPeer({
        address: `p2p:${hello.deviceId}`,
        code,
        deviceId: this.state.deviceId,
        deviceName: this.settings.deviceName,
        platform: this.isMobile ? 'mobile' : 'desktop',
        encryption: this.settings.encryption,
        http,
      })
      const existing = this.settings.peers.find((peer) => peer.id === hello.deviceId)
      if (existing) {
        existing.address = `p2p:${hello.deviceId}`
        existing.transport = 'p2p'
        existing.hasServer = true
      } else {
        this.settings.peers.push({
          id: hello.deviceId,
          name: paired.deviceName,
          address: `p2p:${hello.deviceId}`,
          token: paired.token,
          platform: paired.platform,
          hasServer: true,
          autoSync: true,
          transport: 'p2p',
        })
      }
      await this.saveSettings()
      this.notifyPeersChanged()
      this.notify(this.t('p2p.joined', { name: paired.deviceName }))
      const record = this.settings.peers.find((peer) => peer.id === hello.deviceId)
      if (record?.token) {
        await this.openPersistentP2P(record, hello.deviceId, this.persistentP2pRole(hello.deviceId))
      }
    } catch (error) {
      this.p2pError = error instanceof Error ? error.message : String(error)
      this.stopP2P()
      throw error
    }
  }

  private scheduleP2PBackoff(): void {
    if (this.p2pStopped || this.p2pBackoffTimer !== null) return
    const delays = [1_000, 2_000, 5_000, 10_000, 30_000]
    const delay = delays[Math.min(this.p2pBackoffStep, delays.length - 1)]
    this.p2pBackoffStep += 1
    this.p2pBackoffTimer = window.setTimeout(() => {
      this.p2pBackoffTimer = null
      void this.autoStartP2P()
    }, delay)
  }

  stopP2P(): void {
    this.p2pStopped = true
    this.p2pPairedRemoteId = null
    if (this.p2pBackoffTimer !== null) {
      window.clearTimeout(this.p2pBackoffTimer)
      this.p2pBackoffTimer = null
    }
    this.p2pLink?.close()
    this.p2pLink = null
    this.p2pRole = null
    this.p2pCode = ''
    this.p2pPeerId = null
    this.p2pError = undefined
    this.p2pBackoffStep = 0
  }

  /** HTTP 服务端与 P2P 入站共用同一组引擎依赖；配对/限流/重放/锁实例也是同一份。 */
  private syncApiDeps(): ApiDeps {
    return {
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
      pair: async (info) => {
        const existing = this.settings.peers.find((peer) => peer.id === info.deviceId)
        const token = existing?.token ?? randomHex(24)
        let record = existing
        if (!record) {
          record = {
            id: info.deviceId,
            name: info.deviceName || 'device',
            address: '',
            token,
            platform: info.platform,
            hasServer: false,
            autoSync: true,
          }
          this.settings.peers.push(record)
        }
        const viaP2pHost = Boolean(this.p2pLink) && this.p2pRole === 'host' && this.p2pCode !== ''
        if (viaP2pHost) {
          record.address = `p2p:${info.deviceId}`
          record.transport = 'p2p'
          record.hasServer = false
          this.p2pPairedRemoteId = info.deviceId
        }
        if (!existing) {
          await this.saveSettings()
          this.notify(this.t('toast.paired', { name: info.deviceName }))
          this.updateStatus()
          this.notifyPeersChanged()
        } else if (viaP2pHost) {
          await this.saveSettings()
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
      checkReplay: (peerId, nonce, timestamp) => this.replayCache.accept(peerId, nonce, timestamp),
      syncLock: this.syncLock,
      maxUploadBytes: () => this.settings.maxFileMB * 1024 * 1024,
      log: (message) => console.debug(`[bz sync] ${message}`),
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
        ...this.syncApiDeps(),
        lanPairing: this.lanPairing,
        pairSessions: this.pairSessions,
        pairRateLimit: this.pairRateLimit,
        replayCache: this.replayCache,
        syncLock: this.syncLock,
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
