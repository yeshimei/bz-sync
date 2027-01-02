
import { requestUrl as obsRequestUrl } from 'obsidian'
import { HubPeerTransport, hubPeerId } from './platform/hub-transport'
import type { HubBlobHttpFn } from './platform/hub-blob-client'
import { fromBase64Url, normalizeHubUrl, toBase64Url } from './core/hub-protocol'
import {
  HubApiError,
  extractHubErrorCode,
  hubAdminCreateVault,
  hubEnrollFromLink,
  hubErrorI18nKey,
  hubHealth,
  hubRequestInviteLink,
} from './platform/hub-client'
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

import { planStateLoad, readInstallId, sidecarStateFile, STATE_FILE_OWN, type InstallStorage } from './core/device-install'
import {
  newDeviceId,
  normalizeSettings,
  normalizeStorages,
  defaultSettings,
  connectionSignature,
  DEFAULT_MAX_FILE_MB,
  DEFAULT_PORT,
  MAX_FILE_LIMIT_MB,
  normalizeQuotaMB,
} from './core/settings'

import { randomHex, randomBytes, sixDigitCode, timingSafeEqual } from './core/crypto'
import { toBase64, utf8Encode, utf8Decode } from './core/bytes'
import { normalizeVaultPath, shouldIgnore } from './core/path'
import { sha256 } from './core/hash'
import type { ConflictRecord, PeerConfig, Settings, StorageConfig, SyncState, VersionEntry } from './core/types'

import type { VersionPreview } from './core/version-preview'
import { SyncEngine } from './core/engine'
import { classifyFailure, peerConnectionState, recordPeerDiagnosis, type Diagnosis } from './core/diagnosis'
import { isSamePeerTarget, markPeerAddressGood, recordPeerDiscovery, selectPeerCandidateAddresses } from './core/peer-address'
import { buildDiagnostics, type DiagnosticsOutput } from './core/diagnostics'
import { writeDiagnosticsToDataRoot } from './platform/diagnostics-export'
import { startSyncServer, keyIdOf, type ServerDeps, type SyncServer } from './platform/server'
import type { ApiDeps } from './platform/api'
import type { WsSyncServer } from './platform/ws-server'

import { CANDIDATE_PROBE_TIMEOUT_MS, testPeerCandidates, testPeerConnection } from './platform/diagnose'
import { changePeerAddress as runChangePeerAddress } from './platform/peer-address-actions'
import { diagnosisText, formatBytes, syncErrorReason } from './ui/common'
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
import { createP2pInboundHandler, shouldInitiateForPeer } from './platform/p2p-adapter'
import { buildPairingLink, checkPairing, normalizePayload, parsePairingLink, type PairingPayload } from './core/pairing'
import type { DiscoveredPeer } from './platform/discovery'
import { scanHttpDiscovery, type FetchLike } from './platform/http-discovery'
import { DiscoveryRegistry } from './core/discovery-registry'
import { LanPairConfirmModal } from './ui/lan-pair'
import { PairQrModal } from './ui/pair-qr'

import { PluginStore } from './platform/storage'
import { VaultPort } from './platform/vault-port'
import { createT, type I18nKey, type Lang } from './i18n/strings'
import { P2PModal } from './ui/p2p'
import { SyncSettingTab } from './ui/settings-tab'
import { BzSyncShellView, VIEW_TYPE as SHELL_VIEW_TYPE } from './ui/shell-view'
import { ConflictResolveModal } from './ui/modals/conflict-resolve'
import { PatronsModal } from './ui/modals/patrons'
import { SupportModal } from './ui/modals/support'
import { openChangelogModal } from './ui/modals/changelog'
import { openAnnouncementModal } from './ui/modals/announcement'
import type { SyncHost } from './ui/host'
import type {
  StorageAccessJoinResult,
  StorageAccessPreview,
  StorageJoinPreview,
  StorageTestResult,
  StorageUploadPreview,
} from './ui/host'
import { StorageJoinAccessModal, StorageSpaceModal } from './ui/modals/storage'
import { StoragePreflightModal } from './ui/modals/storage-preflight'
import { HubModal } from './ui/modals/hub'
import { parseSpaceCodeInput, spaceFingerprint, storageErrorKey } from './ui/storage-ui'
import type { RawHttpRequest, RawHttpResponse } from './platform/raw-http'
import { createRemoteStore } from './platform/storage-store'
import { createSpace, parseSpaceCode } from './platform/storage-crypto'
import { newStorageDeviceState, storageErrorCode, StorageSpace } from './platform/storage-space'
import {
  ACCESS_LINK_ACTION,
  accessConfigDraft,
  isValidAccessToken,
  mergeAccessIntoStorage,
  openAccessToken,
  type StorageAccessPayload,
} from './platform/storage-access'

// 审计项 7/14：安全凭据分层存储、传输安全评估、发现记忆、中继回退
import { LayeredCredentialStore, MemoryCredentialStore, ObsidianSecretStore, type CredentialStore, type SecretStorageLike } from './core/secret-store'
import {
  migrateSettingsSecrets,
  persistSecretsToStore,
  readSecretsIntoSettings,
  stripSecretsForPersistence,
} from './core/credential-wiring'
import {
  assessTransport,
  assertCredentialTransport,
  tlsReadiness,
  TransportSecurityError,
  type TransportSecurityOptions,
} from './core/transport-security'
import { DiscoveryMemory } from './platform/discovery-memory'
import { startMdnsDiscovery, type MdnsDiscoveryHandle } from './platform/mdns'

// ── 232 业务层接线：授权引擎 / 数据根 / 门面 / 上岛 ──
import {
  setEntitlementBackend,
  setPluginVersion,
  getLicenseState,
  applyOnlineActivation,
  activateLicenseLegacy,
  clearLicense,
  clearRevokedMark,
  confirmLicenseActiveByServer,
  markServerRevoked,
  applyRevokedListHit,
  revalidateLicense,
  setOfflinePolicyBlock,
  applyOfflinePolicy,
  applyMinVersionPolicy,
  currentLicensePolicy,
  rememberLicensePolicy as rememberPolicyStored,
  licenseRecord,
  isPaid,
  type EntitlementSnapshot,
  type ActivateResult,
  type FailReason,
} from './license/entitlement'
import {
  setLicenseApiHttp,
  licenseApiMeta,
  activateOnline,
  checkOnline,
  backfillOnline,
  deactivateOnline,
  type LicenseApiResult,
  type LicenseApiMeta,
  type LicensePolicy,
  type LicenseNotice,
} from './license/license-api'
import {
  refreshLicenseApiConfig,
  currentLicenseApiBase,
  DEFAULT_LICENSE_API_BASE,
  setLicenseApiBase,
  setLicenseConfigHttp,
  type RefreshConfigOpts,
} from './license/license-config'
import { setRevokedHttp, checkRevoked, revokedLastFailure } from './license/revoked'
import {
  setUpdateHttp,
  setUpdateBackend,
  ensureLatestVersion,
  dismissUpdate,
  updateState as pluginUpdateState,
  hasUpdate,
} from './license/plugin-update'
import {
  setChangelogHttp,
  setChangelogBackend,
  refreshChangelog,
  currentChangelog,
  currentAnnouncement,
  changelogStatus,
  type ChangelogRelease,
  type ChangelogStatus,
  type Announcement,
  type AnnouncementTier,
  type NormalizedBlock,
} from './data/changelog'
import { setPatronsHttp, setPatronsBackend, refreshPatrons, currentPatrons, type Patron } from './data/patrons'
import { seedClock, noteSeen, noteServerTime } from './license/trusted-clock'
import { createLicenseApiHttp, createTextHttp } from './platform/license-http'
import { ensureDataRoot, summarizeUsage } from './platform/data-root'
import { migrateLegacyStoreIfNeeded } from './platform/store-migration'
import { relocateRoot, resolveDataRoot } from './platform/data-root-move'
import { createBackup, restoreBackup, listBackups, pruneBackups, type BackupFile } from './platform/backup-archive'
import { runRetention } from './platform/retention'
import { backupDirOf, rootOf } from './platform/data-root'
import { FREE_QUOTA } from './license/plan'
import { canAddPairedDevice, canAddStorage, quotaFor, type QuotaLimits } from './license/quota'

/** 同步前自动备份的最小间隔：同一设备 6 小时内只自动备一次，避免频繁同步把 20 份轮换挤满 */
const AUTO_BACKUP_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000
import { createSyncApi, type SyncApi } from './api/sync-api'
import { createThrottledDomainEmitter } from './api/events'
import { SyncSurface } from './integration/surface'
import type { SyncSurfaceHost, SurfaceSettingsValue, SurfaceActResult } from './integration/surface-host'
import { buildSyncSnap, type SnapshotSource } from './api/snapshot'
import type {
  SyncApiHost,
  DeviceView,
  ConflictView,
  ConflictDetailView,
  LicenseView,
  SyncLinkKind,
} from './api/sync-api-host'
import type { PageId, PageCtx } from './ui/contract'
import {
  REPO_URL,
  RELEASE_URL,
  QQ_GROUP_NUMBER,
  purchaseUrl,
  videoTutorialUrl,
  openExternalUrl,
} from './data/links'
import { t as uiT, currentLocale, isChineseUI, setLocale, setLocaleDetector, type UiLocale } from './i18n/index'

/** 授权服务地址在线配置（docs/license.json）的缓存时长：24 小时 */
const LICENSE_CONFIG_TTL_MS = 24 * 60 * 60 * 1000

/** 服务端公告转站内公告时的兜底标题 / 动作文案（与 bz Reader LICENSE_NOTICE_FALLBACK 同口径） */
const LICENSE_NOTICE_FALLBACK = {
  title: { zh: '授权通知', en: 'License notice' },
  open: { zh: '查看详情', en: 'Open' },
}

/** 激活失败原因 → i18n key（整句由 uiT 翻译；与 bz Reader license.* 文案同源） */
const LICENSE_FAIL_KEY: Record<FailReason, string> = {
  empty: 'unlock.err.empty',
  format: 'unlock.err.format',
  invalid: 'unlock.err.invalid',
  offline: 'unlock.err.offline',
  revoked: 'unlock.err.revoked',
  expired: 'lic.expired',
  limit: 'unlock.err.limit',
  deviceLimit: 'lic.limit',
  codeNotFound: 'lic.codeNotFound',
  needOnline: 'lic.needOnline',
  source: 'lic.sourceUnreachable',
  offlineGrace: 'lic.offlineGrace',
  minVersion: 'lic.minVersion',
  outdated: 'lic.outdated',
  needLatest: 'lic.needLatest',
  env: 'unlock.err.env',
  busy: 'unlock.err.env',
}

export default class BzSyncPlugin extends Plugin implements SyncHost {
  override settings: Settings = defaultSettings()
  engine!: SyncEngine
  state!: SyncState
  /** 本机安装 id（只存本机 localStorage，不随库同步） */
  private localInstallId = ''
  /** 本安装状态落盘文件名：原始安装为 state.json，整库拷贝到的新设备用专属 sidecar */
  private stateFile = STATE_FILE_OWN
  t!: (key: I18nKey, vars?: Record<string, string | number>) => string
  isMobile = Platform.isMobile
  version = '0.1.0'
  server: SyncServer | null = null
  wsServer: WsSyncServer | null = null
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
  private mdnsDiscovery: MdnsDiscoveryHandle | null = null
  private httpDiscoveryRunning: Promise<void> | null = null
  private discovered = new DiscoveryRegistry()
  /** 分层凭据存储（SecretStorage 优先，内存兜底）；懒创建，旧测试无 secretStorage 也能降级 */
  private credentialStore: CredentialStore | null = null
  /** 真实安全存储可用时才剥离 data.json 明文；无 SecretStorage 的旧宿主保留明文兜底，避免重启丢凭据 */
  private credentialStorePersistent = false
  /** 发现记忆：上次可用地址/网段优先复用；持久化在 dataJson 适配层 */
  private discoveryMemory: DiscoveryMemory | null = null
  /** 传输安全强告警（稳定码/文案 key，不含凭据/地址）；可被状态与测试读取 */
  private readonly transportWarnings: string[] = []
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

  // ── 232 接线：授权 / 数据根 / 门面 / 上岛 ──
  /** data.json 顶层原始载荷（授权、名单、更新、日志、支持者、数据根指针都平铺在这里，不塞进 settings） */
  private dataJson: Record<string, unknown> = {}
  /** 当前数据根（库内相对路径，归一后） */
  private currentRoot = ''
  /** 手动暂停同步（内存态；定时/自动轮询跳过，手动命令仍可执行） */
  private paused = false
  /** 本机所属库的稳定 id（落盘 dataJson，供在线授权 meta） */
  private licenseVaultId = ''
  /** 跨插件门面（bz-home 工作台经 plugins['bz-sync'].syncApi 探测） */
  syncApi: SyncApi | null = null
  private surface: SyncSurface | null = null
  private readonly commandHandlers = new Map<string, () => void>()
  private readonly commandList: Array<{ id: string; name: string }> = []
  private readonly domainEmitter = createThrottledDomainEmitter(1_000)
  private licenseCheckTimer: number | null = null
  private retentionTimer: number | null = null
  /** 授权公告弹窗互斥（一次只弹一条） */
  private licenseNoticeBusy = false
  /** 插件已卸载：异步授权回调不再动状态 / 弹通知 */
  private unloaded = false
  /** 同步前自动备份节流与重入锁（仅高级版生效） */
  private lastAutoBackupAt = 0
  private autoBackupBusy = false
  /** 基础版已配对超限提示：同一会话只弹一次 */
  private peersOverWarned = false


