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
import { newDeviceId, normalizeSettings, defaultSettings, DEFAULT_PORT } from './core/settings'
import { randomHex, sixDigitCode } from './core/crypto'
import { normalizeVaultPath, shouldIgnore } from './core/path'
import type { ConflictRecord, PeerConfig, Settings, SyncState } from './core/types'
import { SyncEngine } from './core/engine'
import { startSyncServer, lanAddresses, keyIdOf, type SyncServer } from './platform/server'
import { PluginStore } from './platform/storage'
import { VaultPort } from './platform/vault-port'
import { createT, type I18nKey, type Lang } from './i18n/strings'
import { SyncCenterModal } from './ui/center'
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
  serverError: string | undefined

  private store!: PluginStore
  private port!: VaultPort
  private statusBarEl: HTMLElement | null = null
  private pairCode: { code: string; expiresAt: number } | null = null
  private engineReady = false
  private starting = false
  private lang: Lang = 'zh'

  override async onload(): Promise<void> {
    await this.loadSettings()
    this.version = this.manifest.version
    this.lang = moment.locale().toLowerCase().startsWith('zh') ? 'zh' : 'en'
    this.t = createT(this.lang)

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
      saveSettings: () => this.saveSettings(),
      http: async (req) => {
        const res = await requestUrl({
          url: req.url,
          method: 'POST',
          headers: req.headers,
          body: req.body,
          throw: false,
        })
        return { status: res.status, text: res.text }
      },
      isMobile: this.isMobile,
      platform: this.isMobile ? 'mobile' : 'desktop',
      deviceName: () => this.settings.deviceName,
      notify: (message, timeout) => new Notice(message, timeout),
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

    this.setupStatusBar()
    this.setupRibbon()
    this.setupCommands()
    this.setupVaultEvents()
    this.addSettingTab(new SyncSettingTab(this, this))

    this.app.workspace.onLayoutReady(() => {
      void this.initEngine()
    })

    this.registerDomEvent(window, 'online', () => {
      if (this.settings.autoSync) void this.engine.syncAll(false)
    })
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

  async saveSettings(): Promise<void> {
    await this.saveData({ version: 1, settings: this.settings })
    this.updateStatus()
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
    if (status.conflicts > 0) {
      this.statusBarEl.setText(t('app.status.conflicts', { n: status.conflicts }))
      this.statusBarEl.addClass('bz-sync-has-conflicts')
    } else {
      this.statusBarEl.removeClass('bz-sync-has-conflicts')
      if (!this.settings.serverEnabled && this.settings.peers.length === 0) {
        this.statusBarEl.setText(t('app.status.off'))
      } else {
        this.statusBarEl.setText(t('app.status.ready'))
      }
    }
    this.statusBarEl.toggleClass('mod-error', Boolean(status.lastError))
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
  }

  async rescan(): Promise<void> {
    await this.engine.scanAll()
    this.notify(this.t('toast.rescanDone'))
    this.updateStatus()
  }

  private async undoLast(): Promise<void> {
    const entries = await this.engine.undo.list()
    const last = entries[0]
    if (!last) {
      this.notify(this.t('toast.undoEmpty'))
      return
    }
    const ok = await this.engine.undoEntry(last.id)
    if (ok) this.notify(this.t('toast.undone', { path: last.path }))
    else this.notify(this.t('toast.undoMissing'))
  }

  // ───────────────────────────── 同步调度 ─────────────────────────────

  async syncAll(): Promise<void> {
    const reports = await this.engine.syncAll(true)
    const failed = reports.find((report) => report.error)
    if (failed?.error) {
      this.notify(this.t('toast.syncFailed', { e: failed.error }), 7000)
    } else if (reports.length > 0) {
      this.notify(this.t('toast.syncDone'))
    }
    this.updateStatus()
  }

  async syncPeer(id: string): Promise<void> {
    const report = await this.engine.syncPeer(id, true)
    if (report.error) this.notify(this.t('toast.syncFailed', { e: report.error }), 7000)
    else this.notify(this.t('toast.syncDone'))
    this.updateStatus()
  }

  async addPeer(peer: PeerConfig): Promise<void> {
    this.settings.peers = [...this.settings.peers.filter((item) => item.id !== peer.id), peer]
    this.engine.resetPeerBase(peer.id)
    await this.saveSettings()
    await this.saveState()
    this.updateStatus()
    window.setTimeout(() => void this.engine.syncPeer(peer.id, true), 200)
  }

  async removePeer(id: string): Promise<void> {
    this.settings.peers = this.settings.peers.filter((peer) => peer.id !== id)
    delete this.state.peers[id]
    await this.saveSettings()
    await this.saveState()
    this.notify(this.t('toast.removePeer'))
    this.updateStatus()
  }

  // ───────────────────────────── 服务与配对 ─────────────────────────────

  ensurePairCode(): { code: string; expiresAt: number } {
    if (!this.pairCode || Date.now() > this.pairCode.expiresAt) return this.refreshPairCode()
    return this.pairCode
  }

  refreshPairCode(): { code: string; expiresAt: number } {
    this.pairCode = { code: sixDigitCode(), expiresAt: Date.now() + 10 * 60_000 }
    return this.pairCode
  }

  addresses(): string[] {
    const os = this.nodeBuiltin('os') as {
      networkInterfaces?: () => Record<string, Array<{ family: string; address: string; internal: boolean }> | undefined>
    } | null
    if (!os || typeof os.networkInterfaces !== 'function') return [`127.0.0.1:${this.server?.port ?? this.settings.port}`]
    const port = this.server?.port ?? this.settings.port
    const list = lanAddresses(() => os.networkInterfaces?.() ?? {})
    if (list.length === 0) return [`127.0.0.1:${port}`]
    return list.map((ip) => `${ip}:${port}`)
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
      const server = await startSyncServer(
        {
          http,
          deviceId: this.state.deviceId,
          deviceName: () => this.settings.deviceName,
          platform: this.isMobile ? 'mobile' : 'desktop',
          encryption: this.settings.encryption,
          getManifest: () => this.engine.manifest(),
          readFile: async (path) => {
            const clean = normalizeVaultPath(path)
            if (!clean || shouldIgnore(clean, { excludeFolders: this.settings.excludeFolders, configDir: this.app.vault.configDir })) {
              throw new Error('path-not-syncable')
            }
            return this.port.read(clean)
          },
          writeFile: (path, bytes) => this.engine.applyIncomingFile(path, bytes),
          deleteFile: (path) => this.engine.applyIncomingDelete(path),
          getData: async (collection, ids) => this.engine.incomingData(collection, ids),
          putData: (collection, entries) => this.engine.applyIncomingData(collection, entries),
          commit: (peerId, req) => this.engine.recordPeerCommit(peerId, req.files, req.data, req.dataDeleted),
          getPairCode: () => this.ensurePairCode(),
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
            }
            return { token, peerId: this.state.deviceId }
          },
          findPeerByKey: (key, encrypted) => {
            for (const peer of this.settings.peers) {
              const expected = encrypted ? keyIdOf(peer.token) : peer.token
              if (expected === key) return { id: peer.id, token: peer.token }
            }
            return null
          },
          acquireLock: () => true,
          releaseLock: () => undefined,
          log: (message) => console.debug(`[bz sync] ${message}`),
        },
        this.settings.port || DEFAULT_PORT,
      )
      this.server = server
      if (server.port !== this.settings.port) {
        this.settings.port = server.port
        await this.saveSettings()
      }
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

  openLogs(): void {
    new LogModal(this).open()
  }

  openSettings(): void {
    const setting = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting
    setting.open()
    setting.openTabById(this.manifest.id)
  }
}