  override async onload(): Promise<void> {
    this.version = this.manifest.version
    this.lang = moment.locale().toLowerCase().startsWith('zh') ? 'zh' : 'en'
    this.t = createT(this.lang)
    await this.loadSettings()
    this.applyUiLang(this.readUiLang())
    this.wireLicenseModules()
    /* 启动即真验一次已存的码：首帧（设置页 / 解锁层）就得是验过的结论。
       口径与 bz Reader 一致：只对假码清码；过期保留；环境抖动退避重试但判定不放宽。 */
    await this.revalidateLicenseOnStartup()
    this.registerObsidianProtocolHandler('bz-sync-pair', (params) => {
      void this.handlePairParams(params)
    })
    this.registerObsidianProtocolHandler(ACCESS_LINK_ACTION, (params) => {
      void this.handleSpaceParams(params)
    })
    this.registerObsidianProtocolHandler('bz-sync-hub', (params) => {
      void this.handleHubInviteParams(params)
    })

    this.port = new VaultPort(this.app)
    // 数据根：归一指针、建固定子目录与 manifest；把旧插件目录下的 .store 整体迁到数据根
    this.currentRoot = resolveDataRoot(this.settings.dataRoot)
    await ensureDataRoot(this.port, this.currentRoot)
    try {
      await migrateLegacyStoreIfNeeded(
        this.port,
        this.app.vault.configDir,
        this.currentRoot,
        Date.now(),
        (message) => console.debug(`[bz sync] legacy store: ${message}`),
        (key, vars) => this.t(key as I18nKey, vars),
      )
    } catch (error) {
      console.warn('[bz sync] legacy store migration skipped', error)
    }
    this.store = new PluginStore(this.port, this.currentRoot)
    this.localInstallId = readInstallId(this.installStorage())
    const platform = this.isMobile ? 'mobile' : 'desktop'
    const ownFile = this.localInstallId
      ? await this.store.readJson<SyncState | null>(sidecarStateFile(this.localInstallId), null)
      : null
    const sharedFile = await this.store.readJson<SyncState | null>(STATE_FILE_OWN, null)
    const plan = planStateLoad({
      localInstallId: this.localInstallId,
      platform,
      ownFile,
      sharedFile,
      newDeviceId,
    })
    this.stateFile = plan.file
    this.state = plan.state
    if (plan.rotated) {
      console.debug(`[bz sync] data root was copied from another device (${plan.rotated}); using a fresh device identity`)
    }
    if (plan.persist) await this.saveState()

    this.engine = new SyncEngine({
      port: this.port,
      store: this.store,
      configDir: this.app.vault.configDir,
      settings: () => this.engineSettings(),
      beforeSync: () => this.autoBackupBeforeSync(),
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
      createP2pClient: (opts) => {
        const http = this.p2pLink?.http()
        if (!http) throw new Error('p2p-unavailable')
        return new PeerClient({ ...opts, http })
      },
      shouldInitiate: (peer) => shouldInitiateForPeer(peer, this.p2pRole),
      notifyConflicts: (count) => {
        this.notify(this.t('toast.conflict', { n: count }), 6000)
        this.emitDomain()
      },
      reloadPlugin: async (id) => {
        const plugins = (this.app as unknown as { plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> } }).plugins
        if (!plugins) return
        await plugins.disablePlugin(id)
        await plugins.enablePlugin(id)
      },
      onStatus: () => this.updateStatus(),
      log: (message) => console.debug(`[bz sync] ${message}`),
      dataRoot: () => this.currentRoot,
      pluginDir: (id) => this.pluginDirOf(id),
      isPaused: () => this.paused,
    })
    this.lastConnectionKey = connectionSignature(this.settings)

    this.setupStatusBar()
    this.setupRibbon()
    this.setupCommands()
    this.setupVaultEvents()
    this.addSettingTab(new SyncSettingTab(this, this))
    this.registerView(SHELL_VIEW_TYPE, (leaf) => new BzSyncShellView(leaf, this))
    this.app.workspace.onLayoutReady(() => {
      void this.initEngine()
    })
    this.registerInterval(window.setInterval(() => {
      if (this.settings.autoSync && this.settings.hub?.token && this.settings.hub.autoSync) void this.runHubSync(false)
    }, Math.max(15, this.settings.syncIntervalSec || 60) * 1000))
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
    this.unloaded = true
    this.surface?.stop()
    this.surface = null
    if (this.licenseCheckTimer !== null) window.clearInterval(this.licenseCheckTimer)
    if (this.retentionTimer !== null) window.clearInterval(this.retentionTimer)
    this.licenseCheckTimer = null
    this.retentionTimer = null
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
    this.warnPeersOverQuota()
    this.updateStatus()
    /* 授权：先按缓存策略算离线宽限（-1 时首屏不先锁，等在线核对结果）与最低版本锁；
       1.5 秒后后台在线核对一次（不 await），2 秒后补发待释放的设备名额；
       定期核对按策略 checkIntervalHours 排（缺省 6 小时）。 */
    applyOfflinePolicy(Date.now(), { startup: true })
    applyMinVersionPolicy(currentLicensePolicy())
    window.setTimeout(() => {
      if (!this.unloaded) void this.reportLicenseCheck()
    }, 1500)
    if (this.pendingDeactivateList().length) {
      window.setTimeout(() => {
        if (!this.unloaded) void this.flushPendingDeactivate()
      }, 2000)
    }
    this.scheduleLicenseCheck()
    void this.startupLicenseRefresh()
    void this.runRetention()
    this.startLicenseTimers()
    this.bootSyncIntegration()
    if (this.settings.autoSync) this.engine.scheduleSync(3000)
  }

  // ───────────────────────────── 设置与状态 ─────────────────────────────

  private async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Record<string, unknown> | Settings | null
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    // 授权/名单/更新/日志/支持者/数据根指针等平铺在 data.json 顶层；settings 只是其中的一块
    this.dataJson = { ...record }
    delete this.dataJson.settings
    const candidate = raw && typeof raw === 'object' && 'settings' in raw ? (raw as { settings: unknown }).settings : raw
    const fallbackName = this.isMobile ? this.t('settings.deviceNameMobile') : this.t('settings.deviceNameDesktop')
    this.settings = normalizeSettings(candidate, fallbackName, undefined, (key, vars) => this.t(key as I18nKey, vars))
    // 审计项 14：凭据优先进 SecretStorage，旧明文迁移进来；内存态仍保留供运行时使用
    this.initCredentialStore()
    await readSecretsIntoSettings(this.settings, this.credentialStore!)
    await migrateSettingsSecrets(this.settings, this.credentialStore!)
    this.initDiscoveryMemory()
  }

  /** 懒创建分层凭据存储：有 app.secretStorage 就接 Obsidian 适配 + 内存兜底；缺失时直接内存降级。 */
  private initCredentialStore(): void {
    if (this.credentialStore) return
    const app = this.app as unknown as { secretStorage?: SecretStorageLike }
    const primary = new ObsidianSecretStore(app?.secretStorage ?? null)
    this.credentialStorePersistent = primary.available
    this.credentialStore = primary.available
      ? new LayeredCredentialStore(primary, new MemoryCredentialStore())
      : new MemoryCredentialStore()
  }

  /** 落盘设置快照：有持久化安全存储时剥离明文；旧宿主无 SecretStorage 时原样保存以保持可回读。 */
  private persistedSettings(): Settings {
    return this.credentialStorePersistent ? stripSecretsForPersistence(this.settings) : this.settings
  }

  /** 取凭据存储（兼容未走 onload 的测试场景：缺省降级内存）。 */
  private getCredentialStore(): CredentialStore {
    this.initCredentialStore()
    return this.credentialStore!
  }

  /** 发现记忆持久化适配：读写 dataJson 里的一段快照（不进库内数据根）。 */
  private initDiscoveryMemory(): void {
    if (this.discoveryMemory) return
    const snapshot = (this.dataJson.discoveryMemory ?? {}) as Record<string, unknown>
    const store = {
      get: (key: string): string | undefined => {
        const value = snapshot[key]
        return typeof value === 'string' && value ? value : undefined
      },
      set: (key: string, value: string): void => {
        snapshot[key] = value
        this.dataJson.discoveryMemory = snapshot
      },
      delete: (key: string): void => {
        delete snapshot[key]
        this.dataJson.discoveryMemory = snapshot
      },
    }
    this.discoveryMemory = new DiscoveryMemory(store)
  }

  async saveSettings(opts: { internal?: boolean } = {}): Promise<void> {
    // 审计项 14：先把内存凭据写入安全存储，落盘快照剥离明文，不写回 data.json
    await persistSecretsToStore(this.settings, this.getCredentialStore())
    await this.saveData({ version: 1, ...this.dataJson, settings: this.persistedSettings() })

    const key = connectionSignature(this.settings)
    if (key !== this.lastConnectionKey) {
      this.lastConnectionKey = key
      // 引擎自愈地址/内部保存只同步签名，不当作用户设置变化去清其他 peer 的退避/停止
      if (!opts.internal) this.engine?.settingsChanged()
    }
    this.updateStatus()
  }

  /** 授权等后端直接写 data.json 顶层补丁：合并后随 settings 一起落盘 */
  private async persistDataJson(): Promise<void> {
    await persistSecretsToStore(this.settings, this.getCredentialStore())
    await this.saveData({ version: 1, ...this.dataJson, settings: this.persistedSettings() })
    this.updateStatus()
  }

  // ─────────────────────────── 授权引擎接线 ───────────────────────────

  /** 启动时把持久化后端、HTTP 通道、可信时钟一次性接上（core 不碰 Obsidian / 浏览器）。 */
  private wireLicenseModules(): void {
    const backend = {
      read: () => this.dataJson,
      write: (patch: Record<string, unknown>) => {
        Object.assign(this.dataJson, patch)
        void this.persistDataJson()
      },
    }
    // setEntitlementBackend 内部同时接上停用名单后端
    setEntitlementBackend(backend)
    setUpdateBackend(backend)
    setChangelogBackend(backend)
    setPatronsBackend(backend)

    setLicenseApiHttp(createLicenseApiHttp())
    const textHttp = createTextHttp()
    setLicenseConfigHttp(textHttp)
    setRevokedHttp(textHttp)
    setUpdateHttp(textHttp)
    setChangelogHttp(textHttp)
    setPatronsHttp(textHttp)

    const persistedBase = typeof this.dataJson.licenseApiBase === 'string' ? this.dataJson.licenseApiBase : ''
    if (persistedBase) setLicenseApiBase(persistedBase)
    seedClock(Number(this.dataJson.licenseCheckedAt) || 0)
    noteSeen(Date.now())
    setPluginVersion(this.version)
  }

  /**
   * 启动即真验一次已存的码（对齐 bz Reader plugin.onload）。
   *
   * 只对「码本身是假的」清码；过期保留、环境异常也不放行（见 revalidateLicense）。
   * 环境抖动不该让付费用户整场会话掉档：env-error 退避重试三次——判定口径
   * 一点没放宽，只是不让「一次抖动」等于「这次会话废了」。
   */
  private async revalidateLicenseOnStartup(): Promise<void> {
    try {
      let r = await revalidateLicense()
      for (let i = 0; i < 3 && r.reason === 'env-error'; i += 1) {
        await new Promise<void>((done) => window.setTimeout(done, [800, 2400, 6000][i] ?? 6000))
        if (this.unloaded) return
        r = await revalidateLicense()
      }
      if (r.reason === 'env-error') this.notify(uiT('notice.license.checkFailed'), 8000)
    } catch (error) {
      console.warn('[bz sync] license revalidate failed on startup:', error)
      this.notify(uiT('notice.license.checkFailed'), 8000)
    }
  }

  /** 领域事件：节流后在 window/document 派发 bz:domain-changed（同步/冲突/设备/暂停/授权变化）。 */
  private emitDomain(): void {
    this.domainEmitter()
  }

  private emitLicenseChanged(): void {
    this.emitDomain()
    this.enforceQuotaAfterLicenseChange()
  }

  // ─────────────────────────── 档位与配额（基础版额度真正拦截） ───────────────────────────

  /** 当前是否高级版（付费档 pro / patron） */
  private isPro(): boolean {
    return isPaid()
  }

  /** 当前生效配额：唯一折算口径（基础版 3 台 / 历史 7 天 / 回收站 7 天 / 1 个直连存储 / 备份 3 份 / 不自动备份） */
  quota(): QuotaLimits {
    return quotaFor(this.isPro(), this.settings)
  }

  /** 当前授权下真正参与同步的设备；基础版超出上限的旧设备只暂停同步，不删配对 */
  private activePeers(): PeerConfig[] {
    const limit = this.quota().pairedDevices
    const peers = this.settings.peers
    return limit === null ? peers : peers.slice(0, limit)
  }

  /** 交给引擎的有效设置：保留天数、备份份数与自动备份按档位折算，设备列表按上限截断 */
  private engineSettings(): Settings {
    const quota = this.quota()
    const peers = this.activePeers()
    if (
      quota.historyDays === this.settings.versionRetentionDays &&
      quota.trashDays === this.settings.trashRetentionDays &&
      quota.backupKeep === this.settings.backupKeep &&
      quota.autoBackup === (this.settings.backupAuto !== false) &&
      peers.length === this.settings.peers.length
    ) {
      return this.settings
    }
    return {
      ...this.settings,
      peers,
      versionRetentionDays: quota.historyDays,
      trashRetentionDays: quota.trashDays,
      backupKeep: quota.backupKeep,
      backupAuto: quota.autoBackup,
    }
  }

  /** 还能不能再加一台已配对设备（设备已在列表里是重配，不受限） */
  private canAddPeerId(deviceId: string): boolean {
    return canAddPairedDevice(this.isPro(), this.settings.peers.map((peer) => peer.id), deviceId)
  }

  /** 基础版已配对设备超过上限：同一会话提示一次（多出的设备暂停同步，不删配对） */
  private warnPeersOverQuota(): void {
    if (this.peersOverWarned) return
    const limit = this.quota().pairedDevices
    if (limit === null) return
    const extra = this.settings.peers.length - limit
    if (extra <= 0) return
    this.peersOverWarned = true
    this.notify(this.t('quota.peersOver', { max: limit, n: extra }), 9000)
  }

  /** 授权变化后立刻按新档位收紧：保留天数回 7 天、旧备份轮换到 3 份、多余设备暂停同步 */
  private enforceQuotaAfterLicenseChange(): void {
    if (!this.engine || !this.port || !this.currentRoot) return
    this.warnPeersOverQuota()
    void this.runRetention()
    void this.engine.gcBlobs()
    const keep = this.quota().backupKeep
    void pruneBackups(this.port, backupDirOf(rootOf(this.currentRoot)), keep).catch(() => undefined)
  }

  private ensureLicenseVaultId(): string {
    let id = typeof this.dataJson.licenseVaultId === 'string' ? this.dataJson.licenseVaultId : ''
    if (!id) {
      try {
        id = crypto.randomUUID()
      } catch {
        id = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
      }
      this.dataJson.licenseVaultId = id
      void this.persistDataJson()
    }
    return id
  }

  /** 在线授权请求的公共环境信息；库名只给管理台辨认，不参与判定。 */
  private licenseMeta(): LicenseApiMeta {
    const installId = this.state?.deviceId ?? ''
    let vaultLabel = ''
    try {
      vaultLabel = String(this.app.vault.getName() || '')
    } catch {
      vaultLabel = ''
    }
    const proc = this.nodeBuiltin('process') as { platform?: string } | null
    const os =
      proc?.platform ??
      (Platform.isWin ? 'win32' : Platform.isMacOS ? 'darwin' : Platform.isLinux ? 'linux' : Platform.isIosApp ? 'ios' : Platform.isAndroidApp ? 'android' : '')
    const obsidianVersion = (this.app as unknown as { version?: string }).version ?? ''
    return licenseApiMeta(
      installId,
      this.version,
      this.ensureLicenseVaultId(),
      vaultLabel,
      this.isMobile ? 'mobile' : 'desktop',
      os,
      obsidianVersion,
      currentLocale(),
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    )
  }

  private isLicenseEndpointUnavailable(res: LicenseApiResult): boolean {
    const err = res.error ?? ''
    return (
      err === 'offline' ||
      err === 'timeout' ||
      err === 'server_error' ||
      err === 'server_misconfigured' ||
      /^http_\d+$/.test(err)
    )
  }

  /** 把在线回包里的服务器时间顶进可信时钟高水位（ISO 串或 epoch 毫秒串都兼容）。 */
  private noteResultServerTime(res: LicenseApiResult): void {
    const raw = res.serverTime
    if (!raw) return
    const parsed = Date.parse(raw)
    const t = Number.isFinite(parsed) && parsed > 0 ? parsed : Number(raw)
    if (Number.isFinite(t) && t > 0) noteServerTime(t, Date.now())
  }

  /** 启动后台刷新：授权地址配置（24h TTL）→ 更新日志 → 支持者 → 更新版本（4s 后）。不 await。 */
  private async startupLicenseRefresh(): Promise<void> {
    const cfgAt = Number(this.dataJson.licenseConfigAt) || 0
    if (Date.now() - cfgAt > LICENSE_CONFIG_TTL_MS) void this.refreshLicenseApiBase()
    void refreshChangelog()
    void refreshPatrons()
    void this.checkUpdateInBackground()
  }

  /**
   * 延迟 4 秒查一次最新版本号（不抢首帧 / 更新日志 / 停用名单的网络）。
   * 拿到后重绘一次授权状态：试用码「需要最新版 / 需联网确认」的判定会随之更新。
   */
  private async checkUpdateInBackground(): Promise<void> {
    await new Promise<void>((done) => window.setTimeout(done, 4_000))
    if (this.unloaded) return
    try {
      const latest = await ensureLatestVersion(this.version)
      if (!latest) return
      this.emitLicenseChanged()
    } catch {
      /* 更新检查失败静默：离线 / 被墙 / 清单坏了都不打扰用户 */
    }
  }

  /**
   * 拉一次在线授权地址配置并落到 data.json。返回「地址是否真的变了」——
   * 变了调用方可以拿新地址立刻重试一次。
   */
  private async refreshLicenseApiBase(opts?: RefreshConfigOpts): Promise<boolean> {
    const before = currentLicenseApiBase()
    try {
      const res = await refreshLicenseApiConfig(opts)
      if (!res.ok) return false
      const next = setLicenseApiBase(res.apiBase)
      /* 空串 = 用默认地址；跟默认一样就不重复存一份 */
      this.dataJson.licenseApiBase = next === DEFAULT_LICENSE_API_BASE ? '' : next
      this.dataJson.licenseConfigAt = Date.now()
      await this.persistDataJson()
      return next !== before
    } catch (error) {
      console.warn('[bz sync] license config refresh failed', error)
      return false
    }
  }

  /** 缓存服务端策略（值变了才落盘）；策略里的核对间隔变了就按新间隔重排定时器。 */
  private rememberPolicy(policy?: LicensePolicy): boolean {
    const res = rememberPolicyStored(policy)
    if (res.changed) this.rescheduleLicenseCheck()
    return res.changed || res.minChanged
  }

  /** 按策略里的 checkIntervalHours 定时上报（缺省 6 小时）；卸载时清掉。 */
  private scheduleLicenseCheck(): void {
    if (this.licenseCheckTimer !== null || this.unloaded) return
    const hours = Math.max(1, currentLicensePolicy()?.checkIntervalHours ?? 6)
    this.licenseCheckTimer = window.setInterval(() => {
      if (!this.unloaded) void this.reportLicenseCheck()
    }, hours * 60 * 60 * 1000)
  }

  private rescheduleLicenseCheck(): void {
    if (this.licenseCheckTimer === null) return
    window.clearInterval(this.licenseCheckTimer)
    this.licenseCheckTimer = null
    this.scheduleLicenseCheck()
  }

  /** 服务端公告 → 现有公告弹窗的数据形状。 */
  private licenseNoticeToAnnouncement(n: LicenseNotice): Announcement {
    const blocks: NormalizedBlock[] = [{ type: 'text', text: { zh: n.body, en: n.body } }]
    if (n.actionUrl) {
      blocks.push({
        type: 'link',
        text: {
          zh: n.actionLabel || LICENSE_NOTICE_FALLBACK.open.zh,
          en: n.actionLabel || LICENSE_NOTICE_FALLBACK.open.en,
        },
        href: n.actionUrl,
      })
    }
    return {
      id: `license:${n.id}`,
      from: null,
      until: null,
      plugins: [],
      tiers: [],
      langs: [],
      title: n.title ? { zh: n.title, en: n.title } : LICENSE_NOTICE_FALLBACK.title,
      summary: null,
      blocks,
      severity: n.severity,
      dismissible: n.dismissible,
      once: n.once,
      priority: n.priority,
    }
  }

  /**
   * 只弹一条优先级最高的未读授权公告。once=false 的不记账，下次核对还会出现。
   * 先记账再弹：弹了却没记住会变成每次启动都弹。
   */
  private async maybeShowLicenseNotice(notices?: LicenseNotice[]): Promise<void> {
    if (this.unloaded || this.licenseNoticeBusy || !notices?.length) return
    const rawSeen = Array.isArray(this.dataJson.licenseNoticeSeenIds) ? this.dataJson.licenseNoticeSeenIds : []
    const seen = new Set<string>(rawSeen.map((x) => String(x)))
    const next = notices
      .filter((n) => n && n.id && !seen.has(n.id))
      .sort((a, b) => b.priority - a.priority)[0]
    if (!next) return
    this.licenseNoticeBusy = true
    try {
      if (next.once) {
        this.dataJson.licenseNoticeSeenIds = [...seen, next.id].slice(-80)
        await this.persistDataJson()
      }
      openAnnouncementModal(this.makeCtx(), this.licenseNoticeToAnnouncement(next))
    } finally {
      this.licenseNoticeBusy = false
    }
  }

  /**
   * 已激活用户启动后上报一次，并定期再报（对齐 bz Reader reportLicenseCheck）。
   *
   * 在线授权服务是唯一权威：服务端返回 revoked 立刻落本地停用标记、降基础版、
   * 弹定向公告；返回 policy / notices 时更新本地策略与公告。
   * 返回 'hit' / 'clear' / 'expired' / 'unknown' / 'unavailable'。
   *
   * 两条路严格分开：在线接口能连上时只认服务端结论，不碰旧停用名单；只有
   * 接口不可达（断网 / 超时 / 5xx / 地址失效）且拉配置换地址重试仍失败时，
   * 才退回旧停用名单（legacyFallback）。
   */
  private async reportLicenseCheck(
    opts: { legacyFallback?: boolean } = {},
  ): Promise<'hit' | 'clear' | 'expired' | 'unknown' | 'unavailable'> {
    if (this.unloaded) return 'unknown'
    const record = licenseRecord()
    if (!record.licenseKey) return 'unknown'
    const meta = this.licenseMeta()
    let res = await checkOnline(record.licenseKey, meta)
    if (this.unloaded) return 'unknown'
    let uiChanged = this.rememberPolicy(res.policy)

    if (this.isLicenseEndpointUnavailable(res)) {
      const moved = await this.refreshLicenseApiBase({ gapMs: 0, timeoutMs: 4000, budgetMs: 6000 })
      if (this.unloaded) return 'unknown'
      if (moved) {
        res = await checkOnline(record.licenseKey, meta)
        if (this.unloaded) return 'unknown'
        uiChanged = this.rememberPolicy(res.policy) || uiChanged
      }
    }

    if (this.isLicenseEndpointUnavailable(res)) {
      if (res.error === 'offline' || res.error === 'timeout') {
        if (applyOfflinePolicy()) uiChanged = true
      } else {
        console.warn('[bz sync] online license check:', res.error || 'failed')
      }
      if (opts.legacyFallback !== false) this.watchRevoked()
      if (uiChanged) this.emitLicenseChanged()
      return 'unavailable'
    }

    let effective = res
    /* 服务端不认识这枚码：老用户升级上来，走一次存量回填（仍属于在线流程）。
       回填没成功就没有结论，不能当正常，也不退回旧名单。 */
    if (res.ok && res.known === false) {
      const policy = res.policy ?? currentLicensePolicy()
      if (policy?.backfillEnabled !== false) {
        const bf = await backfillOnline(record.licenseKey, meta)
        if (this.unloaded) return 'unknown'
        uiChanged = this.rememberPolicy(bf.policy) || uiChanged
        if (bf.ok || bf.revoked || bf.error === 'revoked' || bf.status === 'revoked') {
          effective = bf
        } else if (!this.isLicenseEndpointUnavailable(bf)) {
          console.warn('[bz sync] license backfill:', bf.error)
        }
      }
      if (effective === res) {
        if (uiChanged) this.emitLicenseChanged()
        return 'unknown'
      }
    }

    this.noteResultServerTime(effective)

    if (effective.revoked || effective.error === 'revoked' || effective.status === 'revoked') {
      const at = Date.parse(effective.serverTime || '') || Date.now()
      markServerRevoked(record.licenseKey, at)
      this.notify(uiT('notice.license.revoked', { id: effective.codeId || record.licenseInfo?.id || '' }), 8000)
      const ban = effective.notice || (effective.notices ?? []).find((n) => n.severity === 'error')
      await this.maybeShowLicenseNotice(ban ? [ban] : effective.notices)
      this.emitLicenseChanged()
      return 'hit'
    }

    if (effective.ok) {
      if (effective.known !== false) confirmLicenseActiveByServer(Date.now())
      setOfflinePolicyBlock(false)
      if (effective.notices?.length) await this.maybeShowLicenseNotice(effective.notices)
      if (uiChanged) this.emitLicenseChanged()
      return effective.status === 'expired' ? 'expired' : 'clear'
    }

    console.warn('[bz sync] online license check:', effective.error || 'failed')
    if (uiChanged) this.emitLicenseChanged()
    return 'unknown'
  }

  /**
   * 旧停用名单的后台看守——只作为备用方案。
   * 只有 reportLicenseCheck 确认在线接口不可达后才调用。
   * 命中：提示「这枚码已停用」并重绘（立刻降级）；确认解封：清掉停用标记。
   * 码本身不删——服务端确认解封后自动恢复。
   */
  private watchRevoked(): void {
    const code = licenseRecord().licenseKey
    if (!code) return
    void checkRevoked(code, { force: true })
      .then((verdict) => {
        if (this.unloaded) return
        if (verdict === 'hit') {
          applyRevokedListHit(Date.now())
          this.notify(uiT('notice.license.revoked', { id: licenseRecord().licenseInfo?.id || '' }), 8000)
          this.emitLicenseChanged()
        } else if (verdict === 'clear') {
          clearRevokedMark()
          this.emitLicenseChanged()
        }
      })
      .catch(() => {
        /* 拉名单失败什么都不说：离线用户不该被打扰 */
      })
  }

  private startLicenseTimers(): void {
    if (this.retentionTimer === null) {
      this.retentionTimer = window.setInterval(() => void this.runRetention(), 24 * 60 * 60 * 1000)
    }
  }

  /** 失败原因 + 占位符 → 整句文案（uiT 翻译；与 bz Reader license.* 文案同源） */
  private finishActivation(result: ActivateResult): ActivateResult {
    if (result.ok || result.message) return result
    const key = LICENSE_FAIL_KEY[result.fail ?? 'invalid'] ?? 'unlock.err.invalid'
    return { ...result, message: uiT(key, result.vars) }
  }

  private dayText(ts: number): string {
    const d = new Date(ts)
    const pad = (n: number): string => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  }

  private pendingDeactivateList(): Array<{ code: string; installId: string }> {
    const raw = this.dataJson.licensePendingDeactivate
    if (!Array.isArray(raw)) return []
    const out: Array<{ code: string; installId: string }> = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const rec = item as { code?: unknown; installId?: unknown }
      const code = typeof rec.code === 'string' ? rec.code.trim() : ''
      if (!code) continue
      out.push({ code, installId: typeof rec.installId === 'string' ? rec.installId.trim() : '' })
    }
    return out
  }

  /** 记一条待释放的设备名额（注销时调用；去重，最多留最近 5 条）。 */
  private queuePendingDeactivate(code: string, installId: string): void {
    const clean = String(code || '').trim()
    if (!clean) return
    const entry = { code: clean, installId: String(installId || '').trim() }
    const next = this.pendingDeactivateList().filter(
      (x) => !(x.code === entry.code && x.installId === entry.installId),
    )
    next.push(entry)
    this.dataJson.licensePendingDeactivate = next.slice(-5)
  }

  /** 补发待释放的设备名额；接口不可用就留着，下次启动再试（对齐 bz Reader flushPendingDeactivate）。 */
  async flushPendingDeactivate(): Promise<void> {
    const list = [...this.pendingDeactivateList()]
    if (!list.length) return
    const removed = new Set<string>()
    for (const item of list) {
      const res = await deactivateOnline(item.code, item.installId || this.state?.deviceId || '')
      /* 成功、或服务端给出明确业务拒绝（重试也没用）都移除；接口不可用才保留 */
      if (res.ok || !this.isLicenseEndpointUnavailable(res)) removed.add(`${item.installId}\n${item.code}`)
    }
    if (!removed.size) return
    this.dataJson.licensePendingDeactivate = this.pendingDeactivateList().filter(
      (x) => !removed.has(`${x.installId}\n${x.code}`),
    )
    await this.persistDataJson()
  }

  // ──────────────────────── SyncHost 授权/数据根/界面面 ────────────────────────

  getLicenseState(): EntitlementSnapshot {
    return getLicenseState()
  }

  /**
   * 激活码的唯一入口（设置页 / 解锁层共用），顺序与 bz Reader 完全一致：
   *   1. 服务端 /v1/activate 先行（验签 + 查禁 + 查设备上限，权威）；
   *   2. 接口本身不可用（断网 / 超时 / 5xx / 域名失效）：拉一次在线地址配置，
   *      地址换过就按新地址重试一次；仍不可用且策略 requireOnlineActivation
   *      不是 false → 拒绝（needOnline / sourceUnreachable）；策略明确 false 才退回本地激活；
   *   3. code_not_found → 走一次在线 backfill（仍属在线流程，失败不退回本地）；
   *   4. 服务端判停用 → 落本地停用标记 + 提示 + 弹公告（enforceRevocation=false 时忽略）；
   *   5. 业务结论（设备上限 / 过期 / 码不存在 / 格式）按类给文案；
   *   6. 在线通过 → 本地复核签名 + 试用码版本检查 → 落盘，清历史标记，弹公告。
   */
  async activateLicense(code: string): Promise<ActivateResult> {
    const clean = String(code || '').trim()
    if (!clean) return this.finishActivation({ ok: false, fail: 'empty', snapshot: getLicenseState() })
    const meta = this.licenseMeta()
    let online = await activateOnline(clean, meta)
    this.rememberPolicy(online.policy)

    if (this.isLicenseEndpointUnavailable(online)) {
      const moved = await this.refreshLicenseApiBase({ gapMs: 0, timeoutMs: 4000, budgetMs: 6000 })
      if (moved) {
        online = await activateOnline(clean, meta)
        this.rememberPolicy(online.policy)
      }
      if (this.isLicenseEndpointUnavailable(online)) {
        const policy = currentLicensePolicy()
        if (policy?.requireOnlineActivation !== false) {
          console.warn('[bz sync] online license unavailable; offline activation not allowed:', online.error)
          return this.finishActivation({
            ok: false,
            fail: online.error === 'offline' || online.error === 'timeout' ? 'needOnline' : 'source',
            snapshot: getLicenseState(),
          })
        }
        console.warn('[bz sync] online license unavailable, falling back to local activation:', online.error)
        const result = await activateLicenseLegacy(clean)
        if (result.ok) this.emitLicenseChanged()
        return this.finishActivation(result)
      }
    }

    if (!online.ok && online.error === 'code_not_found') {
      const bf = await backfillOnline(clean, meta)
      this.rememberPolicy(bf.policy)
      if (this.isLicenseEndpointUnavailable(bf)) {
        console.warn('[bz sync] online license backfill unavailable:', bf.error)
        return this.finishActivation({
          ok: false,
          fail: bf.error === 'offline' || bf.error === 'timeout' ? 'needOnline' : 'source',
          snapshot: getLicenseState(),
        })
      }
      online = bf
    }

    this.noteResultServerTime(online)

    /* 服务端 /v1/activate 判停用可能只给 error/status='revoked'（不一定带 revoked 布尔），
       两种形状都按停用处理。策略明确 enforceRevocation=false 时不判停用，继续当正常激活。 */
    const revokedVerdict = online.revoked || online.error === 'revoked' || online.status === 'revoked'
    const revocationIgnored =
      revokedVerdict && (online.policy ?? currentLicensePolicy())?.enforceRevocation === false
    if (revocationIgnored) {
      online = { ...online, ok: true, error: undefined, status: 'active', revoked: undefined, notice: undefined, notices: [] }
    }
    if (revokedVerdict && !revocationIgnored) {
      const at = Date.parse(online.serverTime || '') || Date.now()
      markServerRevoked(clean, at)
      this.notify(uiT('notice.license.revoked', { id: online.codeId || licenseRecord().licenseInfo?.id || '' }), 8000)
      const ban = online.notice || (online.notices ?? []).find((n) => n.severity === 'error')
      await this.maybeShowLicenseNotice(ban ? [ban] : [])
      this.emitLicenseChanged()
      return this.finishActivation({ ok: false, fail: 'revoked', snapshot: getLicenseState() })
    }

    if (!online.ok) {
      this.emitLicenseChanged()
      if (online.error === 'max_activations' || online.status === 'device_limit') {
        return this.finishActivation({
          ok: false,
          fail: 'deviceLimit',
          vars: { max: online.maxAct ?? 0 },
          snapshot: getLicenseState(),
        })
      }
      if (online.error === 'expired' || online.status === 'expired') {
        return this.finishActivation({
          ok: false,
          fail: 'expired',
          vars: { date: online.exp ? this.dayText(online.exp) : '' },
          snapshot: getLicenseState(),
        })
      }
      if (online.error === 'code_not_found') {
        return this.finishActivation({ ok: false, fail: 'codeNotFound', snapshot: getLicenseState() })
      }
      if (online.error === 'invalid_code_format' || online.error === 'code_required') {
        return this.finishActivation({ ok: false, fail: 'format', snapshot: getLicenseState() })
      }
      return this.finishActivation({ ok: false, fail: 'invalid', snapshot: getLicenseState() })
    }

    /* 在线验签通过：服务端已是权威；本地只再复核签名与试用码版本。 */
    const local = await applyOnlineActivation(clean)
    if (!local.ok) {
      this.emitLicenseChanged()
      return this.finishActivation(local)
    }
    const now = Date.now()
    confirmLicenseActiveByServer(now)
    setOfflinePolicyBlock(false)
    /* setLicense 会清掉临时锁；新策略里若仍有最低版本要求，这里重新判定。 */
    applyMinVersionPolicy(currentLicensePolicy())
    const notices = [...(online.notices ?? [])]
    if (online.notice) notices.push(online.notice)
    await this.maybeShowLicenseNotice(notices)
    this.emitLicenseChanged()
    return this.finishActivation({ ok: true, snapshot: getLicenseState() })
  }

  /**
   * 注销当前激活码（对齐 bz Reader 的 clearLicense 流程）：
   * 清掉落盘记录与内存态；把设备名额释放排进待补发队列并立刻发一次，
   * 离线 / 接口不可用就留在队列里，下次启动 2 秒后重试。
   */
  async deactivateLicense(): Promise<void> {
    const before = licenseRecord()
    const had = clearLicense()
    if (had && before.licenseKey) {
      this.queuePendingDeactivate(before.licenseKey, this.state?.deviceId ?? '')
      await this.persistDataJson()
      void this.flushPendingDeactivate()
    }
    this.emitLicenseChanged()
  }

  /**
   * 设置页「核对」按钮：先问在线授权服务（权威）；连不上（断网 / 超时 / 5xx）
   * 才退回拉停用名单。四种结果各有提示；不管哪种都重绘。
   */
  async recheckLicense(): Promise<'hit' | 'clear' | 'expired' | 'unknown'> {
    const record = licenseRecord()
    if (!record.licenseKey) return 'unknown'
    const online = await this.reportLicenseCheck({ legacyFallback: false })
    if (online === 'hit') return 'hit'
    if (online === 'expired') {
      this.notify(uiT('lic.expired', { date: this.dayText(getLicenseState().exp) }), 8000)
      this.emitLicenseChanged()
      return 'expired'
    }
    if (online === 'clear') {
      this.notify(uiT('notice.license.rechecked'), 4000)
      this.emitLicenseChanged()
      return 'clear'
    }
    if (online !== 'unavailable') {
      /* 服务端能连上但没给出结论（非网络问题）：不退回旧名单，也不报正常。 */
      this.notify(uiT('notice.license.recheckFailed'), 8000)
      this.emitLicenseChanged()
      return 'unknown'
    }

    const verdict = await checkRevoked(record.licenseKey, { force: true })
    if (verdict === 'hit') {
      applyRevokedListHit(Date.now())
      this.notify(uiT('notice.license.revoked', { id: record.licenseInfo?.id || '' }), 8000)
    } else if (verdict === 'clear') {
      clearRevokedMark()
      this.notify(uiT('notice.license.rechecked'), 4000)
    } else {
      this.notify(
        uiT(revokedLastFailure() === 'offline' ? 'notice.license.recheckOffline' : 'notice.license.recheckSource'),
        8000,
      )
    }
    this.emitLicenseChanged()
    return verdict === 'skipped' ? 'unknown' : verdict
  }

  /** 立即在线核对授权；接口不可达时按失败返回原因（离线 / 源不可达）。 */
  async checkLicenseNow(): Promise<{ ok: boolean; error?: string }> {
    const record = licenseRecord()
    if (!record.licenseKey) return { ok: true }
    try {
      const verdict = await this.recheckLicense()
      if (verdict === 'clear' || verdict === 'hit' || verdict === 'expired') return { ok: true }
      if (verdict === 'unknown') return { ok: false, error: 'unknown' }
      return { ok: false, error: revokedLastFailure() === 'offline' ? 'offline' : 'source' }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  updateState(): { checkedAt: number; latest: string; notified: string; hasUpdate: boolean } {
    const state = pluginUpdateState()
    return {
      checkedAt: state.checkedAt,
      latest: state.latest,
      notified: state.notified,
      hasUpdate: hasUpdate(this.version, state.latest),
    }
  }

  dismissUpdate(): void {
    dismissUpdate(pluginUpdateState().latest)
  }

  changelog(): ChangelogRelease[] {
    return currentChangelog()
  }

  announcement(): Announcement | null {
    return currentAnnouncement()
  }

  getAnnouncementTier(): AnnouncementTier {
    const snap = getLicenseState()
    // 已解锁：pro / patron（含有效试用码）；其余（free / expired / revoked / invalid）按 basic。
    const unlocked = snap.tier === 'pro' || snap.tier === 'patron'
    if (!unlocked) return 'basic'
    return snap.patron ? 'sponsor' : 'pro'
  }

  announcementSeenId(): string {
    return typeof this.dataJson.announcementSeenId === 'string' ? this.dataJson.announcementSeenId : ''
  }

  recordAnnouncementSeen(id: string): void {
    this.dataJson.announcementSeenId = id
    void this.persistDataJson()
  }

  patrons(): Patron[] {
    return currentPatrons()
  }

  getDataRoot(): string {
    return this.settings.dataRoot || ''
  }

  /** 插件实际安装目录（库内相对）：插件目录被改名时以 Obsidian 的 manifests.dir 为准 */
  private pluginDirOf(id: string): string {
    const configDir = this.app.vault.configDir
    const plugins = (this.app as unknown as { plugins?: { manifests?: Record<string, { dir?: string }> } }).plugins
    const dir = plugins?.manifests?.[id]?.dir
    if (dir) return dir.includes('/') ? dir : `${configDir}/${dir}`
    return `${configDir}/plugins/${id}`
  }

  /** 对应插件是否已安装（看 Obsidian 插件清单；未安装时设置里的开关不可操作） */
  isPluginInstalled(id: string): boolean {
    const plugins = (this.app as unknown as { plugins?: { manifests?: Record<string, unknown> } }).plugins
    return Boolean(plugins?.manifests && id in plugins.manifests)
  }

  async setDataRoot(root: string): Promise<void> {
    await this.changeDataRoot(root)
  }

  async backupNow(): Promise<{ file: string; bytes: number }> {
    const dataJsonBytes = utf8Encode(JSON.stringify({ version: 1, ...this.dataJson, settings: this.settings }))
    const result = await createBackup(this.port, this.currentRoot, {
      dataJson: dataJsonBytes,
      keep: this.quota().backupKeep,
    })
    return { file: result.path, bytes: result.bytes }
  }

  /**
   * 高级版权益：同步前自动备份数据目录并轮换保留（引擎每轮 syncAll 前调用）。
   * 同设备 6 小时内最多自动备一次；基础版或关闭 backupAuto 时直接跳过。
   */
  private async autoBackupBeforeSync(): Promise<void> {
    const quota = this.quota()
    if (!quota.autoBackup || this.autoBackupBusy) return
    const now = Date.now()
    if (now - this.lastAutoBackupAt < AUTO_BACKUP_MIN_INTERVAL_MS) return
    this.autoBackupBusy = true
    try {
      const existing = await listBackups(this.port, this.currentRoot)
      const latest = existing[0]?.mtime ?? 0
      if (latest > 0 && now - latest < AUTO_BACKUP_MIN_INTERVAL_MS) {
        this.lastAutoBackupAt = latest
        return
      }
      const result = await this.backupNow()
      this.lastAutoBackupAt = now
      console.debug(`[bz sync] auto backup before sync: ${result.file} (keep ${quota.backupKeep})`)
    } catch (error) {
      console.warn('[bz sync] auto backup before sync failed', error)
    } finally {
      this.autoBackupBusy = false
    }
  }

  async restoreBackup(file?: string): Promise<{ restored: number }> {
    const backups = await listBackups(this.port, this.currentRoot)
    const target = file ? backups.find((b) => b.name === file || b.path === file) : backups[0]
    if (!target) throw new Error(this.t('backup.noBackup'))
    const bytes = await this.port.read(target.path)
    const result = await restoreBackup(this.port, this.currentRoot, bytes, {
      onDataJson: async (raw) => {
        try {
          const parsed = JSON.parse(utf8Decode(raw)) as Record<string, unknown>
          this.dataJson = { ...parsed }
          delete this.dataJson.settings
        } catch {
          /* 备份包里没有合法 data.json：保留现有授权状态 */
        }
      },
      translate: (key, vars) => this.t(key as I18nKey, vars),
    })
    // 恢复备份视为主动接管包里的设备身份（换机保留 deviceId / 配对）：认作本安装，重载后不当作外来拷贝换新身份
    if (this.localInstallId) {
      const restored = await this.store.readJson<SyncState | null>(STATE_FILE_OWN, null)
      if (restored && typeof restored.deviceId === 'string' && restored.deviceId) {
        restored.installId = this.localInstallId
        restored.platform = this.isMobile ? 'mobile' : 'desktop'
        await this.store.writeJson(STATE_FILE_OWN, restored)
      }
    }
    await this.persistDataJson()
    return { restored: result.files }
  }

  /** 切换数据根：校验 → 迁移前备份 → 复制 + 逐字节校验 → 落盘指针 → 重建索引 → 清理旧目录。 */
  private async changeDataRoot(root: string): Promise<{ root: string; moved: number }> {
    const to = resolveDataRoot(root)
    const from = this.currentRoot
    if (to === from) return { root: this.currentRoot, moved: 0 }
    const result = await relocateRoot(
      this.port,
      from,
      to,
      {
        backup: async () => {
          await this.backupNow()
        },
        persist: async () => {
          this.settings.dataRoot = to
          await this.saveSettings()
          this.store.reRoot(to)
          this.currentRoot = to
        },
        rollback: () => {
          this.settings.dataRoot = from
          this.store.reRoot(from)
          this.currentRoot = from
        },
        afterPersist: async () => {
          await this.engine.conflicts.load()
          await this.engine.versions.load()
        },
      },
      undefined,
      (key, vars) => this.t(key as I18nKey, vars),
    )
    if (!result.ok) throw new Error(result.message)
    this.emitDomain()
    return { root: this.currentRoot, moved: result.moved }
  }

  go(page: PageId): void {
    this.openCenter(page)
  }

  toast(message: string, _icon?: string): void {
    new Notice(message, 4000)
  }

  isPaused(): boolean {
    return this.paused
  }

  pause(): void {
    this.setPaused(true)
  }

  resume(): void {
    this.setPaused(false)
  }

  progress(): { done: number; total: number; bytesDone?: number; bytesTotal?: number } | null {
    return this.engine.progress()
  }

  /** 停止本轮同步（在文件/对象边界生效；正在传的那一个文件会传完） */
  stopSync(): void {
    this.engine.requestStop()
  }

  isStopping(): boolean {
    return this.engine.isStopping()
  }

  storageUsage(): { bytes: number; versions: number; backups: number } {
    const usage = this.versionUsage()
    return { bytes: usage.bytes, versions: usage.count, backups: 0 }
  }

  listBackups(): Promise<BackupFile[]> {
    return listBackups(this.port, this.currentRoot)
  }

  changelogStatus(): ChangelogStatus {
    return changelogStatus()
  }

  refreshChangelog(): Promise<boolean> {
    return refreshChangelog({ force: true })
  }

  async resetSettings(): Promise<void> {
    const keep = {
      deviceName: this.settings.deviceName,
      peers: this.settings.peers,
      dataRoot: this.settings.dataRoot,
    }
    this.settings = { ...defaultSettings(), ...keep }
    await this.saveSettings()
    this.updateStatus()
  }

  openDataRootFolder(): void {
    void this.app.workspace.openLinkText(this.currentRoot, '', false)
  }

  openLink(url: string): void {
    openExternalUrl(url)
  }

  /** 手动暂停 / 恢复：只切内存标记并广播事件；定时与自动轮询由引擎 isPaused 钩子跳过。 */
  private setPaused(next: boolean): void {
    if (this.paused === next) return
    this.paused = next
    this.emitDomain()
    this.updateStatus()
  }

  // ─────────────────────────── 保留策略清理 ───────────────────────────

  private async runRetention(): Promise<void> {
    try {
      // 保留天数与备份份数按档位折算：基础版历史 / 回收站 7 天、备份 3 份；高级版不限天数
      const quota = this.quota()
      await runRetention(
        this.port,
        this.currentRoot,
        {
          versionRetentionDays: quota.historyDays,
          versionRetentionCount: this.settings.versionRetentionCount,
          conflictRetentionDays: this.settings.conflictRetentionDays,
          trashRetentionDays: quota.trashDays,
          backupKeep: quota.backupKeep,
        },
        Date.now(),
        (message) => console.debug(`[bz sync] retention: ${message}`),
      )
      await this.engine.gcBlobs()
    } catch (error) {
      console.warn('[bz sync] retention failed', error)
    }
  }

  // ──────────────────────── syncApi 门面 / 上岛 surface 接线 ────────────────────────

  private bootSyncIntegration(): void {
    if (!this.syncApi) this.syncApi = createSyncApi(this.syncApiHost())
    if (!this.surface) {
      this.surface = new SyncSurface(this.surfaceHost())
      this.surface.start()
    }
  }

  private syncApiHost(): SyncApiHost {
    return {
      version: this.version,
      translate: (key, vars) => this.t(key as I18nKey, vars),
      manifest: () => ({ id: this.manifest.id, name: this.manifest.name, version: this.version }),
      listCommands: () => this.commandList,
      executeCommand: (id) => this.executeCommand(id),

      getStatus: () => {
        const status = this.engine?.status()
        const role = this.p2pRole ?? (this.server ? 'host' : null)
        return {
          role,
          online: typeof navigator !== 'undefined' ? navigator.onLine : true,
          lastSyncAt: status?.lastSyncAt ?? null,
          syncing: status?.syncing ?? false,
          pendingConflicts: status?.conflicts ?? 0,
          paused: this.paused,
        }
      },

      collectSnapshot: async () => this.collectSnapshot(),

      listDevices: (): DeviceView[] =>
        this.settings.peers.map((peer) => ({
          id: peer.id,
          name: peer.name,
          online: Boolean(peer.lastSuccessAt && Date.now() - peer.lastSuccessAt < 24 * 60 * 60 * 1000),
          lastSeenAt: peer.lastSeenAt ?? peer.lastSuccessAt ?? null,
          transport: peer.transport ?? 'http',
          platform: peer.platform,
        })),
      unpairDevice: async (id) => this.removePeer(id),

      listConflicts: (): ConflictView[] =>
        this.engine.conflicts
          .list()
          .filter((conflict) => (conflict.status ?? 'open') === 'open')
          .map((conflict) => ({
          id: conflict.id,
          path: conflict.path,
          kind: conflict.kind,
          createdAt: conflict.createdAt,
          summary: conflict.label,
        })),
      conflictDetail: (id): ConflictDetailView | null => {
        const conflict = this.engine.conflicts.find(id)
        if (!conflict) return null
        return {
          id: conflict.id,
          kind: conflict.kind === 'record' ? 'record' : 'file',
          path: conflict.path,
          reason: conflict.reason,
          createdAt: conflict.createdAt,
          peerId: conflict.peerId,
          peerName: conflict.peerName,
          localSize: conflict.localSize,
          remoteSize: conflict.remoteSize,
          localMtime: conflict.localMtime,
          remoteMtime: conflict.remoteMtime,
          fields: conflict.fields,
          summary: conflict.label,
        }
      },
      resolveConflict: async (id, choice) => {
        const conflict = this.engine.conflicts.find(id)
        if (!conflict) return
        if (conflict.kind === 'file') {
          await this.engine.resolveFileConflict(id, choice)
        } else {
          const fields = conflict.fields ?? []
          const choices = Object.fromEntries(
            fields.map((field) => [field, choice === 'remote' ? 'remote' : 'local']),
          ) as Record<string, 'local' | 'remote'>
          await this.engine.resolveRecordConflict(id, choices)
        }
        this.emitDomain()
      },

      syncNow: async () => this.syncAll(),
      pause: async () => this.setPaused(true),
      resume: async () => this.setPaused(false),

      openCenter: async (page?: string) => { this.openCenter(page) },
      openSettings: async () => this.openSettings(),
      openConflicts: async () => this.openConflicts(),
      openVersions: async (path) => this.openVersions(path ?? ''),
      openLedger: async () => this.openLogs(),
      openPatrons: async () => {
        PatronsModal.open(this.app, this, uiT)
      },
      openChangelog: async () => {
        openChangelogModal(this.makeCtx())
      },
      openSupport: async () => {
        this.openSupport()
      },
      openSettingsGroup: async (groupId?: string) => {
        if (groupId) this.openSettingsGroup(groupId)
      },
      openLink: (kind) => {
        const url = this.syncLinks()[kind]
        if (url) openExternalUrl(url)
      },
      links: () => this.syncLinks(),

      backupNow: () => this.backupNow(),
      restoreBackup: (file) => this.restoreBackup(file),
      exportDiagnostics: async () => {
        const written = await this.exportDiagnosticsToRoot()
        return { path: written.markdownPath }
      },
      changeDataRoot: async (root) => this.changeDataRoot(root),
      clearCache: async () => {
        this.fileCache.clear()
        this.fileCacheBytes = 0
        void this.engine.gcBlobs()
      },

      licenseInfo: (): LicenseView => {
        const snap = getLicenseState()
        return {
          tier: snap.tier === 'pro' || snap.tier === 'patron' ? snap.tier : 'free',
          status: snap.tier,
          exp: snap.exp ?? 0,
          patron: Boolean(snap.patron),
        }
      },
      activate: async (code) => {
        const result = await this.activateLicense(code)
        /* 失败原因带整句文案抛给门面，由 wrap 收口成 { ok:false, message } */
        if (!result.ok) throw new Error(result.message || uiT('unlock.err.invalid'))
        const snap = result.snapshot
        const tier: 'pro' | 'patron' = snap.tier === 'patron' ? 'patron' : 'pro'
        return { tier, exp: snap.exp ?? 0 }
      },
      deactivate: async () => this.deactivateLicense(),
      checkLicense: async () => {
        const res = await this.checkLicenseNow()
        return { status: getLicenseState().tier, checkedAt: res.ok ? Date.now() : 0 }
      },
    }
  }

  /** 收集快照碎片（交由 buildSyncSnap 收口脱敏）。 */
  private async collectSnapshot(): Promise<SnapshotSource> {
    const status = this.engine?.status()
    const usage = await summarizeUsage(this.port, this.currentRoot)
    const tail = await this.engine.ledgerTail(5)
    const recent = tail.map((entry) => ({
      at: entry.at,
      ok: entry.result === 'ok',
      files: 1,
      ...(typeof entry.bytes === 'number' && entry.bytes > 0 ? { bytes: entry.bytes } : {}),
    }))
    const onlinePeers = this.settings.peers.filter(
      (peer) => peer.lastSuccessAt && Date.now() - peer.lastSuccessAt < 24 * 60 * 60 * 1000,
    ).length
    const snap = getLicenseState()
    const dirOf = (dir: string) => usage.dirs.find((item) => item.dir === dir)?.files ?? 0
    return {
      status: 'ok',
      paused: this.paused,
      syncing: status?.syncing ?? false,
      online: typeof navigator !== 'undefined' ? navigator.onLine : true,
      lastSyncAt: status?.lastSyncAt ?? null,
      devices: { total: this.settings.peers.length, online: onlinePeers },
      conflicts: status?.conflicts ?? 0,
      recent,
      storage: { bytes: usage.total.bytes, versions: dirOf('versions'), backups: dirOf('backup') },
      license: { tier: snap.tier === 'pro' || snap.tier === 'patron' ? snap.tier : 'free', status: snap.tier },
    }
  }

  /** 五类外链（github / 教程 / 更新日志 / 赞助 / QQ 群）。 */
  private syncLinks(): Record<SyncLinkKind, string> {
    return {
      github: REPO_URL,
      tutorial: videoTutorialUrl(isChineseUI()),
      changelog: RELEASE_URL,
      support: purchaseUrl(isChineseUI()),
      qq: QQ_GROUP_NUMBER,
    }
  }

  private surfaceHost(): SyncSurfaceHost {
    return {
      version: this.version,
      homepage: REPO_URL,
      snapshot: async () => buildSyncSnap(await this.collectSnapshot()),
      act: (action, payload) => this.surfaceAct(action, payload),
      runCommand: (id) => this.executeCommand(id),
      readSettings: () => this.readIslandSettings(),
      writeSetting: async (key, value) => this.writeIslandSetting(key, value),
      t: (key, vars) => uiT(key, vars),
    }
  }

  private readIslandSettings(): Record<string, SurfaceSettingsValue> {
    const stored = (this.dataJson.islandSettings ?? {}) as Record<string, SurfaceSettingsValue>
    return {
      'cards.live': true,
      'cards.conflicts': true,
      'cards.ambient': true,
      'privacy.mask': true,
      ...stored,
    }
  }

  private async writeIslandSetting(
    key: string,
    value: SurfaceSettingsValue,
  ): Promise<{ ok: boolean; message?: string }> {
    const current = (this.dataJson.islandSettings ?? {}) as Record<string, SurfaceSettingsValue>
    current[key] = value
    this.dataJson.islandSettings = current
    await this.persistDataJson()
    return { ok: true }
  }

  /** 上岛动作回传：归一到同步 / 中心 / 冲突 / 暂停恢复；未支持的动作返回 ok:false。 */
  private surfaceAct(action: string, payload: unknown): SurfaceActResult {
    const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
    switch (action) {
      case 'sync-now':
      case 'syncNow':
        void this.syncAll()
        return { ok: true, effects: [{ kind: 'command', command: 'bz-sync:sync-now' }] }
      case 'open-center':
      case 'openCenter':
        this.openCenter(typeof record.page === 'string' ? record.page : undefined)
        return { ok: true }
      case 'open-conflicts':
      case 'openConflicts':
        this.openConflicts()
        return { ok: true }
      case 'pause':
        this.setPaused(true)
        return { ok: true }
      case 'resume':
        this.setPaused(false)
        return { ok: true }
      case 'resolve-local':
      case 'resolve-remote': {
        const first = this.engine.conflicts.list().find((c) => (c.status ?? 'open') === 'open')
        if (!first) return { ok: false, message: this.t('center.noConflicts') }
        void this.syncApiHost().resolveConflict(first.id, action === 'resolve-local' ? 'local' : 'remote')
        return { ok: true }
      }
      case 'open-versions':
      case 'openVersions':
        this.openVersions(typeof record.path === 'string' ? record.path : '')
        return { ok: true }
      case 'open-support':
      case 'openSupport':
        this.openSupport()
        return { ok: true }
      case 'open-settings':
      case 'openSettings':
        this.openSettingsGroup(typeof record.group === 'string' ? record.group : '')
        return { ok: true }
      default:
        return { ok: false, message: this.t('app.unsupportedAction', { action }) }
    }
    void record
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
    await this.store.writeJson(this.stateFile, this.state)
  }

  /** 本机 App 的 localStorage（不随库目录同步）；不可用时返回 null 退回旧行为 */
  private installStorage(): InstallStorage | null {
    try {
      const storage = (window as unknown as { localStorage?: InstallStorage }).localStorage
      return storage ?? null
    } catch {
      return null
    }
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

  /** 注册命令并登记进门面清单（完整 id = bz-sync:<shortId>），供 syncApi / 上岛按 id 回调查找。 */
  private registerCommand(id: string, name: string, callback: () => void): void {
    this.addCommand({ id, name, callback })
    this.commandList.push({ id: `bz-sync:${id}`, name })
    this.commandHandlers.set(`bz-sync:${id}`, callback)
  }

  private executeCommand(id: string): boolean {
    const handler = this.commandHandlers.get(id)
    if (!handler) return false
    handler()
    return true
  }

  private setupCommands(): void {
    this.registerCommand('open-center', this.t('app.cmd.center'), () => this.openCenter())
    this.registerCommand('sync-now', this.t('app.cmd.sync'), () => void this.syncAll())
    this.registerCommand('open-conflicts', this.t('app.cmd.conflicts'), () => this.openConflicts())
    this.registerCommand('open-ledger', this.t('app.cmd.logs'), () => this.openLogs())
    this.registerCommand('open-versions', this.t('versions.menu'), () => this.openVersions(''))
    this.registerCommand('open-settings', this.t('center.settings'), () => this.openSettings())
    this.registerCommand('open-patrons', this.t('app.cmd.patrons'), () => PatronsModal.open(this.app, this, uiT))
    this.registerCommand('open-changelog', this.t('app.cmd.changelog'), () => openChangelogModal(this.makeCtx()))
    this.registerCommand('undo-last', this.t('app.cmd.undo'), () => void this.undoLast())
    this.registerCommand('rescan', this.t('settings.maint.rescan'), () => void this.rescan())
    this.registerCommand('export-diagnostics', this.t('app.cmd.exportDiagnostics'), () => void this.exportDiagnostics())
    this.registerCommand('open-p2p', this.t('p2p.title'), () => this.openP2P())
    this.registerCommand('pause', this.paused ? this.t('app.cmd.resume') : this.t('app.cmd.pause'), () => this.setPaused(!this.paused))
    this.registerCommand('backup-now', this.t('app.cmd.backupNow'), () => void this.backupNow())
    this.registerCommand('check-license', this.t('app.cmd.checkLicense'), () => void this.checkLicenseNow())
  }

  openAnnouncement(): void {
    openAnnouncementModal(this.makeCtx())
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

  /** 本机变更后主动通知已连接的 WS 订阅端（审计项 1）；无连接时静默。 */
  private notifyPeers(kind: 'changed' | 'peers' | 'conflicts' = 'changed'): void {
    try {
      this.wsServer?.notify(kind)
    } catch {
      /* 推送失败不影响本机同步 */
    }
  }

  private setupVaultEvents(): void {
    this.registerEvent(
      this.app.vault.on('create', (file) => {
        if (file instanceof TFile) {
          this.engine?.noteChange('create', file.path)
          this.notifyPeers('changed')
        }
      }),
    )
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile) {
          this.engine?.noteChange('modify', file.path)
          this.notifyPeers('changed')
        }
      }),
    )
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (file instanceof TFile) {
          this.engine?.noteChange('delete', file.path)
          this.notifyPeers('changed')
        }
      }),
    )
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (file instanceof TFile) {
          this.engine?.noteChange('rename', file.path, oldPath)
          this.notifyPeers('changed')
        }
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
    if (!(await this.ensureStoragePreflight())) {
      this.updateStatus()
      return
    }
    const reports = await this.engine.syncAll(true)
    const stopped = this.engine.lastRunStopped()
    let hubResult: { ok: boolean; code?: string } | null = null
    if (!stopped && this.settings.hub?.token) hubResult = await this.runHubSync(true)
    const failed = reports.find((report) => report.error)
    if (stopped) {
      this.notifyStopToast()
    } else if (failed?.error) {
      this.notify(this.syncErrorText(failed.error), 7000)
    } else if (hubResult && !hubResult.ok) {
      this.notify(uiT(hubErrorI18nKey(hubResult.code ?? 'network')), 7000)
    } else if (reports.length > 0 || hubResult?.ok) {
      this.notify(this.t('toast.syncDone'))
    }
    this.updateStatus()
    this.emitDomain()
  }

  /** 停止后的收尾提示：本轮完成 n 个，剩余 m 个下次继续 */
  private notifyStopToast(): void {
    const p = this.engine.stoppedProgress()
    const done = p?.done ?? 0
    const remain = Math.max(0, (p?.total ?? 0) - done)
    this.notify(this.t('toast.syncStopped', { n: done, m: remain }), 6000)
  }

  /**
   * 首次同步前体积预检：有存储已加入空间但还没确认过预检时，逐个弹窗让用户看清将上传多少、可设容量上限 / 排除大目录。
   * 返回 false 表示用户取消（本轮不开始同步）。
   */
  private async ensureStoragePreflight(list?: StorageConfig[]): Promise<boolean> {
    const pending = (list ?? this.settings.storages ?? []).filter(
      (item) => Boolean(item.spaceCode) && item.preflightAt === undefined,
    )
    for (const cfg of pending) {
      const proceed = await new Promise<boolean>((resolve) => {
        new StoragePreflightModal(this.app, this.makeCtx(), cfg, (ok) => resolve(ok)).open()
      })
      if (!proceed) return false
    }
    return true
  }

  /** 只读预检数据：先重扫本地，再按该存储的单文件上限估算上传量 / 最大文件 / 前 5 大目录 */
  async previewStorageUpload(id: string): Promise<StorageUploadPreview | null> {
    const cfg = (this.settings.storages ?? []).find((item) => item.id === id)
    if (!cfg) return null
    try {
      await this.engine.rescan()
    } catch {
      /* 扫描失败用现有快照估算 */
    }
    const limitMB = Math.min(MAX_FILE_LIMIT_MB, Math.max(1, Math.floor(cfg.maxFileMB ?? DEFAULT_MAX_FILE_MB)))
    const preview = this.engine.uploadPreview(limitMB * 1024 * 1024)
    const status = this.engine.status().storages?.find((item) => item.storage.id === id)
    const quotaMB = typeof cfg.quotaMB === 'number' && Number.isFinite(cfg.quotaMB) && cfg.quotaMB > 0 ? cfg.quotaMB : undefined
    return {
      ...preview,
      ...(status?.usageBytes !== undefined ? { usedBytes: status.usageBytes } : {}),
      ...(quotaMB !== undefined ? { quotaBytes: Math.floor(quotaMB * 1024 * 1024) } : {}),
    }
  }

  /** 预检确认：保存容量预算（空/0 = 不设限）并记录确认时间，此后自动同步才会向该存储上传 */
  async confirmStoragePreflight(id: string, quotaMB?: number): Promise<boolean> {
    const cfg = (this.settings.storages ?? []).find((item) => item.id === id)
    if (!cfg) return false
    const normalized = normalizeQuotaMB(quotaMB)
    if (normalized === undefined) delete cfg.quotaMB
    else cfg.quotaMB = normalized
    cfg.preflightAt = Date.now()
    delete cfg.lastError
    await this.saveSettings()
    this.notifyPeersChanged()
    this.updateStatus()
    return true
  }

  async syncPeer(id: string): Promise<void> {
    const report = await this.engine.syncPeer(id, true)
    if (report.error === 'stopped') this.notifyStopToast()
    else if (report.error) this.notify(this.syncErrorText(report.error), 7000)
    else this.notify(this.t('toast.syncDone'))
    this.updateStatus()
    this.emitDomain()
  }

  private syncErrorText(code: string): string {
    if (code === 'delete-guard') return this.t('toast.deleteGuardShort')
    const raw = code.trim()
    if (raw === 'busy' || raw === 'peer-busy') return this.t('center.busy')
    if (raw === 'quota-guard') return this.notifyQuotaGuardText()
    const key = storageErrorKey(raw)
    if (key) return this.t('toast.syncFailed', { e: this.t(key) })

    return this.t('toast.syncFailed', { e: syncErrorReason(this.t, raw) })
  }

  /** quota-guard 的提示：带上具体数字（已用 / 上限 / 待上传） */
  private notifyQuotaGuardText(): string {
    const blocked = this.engine.status().storages?.find((item) => item.quotaBlocked)?.quotaBlocked
    if (blocked) {
      return this.t('toast.quotaGuard', {
        used: formatBytes(blocked.usedBytes),
        limit: formatBytes(blocked.limitBytes),
        n: blocked.pendingFiles,
        size: formatBytes(blocked.pendingBytes),
      })
    }
    return this.t('toast.syncFailed', { e: this.t('storage.err.quotaGuard') })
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
    if (!this.canAddPeerId(peer.id)) {
      const message = this.t('quota.deviceLimit', { max: FREE_QUOTA.devices })
      this.notify(message, 8000)
      throw new SyncHttpError('quota-device-limit')
    }
    this.settings.peers = [...this.settings.peers.filter((item) => item.id !== peer.id), peer]
    this.engine.resetPeerBase(peer.id)
    await this.saveSettings()
    await this.saveState()
    this.updateStatus()
    this.notifyPeersChanged()
    this.emitDomain()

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

  private storageStore(cfg: StorageConfig): ReturnType<typeof createRemoteStore> {
    return createRemoteStore(cfg, (req) => this.rawHttp(req))
  }

  /** 新增/更新直连存储：归一后保存（密码留空由 normalizeStorages 沿用旧值）；无效返回 null */
  async saveStorage(input: Partial<StorageConfig>): Promise<StorageConfig | null> {
    const previous = this.settings.storages ?? []
    const existing = input.id ? previous.find((item) => item.id === input.id) : undefined
    // 基础版额度：直连存储最多 1 个（编辑已有存储不受限；超出直接拒绝，不写配置）
    if (!canAddStorage(this.isPro(), previous.map((item) => item.id), existing?.id)) {
      this.notify(this.t('quota.storageLimit', { max: FREE_QUOTA.storageMax }), 8000)
      return null
    }
    // 入参是完整归一后的配置（UI 用 normalizeStorages 生成）；整条替换，才能把 allowInsecureHttp / prefix 等清掉。
    // 密码留空由 normalizeStorages 的 previous 继承处理；spaceCode 等未改字段由 UI 从旧配置带上。
    const raw: Record<string, unknown> = { ...input, kind: input.kind === 's3' ? 's3' : 'webdav' }
    if (existing) raw.id = existing.id
    const normalized = normalizeStorages([raw], previous)[0]
    if (!normalized) return null
    // 空间密钥随存储保存自动生成（纯本地，不联网、不碰网盘）：不再需要用户手动「创建空间」
    if (!normalized.spaceCode) normalized.spaceCode = createSpace().spaceCode
    // 换了落点（端点/前缀/类型/空间）：之前的首次预检确认作废，重新走一次体积预检
    if (
      existing &&
      (existing.endpoint !== normalized.endpoint ||
        (existing.prefix ?? '') !== (normalized.prefix ?? '') ||
        existing.kind !== normalized.kind ||
        (existing.spaceCode ?? '') !== (normalized.spaceCode ?? ''))
    ) {
      delete normalized.preflightAt
    }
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
      const store = this.storageStore(config)
      await store.testConnection?.(config.prefix ?? '')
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
    if (!(await this.ensureStoragePreflight([cfg]))) {
      this.updateStatus()
      return
    }
    const report = await this.engine.syncStorage(cfg, true)
    if (report.error === 'stopped') this.notifyStopToast()
    else if (report.error) this.notify(this.syncErrorText(report.error), 7000)
    else this.notify(this.t('toast.syncDone'))
    this.updateStatus()
    this.notifyPeersChanged()
  }

  /** 旧数据缺空间密钥时纯本地补生成（只填空，不轮换、不清本机同步状态、不主动联网） */
  async ensureStorageSpace(id: string): Promise<string | null> {
    const cfg = (this.settings.storages ?? []).find((item) => item.id === id)
    if (!cfg) return null
    if (cfg.spaceCode) return cfg.spaceCode
    try {
      cfg.spaceCode = createSpace().spaceCode
    } catch {
      return null
    }
    await this.saveSettings()
    this.notifyPeersChanged()
    return cfg.spaceCode
  }

  /** 只读预览：解析空间码，列远端设备并统计存活文件路径并集；不写本机状态、不保存空间码 */
  async previewStorageJoin(id: string, rawCode: string): Promise<StorageJoinPreview> {
    const cfg = (this.settings.storages ?? []).find((item) => item.id === id)
    if (!cfg) return { ok: false, code: 'storage-missing' }
    const code = parseSpaceCodeInput(rawCode)
    if (!code) return { ok: false, code: 'space-code-invalid' }
    return this.previewJoinWithConfig(cfg, code)
  }

  private async previewJoinWithConfig(cfg: StorageConfig, code: string): Promise<StorageJoinPreview> {
    try {
      const parsed = parseSpaceCode(code)
      const local = newStorageDeviceState(parsed.spaceId)
      const space = new StorageSpace({
        store: this.storageStore(cfg),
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

  /** 解开接入令牌（含网盘配置 + 空间码）并归一成可用的存储配置；失败回安全短码 */
  private async openStorageAccess(
    token: string,
    pin: string,
  ): Promise<{ ok: true; payload: StorageAccessPayload; cfg: StorageConfig } | { ok: false; code: string }> {
    let payload: StorageAccessPayload
    try {
      payload = await openAccessToken(token, pin)
    } catch (error) {
      return { ok: false, code: storageErrorCode(error) }
    }
    const normalized = normalizeStorages([{ ...accessConfigDraft(payload), id: 'access-preview' }], [])[0]
    if (!normalized) return { ok: false, code: 'bad-config' }
    return { ok: true, payload, cfg: normalized }
  }

  /** 接入码只读预览：解密后读取远端设备/文件数；不保存任何配置或凭据 */
  async previewStorageAccess(token: string, pin: string): Promise<StorageAccessPreview> {
    const opened = await this.openStorageAccess(token, pin)
    if (!opened.ok) return { ok: false, code: opened.code }
    const preview = await this.previewJoinWithConfig(opened.cfg, opened.payload.spaceCode)
    if (!preview.ok) return { ok: false, code: preview.code ?? 'storage-error' }
    return {
      ok: true,
      kind: opened.cfg.kind,
      name: opened.cfg.name,
      endpoint: opened.cfg.endpoint,
      ...(opened.cfg.bucket ? { bucket: opened.cfg.bucket } : {}),
      fingerprint: spaceFingerprint(opened.payload.spaceCode),
      devices: preview.devices,
      files: preview.files,
    }
  }

  /** 接入码加入：解密后保存存储配置与空间码并开始同步；同落点同空间已存在则复用原配置并并入新凭据 */
  async joinStorageAccess(token: string, pin: string): Promise<StorageAccessJoinResult> {
    const opened = await this.openStorageAccess(token, pin)
    if (!opened.ok) return { ok: false, code: opened.code }
    const { cfg: draft, payload } = opened
    const list = this.settings.storages ?? []
    const same = list.find(
      (item) =>
        item.kind === draft.kind &&
        item.endpoint === draft.endpoint &&
        (item.prefix ?? '') === (draft.prefix ?? '') &&
        item.spaceCode === payload.spaceCode,
    )
    let target: StorageConfig
    if (same) {
      target = mergeAccessIntoStorage(same, draft)
      this.settings.storages = list.map((item) => (item.id === same.id ? target : item))
    } else {
      // 基础版额度：直连存储最多 1 个；接入码新增第二个直连存储直接拒绝
      if (!canAddStorage(this.isPro(), list.map((item) => item.id))) {
        const message = this.t('quota.storageLimit', { max: FREE_QUOTA.storageMax })
        this.notify(message, 8000)
        return { ok: false, code: 'storage-limit' }
      }
      let id = randomHex(8)
      while (list.some((item) => item.id === id)) id = randomHex(8)
      target = { ...draft, id }
      this.settings.storages = [...list, target]
    }
    delete target.lastError
    delete target.preflightAt
    target.lastSyncAt = undefined
    await this.saveSettings()
    this.notifyPeersChanged()
    window.setTimeout(() => void this.syncStorage(target.id).then(() => this.updateStatus()), 200)
    return { ok: true, storageId: target.id }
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
      delete current.preflightAt
      current.lastSyncAt = undefined
      await this.saveSettings()
    }
    this.notifyPeersChanged()
    window.setTimeout(() => void this.syncStorage(id).then(() => this.updateStatus()), 200)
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

  /** 凭据头名（不区分大小写）：携带这些头才按凭据传输做强校验。 */
  private static readonly CREDENTIAL_HEADERS = new Set(['x-bz-key', 'authorization', 'cookie', 'x-amz-security-token'])

  private transportGuardOptions(): TransportSecurityOptions {
    const ts = this.settings.transportSecurity
    return {
      allowLoopbackHttp: ts?.allowLoopbackHttp === true,
      requireTls: ts?.requireTls === true,
    }
  }

  /**
   * 出站凭据强校验（审计项 14）：明文非回环地址携带凭据 → 强告警并阻断；
   * 回环明文 / 显式开发例外放行；TLS 直接放行。告警只记稳定码，不含凭据与地址。
   */
  private guardOutboundCredential(url: string, headers: Record<string, string | undefined>, label: string): void {
    const hasCredential = Object.keys(headers).some((name) => BzSyncPlugin.CREDENTIAL_HEADERS.has(name.toLowerCase()))
    if (!hasCredential) return
    const opts = this.transportGuardOptions()
    const assessment = assessTransport(url, opts)
    if (assessment.secure) return
    try {
      assertCredentialTransport(url, opts)
    } catch (error) {
      this.recordTransportWarning(assessment.warningKey || 'security.plaintextNonLoopback')
      throw error instanceof TransportSecurityError ? error : new TransportSecurityError('insecure-credential-transport', label)
    }
  }

  /** 记录一条可测试的传输安全强告警（去重、不堆积）。 */
  private recordTransportWarning(code: string): void {
    if (!this.transportWarnings.includes(code)) this.transportWarnings.push(code)
  }

  /** 当前传输安全告警清单（供状态/诊断/测试读取；只含稳定码）。 */
  transportSecurityWarnings(): string[] {
    return [...this.transportWarnings]
  }

  private async httpPost(req: { url: string; method: 'POST'; headers: Record<string, string>; body: string }): Promise<{ status: number; text: string }> {
    this.guardOutboundCredential(req.url, req.headers, 'http-post')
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
    this.guardOutboundCredential(req.url, req.headers ?? {}, 'raw-http')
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


  // ── Hub 中继（接入引擎 syncHubPeer 接缝；凭据只存插件 data.json）──
  private hubSyncing = false

  private hubHttp(): HubBlobHttpFn {
    return async (req) => {
      this.guardOutboundCredential(req.url, req.headers, 'hub')
      let body: ArrayBuffer | undefined
      if (req.body) {
        const buf = new ArrayBuffer(req.body.byteLength)
        new Uint8Array(buf).set(req.body)
        body = buf
      }
      const res = await obsRequestUrl({
        url: req.url,
        method: req.method,
        headers: req.headers,
        ...(body !== undefined ? { body } : {}),
        throw: false,
      })
      const headers: Record<string, string | undefined> = {}
      for (const [k, v] of Object.entries(res.headers ?? {})) headers[k.toLowerCase()] = v
      return { status: res.status, headers, body: new Uint8Array(res.arrayBuffer) }
    }
  }

  private buildHubTransport(): HubPeerTransport {
    const cfg = this.settings.hub
    if (!cfg) throw new Error('hub-not-configured')
    const vk = fromBase64Url(cfg.vk)
    if (!vk || vk.length !== 32) throw new Error('bad-vk')
    return new HubPeerTransport({
      hubUrl: cfg.hubUrl,
      vaultId: cfg.vaultId,
      token: cfg.token,
      vk,
      deviceName: this.settings.deviceName,
      platform: this.isMobile ? 'mobile' : 'desktop',
      http: this.hubHttp(),
    })
  }

  async runHubSync(manual: boolean): Promise<{ ok: boolean; code?: string }> {
    const cfg = this.settings.hub
    if (!cfg?.token) return { ok: false, code: 'hub-not-configured' }
    if (this.hubSyncing) return { ok: false, code: 'busy' }
    this.hubSyncing = true
    this.updateStatus()
    try {
      const transport = this.buildHubTransport()
      try {
        const peer: PeerConfig = {
          id: hubPeerId(cfg.vaultId),
          name: this.t('hub.device.name'),
          address: cfg.hubUrl,
          token: cfg.token,
          platform: this.isMobile ? 'mobile' : 'desktop',
          hasServer: false,
          autoSync: cfg.autoSync,
          transport: 'http' as const,
        }
        const report = await this.engine.syncHubPeer(peer, transport, manual)
        const current = this.settings.hub
        if (current && current.vaultId === cfg.vaultId && current.token === cfg.token) {
          if (report.ok) {
            current.lastSyncAt = Date.now()
            delete current.lastError
          } else if (report.error !== 'stopped') {
            current.lastError = report.error ?? 'network'
          }
          await this.saveSettings()
        }
        this.updateStatus()
        this.emitDomain()
        return report.ok ? { ok: true } : { ok: false, code: report.error ?? 'network' }
      } finally {
        transport.close()
      }
    } catch (error) {
      const code = error instanceof HubApiError ? error.code : extractHubErrorCode(error)
      if (this.settings.hub) {
        this.settings.hub.lastError = code
        try {
          await this.saveSettings()
        } catch {
          /* 忽略写盘失败 */
        }
      }
      this.updateStatus()
      return { ok: false, code }
    } finally {
      this.hubSyncing = false
      this.updateStatus()
    }
  }

  hubStatus() {
    const cfg = this.settings.hub
    const baseUrl = cfg?.hubUrl ?? this.settings.hubServerUrl ?? ''
    return {
      configured: Boolean(cfg?.token),
      hubUrl: baseUrl,
      vaultId: cfg?.vaultId ?? '',
      deviceId: cfg?.deviceId ?? '',
      autoSync: cfg?.autoSync ?? true,
      syncing: this.hubSyncing,
      ...(cfg?.lastSyncAt !== undefined ? { lastSyncAt: cfg.lastSyncAt } : {}),
      ...(cfg?.lastError ? { lastError: cfg.lastError } : {}),
    }
  }

  async testHub(hubUrl?: string): Promise<{ ok: boolean; version?: string; code?: string }> {
    const target = normalizeHubUrl(hubUrl ?? this.settings.hub?.hubUrl ?? this.settings.hubServerUrl ?? '')
    if (!target) return { ok: false, code: 'hub-url' }
    try {
      const health = await hubHealth(this.hubHttp(), target)
      return { ok: true, version: health.version }
    } catch (error) {
      const code = error instanceof HubApiError ? error.code : extractHubErrorCode(error)
      return { ok: false, code }
    }
  }

  async saveHubServerUrl(hubUrl: string): Promise<{ ok: boolean; code?: string }> {
    const target = normalizeHubUrl(hubUrl)
    if (!target) return { ok: false, code: 'hub-url' }
    this.settings.hubServerUrl = target
    await this.saveSettings()
    return { ok: true }
  }

  async joinHubInvite(link: string): Promise<{ ok: boolean; code?: string }> {
    const deviceId = this.engine.deps.state.deviceId
    const res = await hubEnrollFromLink(this.hubHttp(), {
      link,
      deviceId,
      platform: this.isMobile ? 'mobile' : 'desktop',
      now: Date.now(),
    })
    if (!res.ok) return { ok: false, code: res.code }
    this.settings.hub = {
      ...res.config,
      autoSync: true,
    }
    this.settings.hubServerUrl = res.config.hubUrl
    await this.saveSettings()
    const first = await this.runHubSync(true)
    this.notify(this.t('hub.join.success'))
    return first.ok ? { ok: true } : { ok: true, code: first.code }
  }

  async createHubVault(opts: { hubUrl: string; adminToken: string }): Promise<{ ok: boolean; code?: string }> {
    const target = normalizeHubUrl(opts.hubUrl)
    if (!target) return { ok: false, code: 'hub-url' }
    const vaultId = toBase64Url(randomBytes(16))
    const vk = toBase64Url(randomBytes(32))
    const deviceId = this.engine.deps.state.deviceId
    try {
      const created = await hubAdminCreateVault(this.hubHttp(), {
        hubUrl: target,
        adminToken: opts.adminToken.trim(),
        vaultId,
        deviceId,
        platform: this.isMobile ? 'mobile' : 'desktop',
      })
      this.settings.hub = {
        hubUrl: target,
        vaultId,
        token: created.deviceToken,
        vk,
        deviceId,
        autoSync: true,
      }
      this.settings.hubServerUrl = target
      await this.saveSettings()
      await this.runHubSync(true)
      this.notify(this.t('hub.vault.created'))
      return { ok: true }
    } catch (error) {
      const code = error instanceof HubApiError ? error.code : extractHubErrorCode(error)
      return { ok: false, code }
    }
  }

  async connectHubWithToken(opts: {
    hubUrl: string
    vaultId: string
    token: string
    vk: string
    deviceId?: string
  }): Promise<{ ok: boolean; code?: string }> {
    const target = normalizeHubUrl(opts.hubUrl)
    const vk = fromBase64Url(opts.vk.trim())
    if (!target) return { ok: false, code: 'hub-url' }
    if (!vk || vk.length !== 32 || !opts.token.trim()) return { ok: false, code: 'invite-invalid' }
    const deviceId = opts.deviceId?.trim() || this.engine.deps.state.deviceId
    const transport = new HubPeerTransport({
      hubUrl: target,
      vaultId: opts.vaultId.trim(),
      token: opts.token.trim(),
      vk,
      deviceName: this.settings.deviceName,
      platform: this.isMobile ? 'mobile' : 'desktop',
      http: this.hubHttp(),
    })
    try {
      await transport.state()
      this.settings.hub = {
        hubUrl: target,
        vaultId: opts.vaultId.trim(),
        token: opts.token.trim(),
        vk: opts.vk.trim(),
        deviceId,
        autoSync: true,
      }
      this.settings.hubServerUrl = target
      await this.saveSettings()
      this.notify(this.t('hub.status.connected'))
      return { ok: true }
    } catch (error) {
      const code = error instanceof HubApiError ? error.code : extractHubErrorCode(error)
      return { ok: false, code }
    } finally {
      transport.close()
    }
  }

  async inviteToHub(ttlSec = 600): Promise<{ ok: boolean; code?: string; link?: string; expiresAt?: number }> {
    const cfg = this.settings.hub
    if (!cfg?.token) return { ok: false, code: 'hub-not-configured' }
    try {
      const res = await hubRequestInviteLink(this.hubHttp(), {
        hubUrl: cfg.hubUrl,
        deviceToken: cfg.token,
        vaultId: cfg.vaultId,
        vk: cfg.vk,
        ttlSec,
      })
      return { ok: true, link: res.link, expiresAt: res.expiresAt }
    } catch (error) {
      const code = error instanceof HubApiError ? error.code : extractHubErrorCode(error)
      return { ok: false, code }
    }
  }

  async syncHubNow(): Promise<{ ok: boolean; code?: string }> {
    return this.runHubSync(true)
  }

  async disconnectHub(): Promise<void> {
    const cfg = this.settings.hub
    if (cfg) await this.engine.forgetPeer(hubPeerId(cfg.vaultId))
    this.settings.hub = undefined
    await this.saveSettings()
    this.updateStatus()
    this.emitDomain()
  }

  openHubModal(prefillLink?: string): void {
    new HubModal(this, () => {
      this.updateStatus()
      this.emitDomain()
    }, prefillLink).open()
  }

  private async handleHubInviteParams(params: Record<string, string>): Promise<void> {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (typeof value === 'string') query.append(key, value)
    }
    const link = `obsidian://bz-sync-hub?${query.toString()}`
    this.openHubModal(link)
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
   * 空间深链 `obsidian://bz-sync-space…`：
   * - 新接入链接 `?v=2&a=<接入令牌>`：打开接入确认弹窗（输口令 → 预览 → 确认后带入网盘配置入空间），无需本机已有配置。
   * - 旧空间码链接 `?c=<空间码>`：只携带空间码；WebDAV 地址/账号需本机已有配置——只有唯一一个存储时直接用它，否则引导去设置。
   */
  private async handleSpaceParams(params: Record<string, string>): Promise<void> {
    const rawVersion = (params.v ?? '').trim()
    const rawAccess = (params.a ?? params.token ?? '').trim()
    if (rawVersion === '2' || rawAccess !== '') {
      if (!isValidAccessToken(rawAccess)) {
        this.notify(this.t('storage.join.badLink'), 6000)
        return
      }
      new StorageJoinAccessModal(this, rawAccess, '', () => this.updateStatus()).open()
      return
    }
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
  /** 解析二维码链接（obsidian://bz-sync-pair?... 或配对 JSON）并完成配对；供应用内扫码与粘贴链接调用。 */
  async pairFromLink(link: string): Promise<{ ok: boolean; error?: string }> {
    const trimmed = link.trim()
    const payload = parsePairingLink(trimmed)
    if (!payload) {
      const error = this.t('pair.qrScanInvalid')
      this.notify(error)
      return { ok: false, error }
    }
    return this.runPairPayload(payload)
  }

  private async handlePairParams(params: Record<string, string>): Promise<void> {
    const payload = normalizePayload(params)
    if (!payload) {
      this.notify(this.t('pair.fail', { e: 'bad-link' }))
      return
    }
    await this.runPairPayload(payload)
  }

  private async runPairPayload(payload: PairingPayload): Promise<{ ok: boolean; error?: string }> {
    const check = checkPairing(payload, { now: Date.now(), selfDeviceId: this.state.deviceId })
    if (check === 'self') {
      const error = this.t('pair.self')
      this.notify(error)
      return { ok: false, error }
    }
    if (check !== 'ok') {
      const error = this.t('pair.expired')
      this.notify(error)
      return { ok: false, error }
    }
    // 基础版额度：配对前先卡设备数，超限不发起配对、不落 peer
    if (!this.canAddPeerId(payload.deviceId)) {
      const error = this.t('quota.deviceLimit', { max: FREE_QUOTA.devices })
      this.notify(error, 8000)
      return { ok: false, error }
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
        const message = this.t('pair.fail', { e: diagnosisText(this.t, classifyFailure(error)) })
        this.notify(message, 7000)
        return { ok: false, error: message }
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
    return { ok: true }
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
    if (this.mdnsDiscovery) {
      this.mdnsDiscovery.stop()
      this.mdnsDiscovery = null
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
      { roomId, password, relayUrls: this.settings.p2pRelayUrls, turn: this.settings.turn },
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
    const peers = this.activePeers().filter(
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
    // 基础版额度：已配对数已到上限时不再发起新的 P2P 配对
    const quota = this.quota()
    if (quota.pairedDevices !== null && this.settings.peers.length >= quota.pairedDevices) {
      const message = this.t('quota.deviceLimit', { max: quota.pairedDevices })
      this.notify(message, 8000)
      throw new Error(message)
    }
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
      // 对端身份已知后再卡一次额度（超限不继续配对、不落 peer）
      if (!this.canAddPeerId(hello.deviceId)) {
        const message = this.t('quota.deviceLimit', { max: FREE_QUOTA.devices })
        this.notify(message, 8000)
        throw new Error(message)
      }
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
      commit: async (peerId, req) => {
        await this.engine.recordPeerCommit(peerId, req.files, req.data, req.dataDeleted)
        // 入站同步成功后立即刷新已打开的页面（设备页在线状态/最近同步时间）
        this.notifyPeersChanged()
        this.emitDomain()
      },
      getPairCode: () => this.ensurePairCode(),
      hasPeer: (deviceId) => this.activePeers().some((peer) => peer.id === deviceId),
      pair: async (info) => {
        const existing = this.settings.peers.find((peer) => peer.id === info.deviceId)
        // 基础版额度：对端来配对也要卡设备数（超出上限直接拒绝，不落 peer）
        if (!this.canAddPeerId(info.deviceId)) {
          throw new SyncHttpError('quota-device-limit')
        }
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
        for (const peer of this.activePeers()) {
          const expected = encrypted ? keyIdOf(peer.token) : peer.token
          if (timingSafeEqual(expected, key)) return { id: peer.id, token: peer.token }
        }
        return null
      },
      checkReplay: (peerId, nonce, timestamp) => this.replayCache.accept(peerId, nonce, timestamp),
      syncLock: this.syncLock,
      // 局域网通道不设单文件上限（大文件直接收，不再按 maxFileMB 拒收）
      maxUploadBytes: () => Number.POSITIVE_INFINITY,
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
    const httpsModule = this.nodeBuiltin('https')
    const tls = tlsReadiness(this.settings.tls)
    // 审计项 7：TLS 半配（缺证书或缺私钥）给强告警；明文非回环不得携带凭据（出站闸门另拦）
    if (this.settings.tls && !tls.ready) {
      this.recordTransportWarning(tls.reason === 'missing-tls-cert' ? 'security.missingTlsCert' : 'security.missingTlsKey')
    }
    this.starting = true
    try {
      const deps: ServerDeps = {
        http,
        httpsModule: httpsModule ?? undefined,
        tls: this.settings.tls,
        onTlsFallback: () => this.recordTransportWarning('security.missingTlsModule'),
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
          this.wsServer = attachWsServer({ ...deps, wsLimits: this.settings.wsLimits }, server.raw)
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
      if (this.settings.tls && !tls.ready) {
        // 审计项 7：TLS 半配（缺证书或缺私钥）→ 台账记一条强告警；非回环明文凭据由出站闸门阻断
        await this.engine.ledger.append({
          at: Date.now(),
          peerId: '',
          peerName: '',
          action: 'server-start',
          result: 'info',
          detail: tls.reason === 'missing-tls-cert' ? 'tls-missing-cert' : 'tls-missing-key',
        })
      }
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
    this.startMdnsDiscovery()
  }

  /** mDNS/DNS-SD 浏览（审计项 5）：复用已建实例；移动端 / 无 dgram / 建 socket 失败时静默禁用。 */
  private startMdnsDiscovery(): void {
    if (this.mdnsDiscovery || this.isMobile) return
    const dgram = this.nodeBuiltin('dgram')
    if (!dgram) return
    void (async () => {
      try {
        const handle = startMdnsDiscovery({
          dgram,
          platform: this.isMobile ? 'mobile' : 'desktop',
          selfDeviceId: this.state?.deviceId ?? '',
          selfAddresses: this.addressViews().map((view) => view.address),
          selfDeviceName: this.settings.deviceName,
          serverPort: this.server?.port ?? this.settings.port,
          onPeer: (peer) => {
            this.onDiscovered({
              deviceId: peer.deviceId,
              deviceName: peer.deviceName,
              address: peer.address,
              port: peer.port,
              platform: this.isMobile ? 'mobile' : 'desktop',
              lastSeenAt: Date.now(),
            })
          },
          log: (message) => console.debug(`[bz sync] ${message}`),
        })
        this.mdnsDiscovery = handle
      } catch (error) {
        console.error('[bz sync] mdns failed', error)
      }
    })()
  }

  private onDiscovered(peer: DiscoveredPeer): void {
    this.discovered.add(peer)
    const host = hostOfAddress(peer.address)
    if (isPrivateLanIPv4(host)) this.rememberDiscoveredAddress(peer.address)
    const known = this.settings.peers.find((item) => item.id === peer.deviceId)
    if (!known) return
    // UDP 未鉴权：只把私有 IPv4 的合法候选记为候补（lastDiscoveredAddress），绝不直接写当前 address
    const changed =
      isPrivateLanIPv4(host) && recordPeerDiscovery(known, peer.address)
    known.lastSeenAt = peer.lastSeenAt
    if (changed) void this.saveSettings().then(() => this.updateStatus())
  }

  /**
   * 手动/定时刷新附近设备（手机端「附近设备」页打开与停留期间调用）。
   * 手机端没有本地 HTTP server 也不收发 UDP 广播，必须走 HTTP hello 主动探测。
   * 并发重入时复用同一次扫描 Promise，避免叠加网段请求。
   */
  async refreshDiscovered(): Promise<void> {
    if (this.settings.discoveryEnabled === false) return
    if (!this.httpDiscoveryRunning) {
      this.httpDiscoveryRunning = this.refreshHttpDiscovery().finally(() => {
        this.httpDiscoveryRunning = null
      })
    }
    await this.httpDiscoveryRunning
  }

  private async refreshHttpDiscovery(): Promise<void> {
    this.initDiscoveryMemory()
    const extraLocalIps: string[] = []
    for (const view of this.addressViews()) {
      if (view.usable && isPrivateLanIPv4(view.address) && !extraLocalIps.includes(view.address)) extraLocalIps.push(view.address)
    }
    const delivered = new Set<string>()
    const peerHosts = this.settings.peers.map((p) => hostOfAddress(p.address)).filter(Boolean)
    // 审计项 5：优先复用上次可用地址/网段，再合并本机网段
    const priorityHosts = this.discoveryMemory!.priorityHosts(peerHosts)
    const extraSegments = this.settings.discoverySegments ?? []
    const fetchImpl =
      typeof window !== 'undefined' && typeof window.fetch === 'function'
        ? (window.fetch.bind(window) as unknown as FetchLike)
        : undefined
    const peers = await scanHttpDiscovery({
      http: (req) => this.httpPost(req),
      fetchImpl,
      selfDeviceId: this.state.deviceId,
      preferredPort: this.settings.port || DEFAULT_PORT,
      extraLocalIps,
      priorityHosts,
      extraSegments,
      onFound: (peer) => {
        delivered.add(peer.deviceId)
        this.onDiscovered(peer)
      },
    })
    for (const peer of peers) {
      if (!delivered.has(peer.deviceId)) this.onDiscovered(peer)
    }
  }

  /** 一次连接成功后把地址/网段记进发现记忆（审计项 5）。 */
  private rememberDiscoveredAddress(address: string): void {
    this.initDiscoveryMemory()
    this.discoveryMemory!.remember(address)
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
    if (this.activeLanPair) throw new SyncHttpError('pair-busy')
    if (peer.deviceId === this.state.deviceId) throw new SyncHttpError('pair-self')
    if (this.settings.peers.some((item) => item.id === peer.deviceId)) throw new SyncHttpError('already-paired')
    // 基础版额度：发现配对前先卡设备数，超限不发起配对、不落 peer
    if (!this.canAddPeerId(peer.deviceId)) {
      this.notify(this.t('quota.deviceLimit', { max: FREE_QUOTA.devices }), 8000)
      throw new SyncHttpError('quota-device-limit')
    }
    this.activeLanPair = true
    try {
      // 手机端同样支持 S7 发现配对：作为请求方走 HTTP + WebCrypto ECDH，对端桌面弹确认码。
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
      // H2：落 peer 只用发现记录并经 hello + 解密响应双重校验过的 deviceId，不信任响应里的任意 peerId。
      // 手机端无本地 server，主动连接走已验证可达的 HTTP 同步通道；桌面沿用 WS 优先。
      await this.addPeer({
        id: peer.deviceId,
        name: result.deviceName || peer.deviceName,
        address: peer.address,
        token: result.token,
        platform: result.platform,
        hasServer: true,
        autoSync: true,
        transport: this.isMobile ? 'http' : 'ws',
      })
      if (!this.isMobile) this.notify(this.t('pair.success', { name: result.deviceName || peer.deviceName }))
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
  /** 组装脱敏诊断输出（core/diagnostics 白名单脱敏）。 */
  private async buildDiagnosticsOutput(): Promise<{ output: DiagnosticsOutput; now: number }> {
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
    return { output, now }
  }

  /** 导出诊断到数据根 diagnostics/ 下（md + json 同名，带脱敏说明）。 */
  private async exportDiagnosticsToRoot(): Promise<{ markdownPath: string }> {
    const { output, now } = await this.buildDiagnosticsOutput()
    const written = await writeDiagnosticsToDataRoot(this.port, this.currentRoot, output, now)
    return { markdownPath: written.markdownPath }
  }

  async exportDiagnostics(): Promise<void> {
    try {
      const { markdownPath } = await this.exportDiagnosticsToRoot()
      this.notify(this.t('toast.diagnosticsExported', { path: `${markdownPath}/` }), 8000)

    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.notify(this.t('toast.diagnosticsFailed', { e: message }), 7000)
    }
  }

  notify(message: string, timeout = 4000): void {
    new Notice(message, timeout)
  }

  // ───────────────────────────── 界面入口 ─────────────────────────────

  openCenter(page?: string): void {
    if (page === 'announcement') {
      this.openAnnouncement()
      return
    }
    if (page === 'support') {
      this.openSupport()
      return
    }
    if (page === 'patrons') {
      PatronsModal.open(this.app, this, uiT)
      return
    }
    if (page === 'changelog') {
      openChangelogModal(this.makeCtx())
      return
    }
    void this.revealShell(page)
  }

  openSupport(): void {
    new SupportModal(this.app, { host: this, t: uiT }).open()
  }

  private async revealShell(page?: string, group?: string, path?: string): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(SHELL_VIEW_TYPE)[0]
    const leaf = existing ?? this.app.workspace.getLeaf('tab')
    if (!existing) {
      const state: Record<string, string> = { page: page ?? 'settings' }
      if (group) state.group = group
      if (path) state.path = path
      await leaf.setViewState({ type: SHELL_VIEW_TYPE, active: true, state })
    }
    await this.app.workspace.revealLeaf(leaf)
    const view = leaf.view
    if ((page || group || path) && view instanceof BzSyncShellView) {
      view.openTarget(page ?? 'settings', group, path ? { path } : undefined)
    }
  }

  private readUiLang(): UiLocale {
    const raw = this.dataJson.uiLang
    return raw === 'zh' || raw === 'en' || raw === 'auto' ? raw : 'auto'
  }

  private applyUiLang(pref: UiLocale): void {
    setLocale(pref)
    // auto 模式下按 Obsidian 界面语言探测（与旧引擎 moment.locale() 同一来源）；
    // 固定 zh/en 时不注入探测源，避免被环境语言覆盖。
    setLocaleDetector(pref === 'auto' ? () => moment.locale() : null)
    this.lang = (pref === 'auto' ? moment.locale().toLowerCase().startsWith('zh') : pref === 'zh') ? 'zh' : 'en'
    this.t = createT(this.lang)
  }

  uiLang(): UiLocale {
    return this.readUiLang()
  }

  async setUiLang(lang: 'auto' | 'zh' | 'en'): Promise<void> {
    this.dataJson.uiLang = lang
    this.applyUiLang(lang)
    await this.persistDataJson()
    for (const leaf of this.app.workspace.getLeavesOfType(SHELL_VIEW_TYPE)) {
      if (leaf.view instanceof BzSyncShellView) leaf.view.refreshCurrent()
    }
  }

  openSettingsGroup(groupId: string): void {
    void this.revealShell('settings', groupId)
  }

  /** 给命令 / 设置门牌 / 弹窗用的最小页面上下文（新壳未打开时也能开弹窗）。 */
  private makeCtx(): PageCtx {
    return {
      host: this,
      app: this.app,
      t: uiT,
      openModal: (modal) => modal.open(),
      go: (page) => void this.revealShell(page),
      goRecords: (sub) => void this.revealShell(sub === 'ledger' ? 'ledger' : sub),
      openSettingsGroup: (groupId) => void this.revealShell('settings', groupId),
    }
  }

  openConflicts(): void {
    this.openCenter('conflicts')
  }

  openResolver(conflict: ConflictRecord): void {
    new ConflictResolveModal(this.makeCtx(), conflict).open()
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
    void this.revealShell('versions', undefined, path || undefined)
  }

  openRestoreCenter(): void {
    this.openCenter('versions')

  }


  openLogs(): void {
    this.openCenter('ledger')
  }

  openSettings(): void {
    this.openCenter('settings')
  }

  registerWindowInterval(handle: number): void {
    this.registerInterval(handle)
  }
}
