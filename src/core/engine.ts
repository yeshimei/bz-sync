/**
 * 同步引擎：把「扫描 → 计划 → 搬运/合并 → 记账」这条链路串起来。
 * 它不碰 UI，也不直接依赖 Obsidian；平台差异由 FilePort / http 注入。
 */
import { sha256 } from './hash'
import { mergeTexts } from './merge3'
import { canonical, hashRecord, mergeRecord, recordLabel, resolveRecord, type RecordLoser } from './record'
import { normalizeVaultPath, shouldIgnore, type IgnoreOptions } from './path'
import { planFiles, type PlanItem } from './planner'
import {
  checkDeleteGuard,
  checkLocalDeleteGuard,
  countUndeletedFiles,
  pairMovedPaths,
  type PathHash,
} from './delete-guard'
import { randomHex } from './crypto'
import { classifyFailure, peerConnectionState, recordPeerDiagnosis, type DiagnosisCode } from './diagnosis'
import { failureKindOfCode, syncFailureKind } from './failure-kind'
import { LocalWriteGate } from './local-write-gate'
import { backoffDelay, isUnrecoverableCode } from './backoff'
import { markPeerAddressGood, peerAddressCandidates } from './peer-address'
import {
  emptyState,
  mergeAgreement,
  pruneTombstonesBounded,
  setLocalFile,
  setLocalRecord,
  setPeerBase,
  toManifest,
} from './state'
import { isTextPath } from './text'
import {
  MAX_MERGE_BYTES,
  type ConflictRecord,
  type DataCollectionInfo,
  type DeletionBatch,
  type LedgerEntry,
  type Manifest,
  type PeerConfig,
  type Settings,
  type StorageConfig,
  type StorageDeviceStatus,
  type StorageStatus,
  type SyncReport,
  type SyncState,
  type TransportKind,
  type UploadPreview,
  type VersionEntry,
} from './types'
import type { JsonRecord } from './types'
import { utf8Decode, utf8Encode } from './bytes'
import type { DataRecordSet } from './adapters/bz-bill'
import { BillAdapter, type DataAdapter } from './adapters/bz-bill'
import { parseDocPath } from './adapters/json-doc'
import { ReaderAdapter } from './adapters/bz-reader'
import { createBzAdapter, createHomeAdapter, createReviewAdapter, resolveSafeVaultDir } from './adapters/plugins'
import { collectionPluginId, DEFAULT_MAX_FILE_MB, isPluginDataSyncEnabled, MAX_FILE_LIMIT_MB } from './settings'
import type { PluginDataId } from './types'
import { BlobStore, ConflictIgnoreStore, ConflictStore, DeletionBatchStore, LedgerStore, UndoStore, VersionStore, type PluginStore, type UndoEntry } from '../platform/storage'
import type { FilePort } from '../platform/file-port'
import { parentDir } from '../platform/file-port'
import { PeerClient, SyncHttpError, type HttpFn, type PeerTransport } from '../platform/client'
import { CANDIDATE_PROBE_TIMEOUT_MS, testPeerConnection } from '../platform/diagnose'
import { DownloadResumeStore } from '../platform/download-resume'
import { atomicWriteFile, recoverAtomicBackups } from '../platform/atomic-file'
import { previewVersionContent, type VersionPreview } from './version-preview'
import type { RawHttpFn } from '../platform/raw-http'
import { StorageDeviceTransport } from '../platform/storage-transport'
import { parseSpaceCode } from '../platform/storage-crypto'
import { checkQuotaFailClosed } from '../platform/storage-usage'
import { createRemoteStore } from '../platform/storage-store'
import { isValidStorageConfigId } from './settings'
import {
  newStorageDeviceState,
  storageErrorCode,
  StorageSpace,
  StorageSpaceError,
  StorageStateStore,
  type PublishResult,
  type StorageDeviceListing,
  type StoragesLocalFile,
} from '../platform/storage-space'


/** 直连存储容量预算的保护线：用到配额的这个比例就不再上传（给后续编辑留余量） */
export const STORAGE_QUOTA_GUARD_RATIO = 0.9

/** 可注入时钟：退避定时与随机抖动走这里，测试不依赖真实 sleep。 */
export interface EngineClock {
  now(): number
  setTimeout(fn: () => void, ms: number): number
  clearTimeout(handle: number): void
  random(): number
}

/** 解决前内容已漂移（打开冲突后两侧内容被改动）：拒绝覆盖，提示重载，不写新改动。 */
export class ConflictDriftError extends Error {
  readonly conflictId: string
  readonly code = 'conflict-drift'
  constructor(conflictId: string) {
    super('conflict-drift')
    this.name = 'ConflictDriftError'
    this.conflictId = conflictId
  }
}

/** LWW 落败信封（§19）：restore 链路识别后走记录级字段恢复，不落 `#` 文件。 */
interface LoserEnvelope {
  collection: string
  recordId: string
  field: string
  winner: 'local' | 'remote'
  base: unknown
  local: unknown
  remote: unknown
  reason: string
  at: number
}

/** 已解决冲突的保留期：本地完整保留两份版本与处理记录，30 天内可查看 / 撤回；超期自动清理 */
export const RESOLVED_CONFLICT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** 已解决冲突最多保留的条数（按 resolvedAt 保留最新，超出的淘汰最旧） */
export const RESOLVED_CONFLICT_KEEP_MAX = 100
/** 墓碑裁剪单批处理量（有界批量，避免一次全量 O(n²)） */
const TOMBSTONE_PRUNE_BATCH = 500

export interface EngineDeps {
  port: FilePort
  store: PluginStore
  configDir: string
  settings: () => Settings
  state: SyncState
  saveState: () => Promise<void>
  saveSettings: () => Promise<void>
  http: HttpFn
  /** 直连 WebDAV 的原始 HTTP（任意 method/二进制 body，由 main 用 requestUrl 注入）；缺省时存储同步报 raw-http-unavailable */
  rawHttp?: RawHttpFn
  /** 由 main 注入 WS 客户端，core 不直接依赖浏览器 WebSocket */
  createWsClient?: (opts: {
    address: string
    token: string
    deviceId: string
    deviceName: string
    platform: 'desktop' | 'mobile'
    encryption: boolean
    timeoutMs: number
    reconnect: false
    downloadSessions?: DownloadResumeStore
  }) => PeerTransport
  /** 由 main 注入 P2P 直连客户端，core 不直接依赖 Trystero */
  createP2pClient?: (opts: {
    address: string
    token: string
    deviceId: string
    deviceName: string
    platform: 'desktop' | 'mobile'
    encryption: boolean
    timeoutMs: number
  }) => PeerTransport
  /** 可选角色钩子：决定本轮是否主动向对端发起连接（P2P 角色规则由 main 注入）。 */
  shouldInitiate?: (peer: PeerConfig) => boolean
  isMobile: boolean
  platform: 'desktop' | 'mobile'
  deviceName: () => string
  notify: (message: string, timeout?: number) => void
  translate?: (key: string, vars?: Record<string, string | number>) => string
  notifyConflicts?: (count: number) => void
  reloadPlugin: (id: string) => Promise<void>
  onStatus: () => void
  log: (message: string) => void
  /** 测试注入的时钟；默认 Date.now / window 定时器 / Math.random */
  clock?: EngineClock
  /** 是否处于前台；默认看 document.visibilityState（无 document 视为可见） */
  isForeground?: () => boolean
  /** 当前数据根（库相对）；扫描与路径判定时排除，避免把自己的状态目录同步出去 */
  dataRoot?: () => string
  /** 插件实际安装目录解析（缺省 `<configDir>/plugins/<id>`；插件目录被改名时由 main 注入） */
  pluginDir?: (id: string) => string
  /** 手动暂停同步：定时与自动同步轮询在暂停时跳过（手动命令不受影响） */
  isPaused?: () => boolean
  /** 每轮 syncAll 开始前钩子（高级版同步前自动备份挂在这里；抛错不影响同步） */
  beforeSync?: () => Promise<void> | void

}

/** 单台设备的退避快照：失败计数只在内存，重载后归零。 */
export interface PeerRetrySnapshot {
  failures: number
  stopped: boolean
  nextAt?: number
}

interface RetryState {
  failures: number
  stopped: boolean
  timer: number | null
  nextAt?: number
}

export interface EngineStatus {
  syncing: boolean
  conflicts: number
  lastSyncAt?: number
  lastError?: string
  peers: Array<{ peer: PeerConfig; syncing: boolean; lastSyncAt?: number; retry?: PeerRetrySnapshot }>
  /** 直连存储（WebDAV/S3）状态；旧调用方可忽略 */
  storages?: StorageStatus[]

}

export class SyncEngine {
  readonly deps: EngineDeps
  readonly blobs: BlobStore
  readonly conflicts: ConflictStore
  readonly ignored: ConflictIgnoreStore
  readonly deletionBatches: DeletionBatchStore
  readonly undo: UndoStore
  readonly ledger: LedgerStore
  readonly versions: VersionStore
  private adapters: DataAdapter[]
  private dataSets = new Map<string, DataRecordSet>()
  private dataPaths = new Set<string>()
  /** bz 保险库密文目录（库内相对，`.ENCRYPT`）；未解析到为 null */
  private safeVaultDir: string | null = null
  /** 保险库数据同步开关（默认关）；关时该目录下的已同步基线保持不动，不向对端传播删除 */
  private safeVaultEnabled = false
  private syncingPeers = new Set<string>()
  private syncingStorages = new Set<string>()
  private storageDevices = new Map<string, StorageDeviceStatus[]>()
  private storageBlocked = new Map<string, Array<{ deviceId: string; deviceName: string; rev: number; observedRev: number }>>()
  private storageStateCache: StoragesLocalFile | null = null
  private storageStateStore: StorageStateStore | null = null
  /** 发布存储 manifest 时按 hash 找本地文件路径的懒索引（每次 syncStorage 重置） */
  private localBlobIndex: Map<string, string> | null = null

  private readonly localWrite = new LocalWriteGate()
  private syncingAll = false
  /** 批量解决进行中：单条解决不再各自触发同步，收尾只调度一次 */
  private batchResolving = false
  private lastError: string | undefined
  private lastSyncAt: number | undefined
  private refreshTimer: number | null = null
  private pendingPaths = new Set<string>()
  private syncTimer: number | null = null
  private intervalTimer: number | null = null
  private disposed = false
  private readonly clock: EngineClock
  private readonly foreground: () => boolean
  private retries = new Map<string, RetryState>()
  private retryQueue = new Set<string>()
  private drainingRetries = false
  private pendingForegroundSync = false
  private settingsEpoch = 0
  private readonly downloadStores = new Map<string, DownloadResumeStore>()
  /** 本轮「停止同步」请求：只在文件/对象边界生效，不打断正在传的那一个文件 */
  private stopRequested = false
  private stoppedRun = false
  /** 本轮进度（文件数 + 字节数）；未在同步时为 null */
  private progressState: { done: number; total: number; bytesDone: number; bytesTotal: number } | null = null
  /** 直连存储最近一次估算的云端占用字节（对象清单大小之和） */
  private storageUsageBytes = new Map<string, number>()
  /** 直连存储容量到线被拦下的明细（quota-guard） */
  private storageQuotaBlocked = new Map<string, { usedBytes: number; limitBytes: number; pendingBytes: number; pendingFiles: number }>()
  /** 已落恢复中心的 LWW 落败值去重键（同 hash+路径不重复写入） */
  private readonly persistedLoserKeys = new Set<string>()
  /** 各存储配置最近一次远端 blob GC 时间（节流，best-effort） */
  private readonly storageGcLastAt = new Map<string, number>()
  /** 远端孤儿 blob GC 最小间隔（毫秒）：6 小时一轮，同步成功后顺带触发 */
  private static readonly STORAGE_GC_INTERVAL_MS = 6 * 60 * 60 * 1000

  constructor(deps: EngineDeps) {
    this.deps = deps
    const pluginDir = deps.pluginDir ?? ((id: string) => `${deps.configDir}/plugins/${id}`)
    this.adapters = [
      createBzAdapter(pluginDir, deps.translate),
      createReviewAdapter(pluginDir, deps.translate),
      new BillAdapter(),
      new ReaderAdapter(),
      createHomeAdapter(pluginDir, deps.translate),
    ]
    this.clock = deps.clock ?? {
      now: () => Date.now(),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (handle) => window.clearTimeout(handle),
      random: () => Math.random(),
    }
    this.foreground = deps.isForeground ?? (() => typeof document === 'undefined' || document.visibilityState !== 'hidden')
    this.blobs = new BlobStore(deps.store)
    this.conflicts = new ConflictStore(deps.store)
    this.ignored = new ConflictIgnoreStore(deps.store)
    this.deletionBatches = new DeletionBatchStore(deps.store, (message) => deps.log?.(message))
    this.undo = new UndoStore(deps.store)
    this.ledger = new LedgerStore(deps.store)
    this.versions = new VersionStore(
      deps.store,
      20,
      100 * 1024 * 1024,
      () => deps.settings().versionRetentionDays ?? 30,
      () => this.clock.now(),
      (message) => deps.log?.(message),
    )
  }

  async init(): Promise<void> {
    await this.deletionBatches.load()
    await this.conflicts.load()
    await this.ignored.load()
    await this.versions.load()
    await this.scanAll({ recover: true })
    await this.gcBlobs()
    await this.pruneResolvedConflicts()
    await this.pruneTombstonesBatched()
    this.startInterval()
  }

  /** 自动清理超保留期 / 超保留条数的已解决冲突；open 与新产生冲突一律不动。返回本次清理条数。 */
  async pruneResolvedConflicts(
    maxAgeMs: number = RESOLVED_CONFLICT_RETENTION_MS,
    maxCount: number = RESOLVED_CONFLICT_KEEP_MAX,
  ): Promise<number> {
    return this.conflicts.pruneResolved(maxAgeMs, this.clock.now(), maxCount)
  }

  /** 已处理的冲突（保留期内，可按 resolvedAt 撤回 / 查看）；按 resolvedAt 倒序，最新在前。 */
  listResolvedConflicts(): ConflictRecord[] {
    return this.conflicts
      .list()
      .filter((item) => item.status === 'resolved')
      .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt))
  }

  /** 有界批量裁剪墓碑：单趟匹配存活记录摘掉复活墓碑，保留裁剪结果与审计计数；失败不丢数据。 */
  private async pruneTombstonesBatched(): Promise<void> {
    try {
      const audit = pruneTombstonesBounded(this.deps.state, TOMBSTONE_PRUNE_BATCH)
      if (audit.revived > 0) {
        await this.deps.saveState()
        await this.ledger.append({
          at: this.clock.now(),
          peerId: this.deps.state.deviceId,
          peerName: this.deps.settings().deviceName,
          action: 'auto-merge',
          result: 'info',
          detail: `prune-tombstones scanned=${audit.records} revived=${audit.revived}`,
        })
      }
    } catch (error) {
      this.deps.log(`tombstone prune failed: ${error instanceof Error ? error.name : 'unknown'}`)
    }
  }

  /** 清理没有任何基线引用的旧内容，控制插件目录体积 */
  async gcBlobs(): Promise<void> {
    const keep = new Set<string>()
    for (const meta of Object.values(this.deps.state.files)) {
      if (meta.hash) keep.add(meta.hash)
    }
    for (const peer of Object.values(this.deps.state.peers)) {
      for (const hash of Object.values(peer.files)) if (hash) keep.add(hash)
      for (const bucket of Object.values(peer.data)) {
        for (const hash of Object.values(bucket)) if (hash) keep.add(hash)
      }
    }
    for (const bucket of Object.values(this.deps.state.data)) {
      for (const hash of Object.values(bucket)) if (hash) keep.add(hash)
    }
    // L3/R2：GC 前显式等待版本索引裁剪落盘；flush 失败（写盘/IO）时绝不删 blob，跳过本轮 GC，待重试恢复后再清理
    try {
      await this.versions.flush()
    } catch (error) {
      this.deps.log(`version index flush failed; skipping blob gc (${error instanceof Error ? error.name : 'unknown'})`)
      return
    }
    for (const hash of this.versions.hashes()) keep.add(hash)
    try {
      await this.blobs.gc(keep)
    } catch (error) {
      this.deps.log(`blob gc failed: ${error instanceof Error ? error.name : 'unknown'}`)
    }
  }

  /** 设备已移除/重配：丢掉该 peer 的下载续传缓存、待确认远端批次与遗留 pendingPush，避免复用 id 时串旧状态。 */
  async forgetPeer(peerId: string): Promise<void> {
    this.downloadStores.delete(peerId)
    await this.deletionBatches.load()
    await this.deletionBatches.removeRemoteForPeer(peerId)
    this.deps.state.pendingPush = this.deps.state.pendingPush.filter((entry) => entry.peerId !== peerId)
    this.deps.onStatus()
  }

  dispose(): void {
    this.disposed = true
    this.localWrite.dispose()
    this.retryQueue.clear()
    for (const state of this.retries.values()) this.clearRetryTimer(state)
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer)
    if (this.syncTimer) window.clearTimeout(this.syncTimer)
    if (this.intervalTimer) window.clearInterval(this.intervalTimer)
    this.downloadStores.clear()
  }

  status(): EngineStatus {
    const settings = this.deps.settings()
    return {
      syncing: this.syncingAll || this.syncingPeers.size > 0 || this.syncingStorages.size > 0,
      conflicts: this.conflicts.openCount(),
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      peers: settings.peers.map((peer) => ({
        peer,
        syncing: this.syncingPeers.has(peer.id),
        lastSyncAt: peer.lastSyncAt,
        retry: this.retrySnapshot(peer.id),
      })),
      storages: (settings.storages ?? []).map((storage) => ({
        storage,
        syncing: this.syncingStorages.has(storage.id),
        lastSyncAt: storage.lastSyncAt,
        lastError: storage.lastError,
        devices: this.storageDevices.get(storage.id) ?? [],
        blocked: this.storageBlocked.get(storage.id) ?? [],
        ...(this.storageUsageBytes.has(storage.id) ? { usageBytes: this.storageUsageBytes.get(storage.id) } : {}),
        ...(this.storageQuotaBlocked.has(storage.id) ? { quotaBlocked: this.storageQuotaBlocked.get(storage.id) } : {}),
      })),
    }
  }

  // ───────────────────────── 停止 / 进度 / 体积预检 ─────────────────────────

  /** 请求停止本轮同步：只在文件/对象边界生效（正在传的那一个文件会传完）；未在同步时无效果。 */
  requestStop(): void {
    if (!(this.syncingAll || this.syncingPeers.size > 0 || this.syncingStorages.size > 0)) return
    if (this.stopRequested) return
    this.stopRequested = true
    this.deps.onStatus()
  }

  /** 本轮是否已收到停止请求（UI 显示「正在停止…」用） */
  isStopping(): boolean {
    return this.stopRequested
  }

  /** 最近一轮被停止时的进度快照（用于「已停止：本轮完成 n 个，剩余 m 个」提示） */
  private lastStoppedProgress: { done: number; total: number; bytesDone: number; bytesTotal: number } | null = null

  /** 最近一轮是否被用户停止（收尾提示用） */
  lastRunStopped(): boolean {
    return this.stoppedRun
  }

  /** 最近一轮被停止时的进度快照；未被停止时为 null */
  stoppedProgress(): { done: number; total: number; bytesDone: number; bytesTotal: number } | null {
    return this.lastStoppedProgress ? { ...this.lastStoppedProgress } : null
  }

  /** 当前同步进度（done/total 文件数 + 字节数）；空闲时为 null */
  progress(): { done: number; total: number; bytesDone: number; bytesTotal: number } | null {
    return this.progressState ? { ...this.progressState } : null
  }

  private throwIfStopped(): void {
    if (this.stopRequested) throw new Error('stopped')
  }

  private progressBegin(): void {
    this.progressState = { done: 0, total: 0, bytesDone: 0, bytesTotal: 0 }
  }

  private progressAdd(totalFiles: number, totalBytes: number): void {
    if (!this.progressState) this.progressState = { done: 0, total: 0, bytesDone: 0, bytesTotal: 0 }
    this.progressState.total += Math.max(0, totalFiles)
    this.progressState.bytesTotal += Math.max(0, totalBytes)
    this.deps.onStatus()
  }

  private progressBump(bytes: number): void {
    if (!this.progressState) this.progressState = { done: 0, total: 0, bytesDone: 0, bytesTotal: 0 }
    this.progressState.done += 1
    this.progressState.bytesDone += Math.max(0, bytes)
    this.deps.onStatus()
  }

  /** 单文件上限过滤：超过上限的本地文件不参与该通道的出站（push / merge / conflict 都跳过） */
  private filterPlansByLimit(plans: PlanItem[], maxFileBytes: number): PlanItem[] {
    if (!Number.isFinite(maxFileBytes)) return plans
    return plans.filter((item) => {
      if (item.action !== 'push' && item.action !== 'merge' && item.action !== 'conflict') return true
      const meta = this.deps.state.files[item.path]
      return !(meta && !meta.deleted && meta.size > maxFileBytes)
    })
  }

  /** 只读体积预检：按当前扫描到的本地文件估算上传量、被单文件上限跳过的量、最大文件与前 5 大目录 */
  uploadPreview(maxFileBytes: number): UploadPreview {
    const folders = new Map<string, { bytes: number; files: number }>()
    let files = 0
    let bytes = 0
    let skippedLargeCount = 0
    let skippedLargeBytes = 0
    let largest: { path: string; size: number } | null = null
    for (const [path, meta] of Object.entries(this.deps.state.files)) {
      if (meta.deleted) continue
      const size = typeof meta.size === 'number' && meta.size > 0 ? meta.size : 0
      if (Number.isFinite(maxFileBytes) && size > maxFileBytes) {
        skippedLargeCount += 1
        skippedLargeBytes += size
        continue
      }
      files += 1
      bytes += size
      if (size > 0 && (!largest || size > largest.size)) largest = { path, size }
      const slash = path.indexOf('/')
      const dir = slash > 0 ? path.slice(0, slash) : '/'
      const entry = folders.get(dir) ?? { bytes: 0, files: 0 }
      entry.bytes += size
      entry.files += 1
      folders.set(dir, entry)
    }
    const topFolders = [...folders.entries()]
      .map(([path, info]) => ({ path, bytes: info.bytes, files: info.files }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 5)
    return { files, bytes, skippedLargeCount, skippedLargeBytes, largest, topFolders }
  }

  listConflicts(): ConflictRecord[] {
    return this.conflicts.list()
  }

  dataCollections(): DataCollectionInfo[] {
    return [...this.dataSets.values()]
      .map((set) => ({
        key: set.key,
        label: set.label,
        path: set.path,
        format: set.format,
        idField: set.idField,
        count: set.records.size,
        reloadPlugin: set.reloadPlugin,
      }))
      .sort((a, b) => a.key.localeCompare(b.key))
  }

  manifest(): Manifest {
    return toManifest(
      this.deps.state,
      this.deps.deviceName(),
      this.deps.platform,
      this.deps.platform === 'desktop',
    )
  }

  // ───────────────────────────── 扫描 ─────────────────────────────

  /**
   * 重新扫描（受本机写互斥保护）：等待出站/本地写入结束后才扫描并恢复遗留备份；
   * 与在飞原子写/同步串行，不让恢复循环删掉正在替换的 temp/backup。
   */
  async rescan(): Promise<void> {
    if (this.disposed) return
    const acquired = await this.localWrite.enterOutbound()
    if (!acquired) return
    try {
      if (this.disposed) return
      await this.scanAll({ recover: true })
    } finally {
      this.localWrite.leave('outbound')
    }
  }

  /**
   * 扫描本机文件。默认不执行崩溃恢复清理；只有 init（尚无并发写）、syncPeer（已持本机写权）与
   * 受 gate 保护的 rescan 才传 recover:true，避免通用扫描并发删掉在飞原子写的 temp/backup。
   */
  async scanAll(options: { recover?: boolean } = {}): Promise<void> {
    if (options.recover) await recoverAtomicBackups(this.deps.port)
    await this.deletionBatches.load()
    await this.scanData()
    const settings = this.deps.settings()
    let changed = false
    let entries
    try {
      entries = await this.deps.port.list()
      // 保险库密文常在配置目录（.obsidian）里，而 port.list() 默认跳过配置目录：显式补扫放行前缀
      if (this.safeVaultEnabled && this.safeVaultDir && this.deps.port.listDir) {
        try {
          const extra = await this.deps.port.listDir(this.safeVaultDir)
          if (extra.length) entries = entries.concat(extra)
        } catch {
          /* 目录不存在或不可读 */
        }
      }
    } catch (error) {
      this.deps.log(`scan list failed: ${String(error)}`)
      return
    }
    const ignore = this.ignoreOptions()
    const seen = new Set<string>()
    // 数据集合文件与忽略项从文件清单里摘掉：不产生墓碑，也不参与文件同步
    for (const path of Object.keys(this.deps.state.files)) {
      if (this.isPausedVaultPath(path)) continue
      if (shouldIgnore(path, ignore)) {
        delete this.deps.state.files[path]
        changed = true
      }
    }
    const addedForMove: PathHash[] = []
    for (const entry of entries) {
      if (shouldIgnore(entry.path, ignore)) {
        continue
      }
      seen.add(entry.path)
      const prev = this.deps.state.files[entry.path]
      if (
        prev &&
        !prev.deleted &&
        prev.size === entry.size &&
        prev.mtime === entry.mtime &&
        prev.hash
      ) {
        continue
      }
      try {
        const bytes = await this.deps.port.read(entry.path)
        const hash = sha256(bytes)
        setLocalFile(this.deps.state, entry.path, {
          hash,
          size: bytes.length,
          mtime: entry.mtime,
        })
        await this.rememberText(entry.path, bytes)
        if (!prev || prev.deleted || prev.hash !== hash) addedForMove.push({ path: entry.path, hash })
        changed = true
      } catch {
        /* 文件在扫描中被删 */
      }
    }
    // 本机待确认删除批次：这些路径仍缺文件时不重复建批次/不产生墓碑；已恢复的路径从批次中剔除
    // deleteGuardPercent=0 关闭本机保护也适用于已有本机批次：清掉批次，让缺失路径按普通删除建墓碑
    let localBatches = this.deletionBatches.list().filter((batch) => batch.direction === 'local')
    if (settings.deleteGuardPercent <= 0 && localBatches.length > 0) {
      for (const batch of localBatches) await this.deletionBatches.remove(batch.id)
      localBatches = []
    }
    const pendingLocalPaths = new Set<string>()
    for (const batch of localBatches) {
      for (const item of batch.files) pendingLocalPaths.add(item.path)
      const kept = batch.files.filter((item) => {
        const meta = this.deps.state.files[item.path]
        return !seen.has(item.path) && Boolean(meta && !meta.deleted)
      })
      if (kept.length === batch.files.length) continue
      if (kept.length === 0) {
        await this.deletionBatches.remove(batch.id)
      } else {
        const total = countUndeletedFiles(this.deps.state.files)
        await this.deletionBatches.update({
          ...batch,
          files: kept,
          count: kept.length,
          total,
          percent: total > 0 ? Math.round((kept.length / total) * 100) : 0,
        })
      }
    }
    const missing: PathHash[] = []
    for (const [path, meta] of Object.entries(this.deps.state.files)) {
      if (meta.deleted) continue
      if (seen.has(path)) continue
      // 保险库同步关闭期间：基线保持原样，不产生本机删除
      if (this.isPausedVaultPath(path)) continue
      if (shouldIgnore(path, ignore)) continue

      if (pendingLocalPaths.has(path)) continue
      missing.push({ path, hash: meta.hash })
    }
    const paired = pairMovedPaths(missing, addedForMove)
    for (const move of paired.moved) {
      // 改名：旧路径墓碑照常建立，但不计入删除阈值
      setLocalFile(this.deps.state, move.from, null)
      changed = true
    }
    const remainingDeletes = paired.remainingDeletes
    if (remainingDeletes.length > 0) {
      const active =
        settings.deleteGuardPercent > 0
          ? this.deletionBatches.list().find((batch) => batch.direction === 'local')
          : undefined
      if (active) {
        // 已有待确认本机删除批次：新缺文件并入同一批，不重复弹
        const existing = new Map(active.files.map((item) => [item.path, item] as const))
        for (const item of remainingDeletes) {
          if (!existing.has(item.path)) existing.set(item.path, { path: item.path, hash: item.hash })
        }
        const files = [...existing.values()]
        const total = countUndeletedFiles(this.deps.state.files)
        await this.deletionBatches.update({
          ...active,
          files,
          count: files.length,
          total,
          percent: total > 0 ? Math.round((files.length / total) * 100) : 0,
        })
      } else {
        const total = countUndeletedFiles(this.deps.state.files)
        const guard = checkLocalDeleteGuard({ deletes: remainingDeletes.length, total })
        if (settings.deleteGuardPercent > 0 && guard.blocked) {
          const batch: DeletionBatch = {
            id: `del-${Date.now().toString(36)}-${randomHex(4)}`,
            direction: 'local',
            peerId: '',
            peerName: '',
            createdAt: Date.now(),
            files: remainingDeletes.map((item) => ({ path: item.path, hash: item.hash })),
            count: remainingDeletes.length,
            total,
            percent: Math.round(guard.ratio),
          }
          await this.deletionBatches.add(batch)
          this.deps.notify(
            this.deps.translate?.('center.deleteBatch.local', { n: batch.count }) ??
              `本机少了 ${batch.count} 个文件，是否删除并同步？`,
            8000,
          )
          this.deps.onStatus()
        } else {
          for (const item of remainingDeletes) {
            setLocalFile(this.deps.state, item.path, null)
            changed = true
          }
        }
      }
    }
    if (changed) await this.deps.saveState()
  }

  /** 当前扫描的忽略口径（含保险库显式放行前缀） */
  private ignoreOptions(): IgnoreOptions {
    const settings = this.deps.settings()
    return {
      excludeFolders: settings.excludeFolders,
      dataPaths: this.dataPaths,
      configDir: this.deps.configDir,
      dataRoot: this.deps.dataRoot?.(),
      allowPaths: this.safeVaultEnabled && this.safeVaultDir ? [this.safeVaultDir] : [],
    }
  }

  /** 保险库目录是否处于「关闭同步但保留基线」的暂停态（不建墓碑、不从清单抹掉） */
  private isPausedVaultPath(path: string): boolean {
    if (this.safeVaultEnabled || !this.safeVaultDir) return false
    const p = normalizeVaultPath(path)
    const prefix = normalizeVaultPath(this.safeVaultDir)
    return Boolean(p && prefix && (p === prefix || p.startsWith(`${prefix}/`)))
  }

  /** 解析 bz 保险库目录并更新开关状态（每次扫描前刷新，目录随 bz 设置变化） */
  private async refreshSafeVault(settings: Settings): Promise<void> {
    this.safeVaultEnabled = settings.syncSafeVault === true && settings.syncBillData !== false
    const pluginDir = this.deps.pluginDir ?? ((id: string) => `${this.deps.configDir}/plugins/${id}`)
    try {
      const dir = await resolveSafeVaultDir(this.deps.port, pluginDir('bz'))
      this.safeVaultDir = normalizeVaultPath(dir) || null
    } catch {
      this.safeVaultDir = null
    }
  }

  private async scanData(): Promise<void> {
    const settings = this.deps.settings()
    await this.refreshSafeVault(settings)
    if (!settings.syncBillData) {
      this.dataSets.clear()
      this.dataPaths.clear()
      return
    }
    const nextSets: DataRecordSet[] = []
    for (const adapter of this.adapters) {
      // 分插件开关：关掉的插件不扫描、不产生集合（已同步基线保持不动，重新打开后继续）
      if (!isPluginDataSyncEnabled(settings, adapter.id as PluginDataId)) continue
      try {
        const sets = await adapter.detect(this.deps.port, this.deps.configDir)
        nextSets.push(...sets)
      } catch (error) {
        this.deps.log(`data detect failed (${adapter.id}): ${String(error)}`)
      }
    }
    const nextPaths = new Set(nextSets.map((set) => set.path))
    this.dataSets = new Map(nextSets.map((set) => [set.key, set]))
    this.dataPaths = nextPaths
    // §22：解析问题入台账并按 i18n key 映射提示；坏行存在时集合保守只读，不原位重写
    for (const set of nextSets) {
      if (set.valid && (!set.issues || set.issues.length === 0)) continue
      await this.ledger.append({
        at: Date.now(),
        peerId: '',
        peerName: '',
        action: 'error',
        path: set.path,
        result: 'info',
        detail: this.describeDataIssue(set),
      })
    }
    let changed = false
    const nextKeys = new Set(nextSets.map((set) => set.key))
    // 整份账本文件被删掉时，集合不会出现在 detect 结果里；这里补记删除，
    // 否则 manifest 会一直带着已经不存在的记录，对端会推回来并撞上 collection-unknown。
    for (const [key, meta] of Object.entries(this.deps.state.dataFiles)) {
      if (nextKeys.has(key)) continue
      // 插件开关关着：没检测不代表文件被删，基线原样保留（暂停语义）
      const pluginId = collectionPluginId(key)
      if (pluginId && !isPluginDataSyncEnabled(settings, pluginId)) continue
      const oldPath = meta.path ?? (key.startsWith('bz-bill:') ? `bz-bill/${key.slice('bz-bill:'.length)}` : '')
      if (oldPath && (await this.deps.port.exists(oldPath))) continue
      const ids = Object.keys(this.deps.state.data[key] ?? {})
      if (ids.length === 0) continue
      for (const id of ids) setLocalRecord(this.deps.state, key, id, null)
      changed = true
    }
    for (const set of nextSets) {
      if (!set.valid) continue
      const prev = this.deps.state.dataFiles[set.key]
      const hashes: Record<string, string> = {}
      for (const [id, record] of set.records) {
        const hash = hashRecord(record)
        hashes[id] = hash
        if (prev?.hash !== set.fileHash) {
          const text = canonical(record)
          if (text.length <= MAX_MERGE_BYTES) await this.blobs.putText(hash, text)
        }
      }
      if (prev?.hash === set.fileHash && prev.mtime === set.mtime) {
        continue
      }
      const prevHashes = this.deps.state.data[set.key] ?? {}
      for (const id of Object.keys(prevHashes)) {
        if (!(id in hashes)) setLocalRecord(this.deps.state, set.key, id, null)
      }
      for (const [id, hash] of Object.entries(hashes)) {
        setLocalRecord(this.deps.state, set.key, id, hash)
      }
      this.deps.state.dataFiles[set.key] = { hash: set.fileHash, mtime: set.mtime, path: set.path }
      changed = true
    }
    if (changed) await this.deps.saveState()
  }

  /** 文件系统事件：只刷受影响路径，再触发一次同步（去抖） */
  noteChange(type: 'create' | 'modify' | 'delete' | 'rename', path: string, oldPath?: string): void {
    if (this.disposed) return
    if (type === 'rename' && oldPath) this.pendingPaths.add(normalizeVaultPath(oldPath))
    this.pendingPaths.add(normalizeVaultPath(path))
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer)
    this.refreshTimer = window.setTimeout(() => {
      void this.flushRefresh()
    }, 600)
  }

  private async flushRefresh(): Promise<void> {
    if (this.disposed) return
    const acquired = await this.localWrite.enterOutbound()
    if (!acquired) return
    try {
      if (this.disposed) return
      const paths = [...this.pendingPaths]
      this.pendingPaths.clear()
      if (paths.length === 0) return
      let changed = false
      let dataChanged = false
      const ignore = this.ignoreOptions()
      // 数据根/配置目录/排除目录/临时文件不参与文件同步：这些路径的事件（尤其是本插件自己写
      // ledger/state/storages 触发的 vault modify）不能去 scheduleSync，否则会形成
      // 「同步 → 写 ledger → vault 事件 → flushRefresh → 再调度同步」的死循环。
      // dataPaths（记录级适配器文件）被 shouldIgnore 拦下，但仍需走 scanData，故保留。
      const relevant = paths.filter((path) => Boolean(path) && (this.dataPaths.has(path) || !shouldIgnore(path, ignore)))
      if (relevant.length === 0) return
      // 任一已知文件消失都走全量 scanAll：统一做改名配对与本机批量删除拦截，绝不逐条直接写墓碑
      for (const path of relevant) {
        if (!path) continue
        if (shouldIgnore(path, ignore)) continue

        const st = await this.deps.port.stat(path)
        if (!st && this.deps.state.files[path] && !this.deps.state.files[path]!.deleted) {
          await this.scanAll()
          this.deps.onStatus()
          this.scheduleSync()
          return
        }
      }
      for (const path of relevant) {
        if (!path) continue
        if (this.dataPaths.has(path)) dataChanged = true
        if (shouldIgnore(path, ignore)) continue

        const st = await this.deps.port.stat(path)
        if (!st) {
          if (this.deps.state.files[path] && !this.deps.state.files[path]!.deleted) {
            setLocalFile(this.deps.state, path, null)
            changed = true
          }
          continue
        }
        try {
          const bytes = await this.deps.port.read(path)
          setLocalFile(this.deps.state, path, { hash: sha256(bytes), size: bytes.length, mtime: st.mtime })
          await this.rememberText(path, bytes)
          changed = true
        } catch {
          /* 文件又没了 */
        }
      }
      if (dataChanged) {
        await this.scanData()
      }
      if (changed) await this.deps.saveState()
      this.deps.onStatus()
      this.scheduleSync()
    } finally {
      this.localWrite.leave('outbound')
    }
  }

  scheduleSync(delay = 1600): void {
    if (this.disposed) return
    const settings = this.deps.settings()
    if (!settings.autoSync) return
    if (this.deps.isPaused?.()) {
      if (this.syncTimer) window.clearTimeout(this.syncTimer)
      return
    }
    if (this.syncTimer) window.clearTimeout(this.syncTimer)
    this.syncTimer = window.setTimeout(() => {
      void this.syncAll(false)
    }, delay)
  }

  private startInterval(): void {
    if (this.intervalTimer) window.clearInterval(this.intervalTimer)
    const tick = (): void => {
      if (this.disposed) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const settings = this.deps.settings()
      if (!settings.autoSync) return
      if (this.deps.isPaused?.()) return
      void this.syncAll(false)
    }
    this.intervalTimer = window.setInterval(tick, Math.max(10, this.deps.settings().syncIntervalSec) * 1000)
  }

  /** 设置里的间隔改了要重开定时器 */
  restartInterval(): void {
    this.startInterval()
  }

  // ───────────────────────────── 每设备退避 / 恢复 ─────────────────────────────

  private retrySnapshot(peerId: string): PeerRetrySnapshot {
    const state = this.retries.get(peerId)
    if (!state) return { failures: 0, stopped: false }
    return {
      failures: state.failures,
      stopped: state.stopped,
      ...(state.nextAt !== undefined ? { nextAt: state.nextAt } : {}),
    }
  }

  private ensureRetry(peerId: string): RetryState {
    let state = this.retries.get(peerId)
    if (!state) {
      state = { failures: 0, stopped: false, timer: null }
      this.retries.set(peerId, state)
    }
    return state
  }

  private clearRetryTimer(state: RetryState): void {
    if (state.timer !== null) {
      this.clock.clearTimeout(state.timer)
      state.timer = null
    }
    state.nextAt = undefined
  }

  private resetRetry(peerId: string): void {
    this.retryQueue.delete(peerId)
    const state = this.retries.get(peerId)
    if (!state) return
    this.clearRetryTimer(state)
    state.failures = 0
    state.stopped = false
  }

  /** 成功/停止/手动同步时清掉所有待触发的退避；不动失败计数。 */
  private clearRetryTriggers(): void {
    this.retryQueue.clear()
    for (const state of this.retries.values()) this.clearRetryTimer(state)
  }

  private armRetry(peerId: string, failures: number): void {
    const state = this.ensureRetry(peerId)
    this.clearRetryTimer(state)
    if (this.disposed) return
    const delay = backoffDelay(failures, () => this.clock.random())
    state.nextAt = this.clock.now() + delay
    state.timer = this.clock.setTimeout(() => {
      state.timer = null
      state.nextAt = undefined
      // 隐藏期间/全局自动同步关闭时不发起同步；到点的退避不丢，恢复事件会用持久化的失败状态立刻重试
      if (this.disposed || !this.foreground() || !this.deps.settings().autoSync) return
      this.retryQueue.add(peerId)
      void this.drainRetryQueue()
    }, delay)
  }

  /** 自动同步/定时 tick 是否应跳过这台设备（正在退避或已停止）。 */
  private autoRetryDeferred(peerId: string): boolean {
    const state = this.retries.get(peerId)
    if (!state) return false
    return state.stopped || state.timer !== null || this.retryQueue.has(peerId)
  }

  /** 手动同步优先：清掉该设备下一次定时，并解除不可恢复停止（失败计数不归零）。 */
  private beginManualSync(peerId: string): void {
    this.retryQueue.delete(peerId)
    const state = this.ensureRetry(peerId)
    this.clearRetryTimer(state)
    state.stopped = false
  }

  private updateRetryAfterSync(peerId: string, ok: boolean, manual: boolean, code: DiagnosisCode): void {
    if (ok) {
      this.resetRetry(peerId)
      this.deps.onStatus()
      return
    }
    const state = this.ensureRetry(peerId)
    if (manual) {
      if (isUnrecoverableCode(code)) {
        state.stopped = true
        this.clearRetryTimer(state)
        this.deps.onStatus()
        return
      }
      state.stopped = false
      // 手动失败不增加失败计数；仍排下一次自动重试（按已有档位，否则第一档）
      this.armRetry(peerId, Math.max(1, state.failures))
      this.deps.onStatus()
      return
    }
    state.failures = Math.min(state.failures + 1, 30)
    if (isUnrecoverableCode(code)) {
      state.stopped = true
      this.clearRetryTimer(state)
      this.deps.onStatus()
      return
    }
    this.armRetry(peerId, state.failures)
    this.deps.onStatus()
  }

  async drainRetryQueue(succeeded?: Set<string>): Promise<void> {
    const settings = this.deps.settings()
    if (!settings.autoSync) {
      this.clearRetryTriggers()
      return
    }
    if (this.drainingRetries || this.syncingAll || this.disposed) return
    if (!this.foreground()) return
    this.drainingRetries = true
    try {
      while (this.retryQueue.size > 0 && !this.disposed && this.foreground() && this.deps.settings().autoSync) {
        const next = this.retryQueue.values().next()
        if (next.done) break
        const peerId = next.value
        this.retryQueue.delete(peerId)
        const state = this.retries.get(peerId)
        if (state?.stopped) continue
        // 已有下一次定时（多为在飞期间被恢复事件重新入队）或在飞时，不得越过退避立即重复执行
        if (state && state.timer !== null) continue
        if (this.syncingPeers.has(peerId)) continue
        const peer = this.deps.settings().peers.find((item) => item.id === peerId)
        if (!peer || !peer.autoSync || !this.shouldInitiate(peer)) continue
        const report = await this.syncPeer(peerId, false)
        if (report.ok) succeeded?.add(peerId)
      }
    } finally {
      this.drainingRetries = false
      this.flushPendingForegroundSync(succeeded)
    }
  }

  /** visibilitychange 可见 / focus / online / 网卡变化后调用：立即重试此前失败的设备（跳过已停止/在飞的）。 */
  resumeRetries(): void {
    if (this.disposed || !this.foreground()) return
    const settings = this.deps.settings()
    if (!settings.autoSync) {
      this.pendingForegroundSync = false
      this.clearRetryTriggers()
      return
    }
    let queued = false
    for (const peer of settings.peers) {
      if (!peer.autoSync || !this.shouldInitiate(peer)) continue
      if (this.syncingPeers.has(peer.id)) continue
      const state = this.retries.get(peer.id)
      if (state?.stopped) continue
      const failed = (state?.failures ?? 0) > 0 || peerConnectionState(peer) === 'failed'
      if (!failed) continue
      if (state) this.clearRetryTimer(state)
      this.retryQueue.add(peer.id)
      queued = true
    }
    const succeeded = new Set<string>()
    if (queued) {
      void this.drainRetryQueue(succeeded).finally(() => this.flushPendingForegroundSync(succeeded))
    } else {
      this.flushPendingForegroundSync()
    }
  }

  /** 回前台补一次隐藏期间被吞掉的自动同步需求（健康 peer 也要同步；退避/停止/全局关闭仍受 S2 守卫）。 */
  private flushPendingForegroundSync(skipPeerIds?: ReadonlySet<string>): void {
    if (!this.pendingForegroundSync || this.disposed || !this.foreground()) return
    if (!this.deps.settings().autoSync) {
      this.pendingForegroundSync = false
      return
    }
    // 正在全量同步/重试队列时保留需求，由它们的收尾再补（防递归、防同一轮重复同步）
    if (this.syncingAll || this.drainingRetries) return
    this.pendingForegroundSync = false
    void this.syncAll(false, skipPeerIds)
  }

  /** 手动「测试连接」结果：不改失败计数；成功归零并解除停止，失败按分类决定是否停止。 */
  noteManualTest(peerId: string, result: { ok: boolean; code: string }): void {
    if (result.ok) {
      this.resetRetry(peerId)
      return
    }
    const state = this.ensureRetry(peerId)
    if (isUnrecoverableCode(result.code)) {
      state.stopped = true
      this.clearRetryTimer(state)
      return
    }
    state.stopped = false
    if (state.failures > 0 && state.timer === null && !this.retryQueue.has(peerId)) {
      this.armRetry(peerId, state.failures)
    }
  }

  /** 用户设置 / 配对变化：清掉计数、停止标记与定时，让自动同步重新评估。 */
  settingsChanged(): void {
    this.settingsEpoch += 1
    this.clearRetryTriggers()
    this.retries.clear()
  }

  // ───────────────────────────── 同步 ─────────────────────────────

  async syncAll(manual: boolean, skipPeerIds?: ReadonlySet<string>): Promise<SyncReport[]> {
    // 隐藏期间不发起自动同步（定时 tick、note 去抖、恢复事件都走这里或受前台守卫）；
    // 即使此刻已有 syncAll 在跑，也先记住被吞的需求，由收尾再补（健康 peer 也要同步）。
    if (!manual && !this.foreground()) {
      this.pendingForegroundSync = true
      return []
    }
    if (this.syncingAll) return []
    this.pendingForegroundSync = false
    this.syncingAll = true
    this.stopRequested = false
    this.stoppedRun = false
    this.lastStoppedProgress = null
    this.progressBegin()
    if (manual) this.clearRetryTriggers()
    this.deps.onStatus()
    const reports: SyncReport[] = []
    try {
      // 同步前钩子（高级版同步前自动备份）：失败只记日志，绝不阻断本轮同步
      if (this.deps.beforeSync) {
        try {
          await this.deps.beforeSync()
        } catch (error) {
          this.deps.log(`beforeSync hook failed: ${error instanceof Error ? error.name : 'unknown'}`)
        }
      }
      const settings = this.deps.settings()
      for (const peer of settings.peers) {
        if (this.stopRequested) {
          this.stoppedRun = true
          break
        }
        if (!peer.autoSync && !manual) continue
        if (!manual && skipPeerIds?.has(peer.id)) continue
        if (!this.shouldInitiate(peer)) continue
        if (!manual && this.autoRetryDeferred(peer.id)) continue
        reports.push(await this.syncPeer(peer.id, manual))
      }
      for (const storage of settings.storages ?? []) {
        if (this.stopRequested) {
          this.stoppedRun = true
          break
        }
        if (!storage.autoSync && !manual) continue
        // 尚未创建/加入空间（没有 spaceCode）的存储不算"已配置"：自动轮跳过，避免无意义的 space-not-configured 失败；
        // 手动同步仍会执行并给出明确提示（storage.err.space）。
        if (!manual && !storage.spaceCode) continue
        // 首次同步前未完成体积预检确认：自动轮不向该存储上传，等用户在预检弹窗里确认
        if (!manual && storage.spaceCode && storage.preflightAt === undefined) continue
        reports.push(await this.syncStorage(storage, manual))

      }
    } finally {
      this.syncingAll = false
      if (this.stopRequested || this.stoppedRun) {
        this.stoppedRun = true
        if (this.progressState) this.lastStoppedProgress = { ...this.progressState }
      }
      this.stopRequested = false
      this.progressState = null
      this.deps.onStatus()
      void this.drainRetryQueue()
      // R5：若在跑本轮期间又来了被吞的自动同步需求（pending 仍为 true），此时补一次；pending 已清则防递归
      this.flushPendingForegroundSync()
    }
    return reports
  }

  /**
   * 谁发起：客户端（配对时连出去的一方）总是它发起，服务端等它来；
   * 这样两台设备不会同时开工，也不依赖设备 id 的大小。
   */
  shouldInitiate(peer: PeerConfig): boolean {
    if (this.deps.shouldInitiate) return this.deps.shouldInitiate(peer)
    return peer.hasServer
  }

  async syncPeer(peerId: string, manual: boolean): Promise<SyncReport> {
    const settings = this.deps.settings()
    if (peerId.startsWith('st:')) {
      const parsed = this.parseStoragePeerId(peerId)
      const storage = parsed ? (settings.storages ?? []).find((item) => item.id === parsed.storageId) : undefined
      if (!storage) {
        return {
          peerId,
          ok: false,
          pulled: 0,
          pushed: 0,
          deletedLocal: 0,
          deletedRemote: 0,
          merged: 0,
          conflicts: 0,
          error: 'storage-missing',
          at: Date.now(),
        }
      }
      return this.syncStorage(storage, manual)
    }
    const peer = settings.peers.find((item) => item.id === peerId)
    const at = Date.now()
    const report: SyncReport = {
      peerId,
      ok: false,
      pulled: 0,
      pushed: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      merged: 0,
      conflicts: 0,
      at,
    }
    if (!peer) {
      report.error = 'peer-missing'
      return report
    }
    if (this.syncingPeers.has(peerId)) {
      report.error = 'busy'
      return report
    }
    if (manual) this.beginManualSync(peerId)
    const standalone = !this.syncingAll
    if (standalone) {
      this.stopRequested = false
      this.stoppedRun = false
      this.progressBegin()
    }
    const epoch = this.settingsEpoch
    this.syncingPeers.add(peerId)
    this.deps.onStatus()
    let holdingLocalWrite = false
    // N1/M2：重试更新用本轮真实失败类别（connection 才可能不可恢复停止；busy/data 文本只退避）
    let retryFailureCode: DiagnosisCode | undefined
    try {
      // 本机写互斥：与入站写请求、受保护 rescan、本地 UI 写串行；排队期间 dispose 则退出不开始同步
      const acquired = await this.localWrite.enterOutbound()
      if (!acquired || this.disposed) {
        report.error = 'disposed'
        return report
      }
      holdingLocalWrite = true
      await this.scanAll({ recover: true })
      // F3a：进入候选循环时快照加密开关并贯穿预检/同步/客户端工厂；在飞切换设置不能改变本轮传输安全口径
      const encryption = settings.encryption
      const allCandidates = peerAddressCandidates(peer)
      // 安全（S3 review R1）：明文模式（encryption=false）下 hello.deviceId 未鉴权，
      // 绝不能自动把明文 token 发往 lastGood/discovered 候补；只用用户配置的当前地址。
      const candidates = encryption
        ? allCandidates
        : allCandidates.filter((candidate) => candidate.source === 'current')
      if (!peer.token || candidates.length === 0) throw new Error('peer-not-paired')
      let finalError: Error | null = null
      let finished = false
      for (const candidate of candidates) {
        // F3a：在飞期间设置/地址/加密开关变了（epoch 变）→ 立即停止遍历候补，不再探测或写地址
        if (this.settingsEpoch !== epoch) {
          finalError = finalError ?? new Error('settings-changed')
          break
        }
        // 当前 address 是用户/配对写入的可信地址；上次可用/发现候补必须先短超时预检
        // （hello.deviceId 必须等于 peer.id，且带令牌 ping 成功）才允许参与完整同步。
        if (candidate.source !== 'current') {
          const probe = await testPeerConnection({
            address: candidate.address,
            http: this.deps.http,
            token: peer.token,
            deviceId: this.deps.state.deviceId,
            deviceName: this.deps.deviceName(),
            platform: this.deps.platform,
            encryption,
            expectedDeviceId: peer.id,
            timeoutMs: CANDIDATE_PROBE_TIMEOUT_MS,
          })
          if (!probe.ok) {
            finalError = new SyncHttpError(
              probe.code,
              probe.code.startsWith('http-') ? Number(probe.code.slice(5)) : 0,
            )
            // 候补回退只在连接/认证类失败时继续；busy/数据面错误立即停，不再试后续候补
            if (failureKindOfCode(probe.code) !== 'connection' || isUnrecoverableCode(probe.code)) break
            continue
          }
        }
        // 预检是异步的：期间设置/地址/加密开关变了也不再进入这一旧候选的完整同步
        if (this.settingsEpoch !== epoch) {
          finalError = finalError ?? new Error('settings-changed')
          break
        }
        this.resetReport(report)
        try {
          await this.attemptPeerSync(peer, candidate.address, report, settings, encryption, at, manual)
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error))
          finalError = failure
          this.resetReport(report)
          // S5/N1：锁忙与数据面错误不触发换地址/试下一候选
          if (syncFailureKind(failure) !== 'connection' || isUnrecoverableCode(classifyFailure(failure))) break
          continue
        }
        if (report.ok) {
          // 整体同步成功才切换地址并记住上次可用；候补此前已通过身份 + 鉴权预检。
          // R2：在飞期间用户改了设置/地址（epoch 变）时只保留 S1 诊断/台账，不覆盖用户的新地址/lastGood。
          if (this.settingsEpoch === epoch) {
            markPeerAddressGood(peer, candidate.address)
            await this.deps.saveSettings()
          }
          finalError = null
          finished = true
          break
        }
        if (report.error === 'delete-guard') {
          // 连接/鉴权正常但被本机删除保护拦下：不算成功同步，不刷地址，也不再换候选
          finalError = null
          finished = true
          break
        }
        finalError = new Error(report.error ?? 'unknown')
      }
      if (!finished) throw finalError ?? new Error('peer-not-paired')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      report.error = message
      if (message === 'stopped') {
        // 用户主动停止：不算失败，不写设备诊断、不记失败台账、不清退避
        this.stoppedRun = true
      } else {
        this.lastError = message
        const failureKind = syncFailureKind(error)
        // 重试档位只把真实连接/认证类失败按诊断码判断不可恢复；busy/data（含 5xx 数据面文本）一律不 stopped
        retryFailureCode = failureKind === 'connection' ? classifyFailure(error) : 'unknown'
        // N1：只有连接/认证类失败写设备 lastFailure；busy/数据面/写盘错误只留 report/台账/摘要
        if (failureKind === 'connection') {
          recordPeerDiagnosis(peer, { ok: false, code: classifyFailure(error), at: Date.now() })
          await this.deps.saveSettings()
        }
        await this.ledger.append({
          at,
          peerId,
          peerName: peer.name,
          action: 'error',
          result: 'fail',
          detail: message,
        })
      }
    } finally {
      if (holdingLocalWrite) this.localWrite.leave('outbound')
      this.syncingPeers.delete(peerId)
      if (standalone) {
        if (this.stopRequested) this.stoppedRun = true
        this.stopRequested = false
        this.progressState = null
      }
      this.deps.onStatus()
    }
    // dispose 时排队者被唤醒退出：不再调度重试/写回旧结果
    if (this.disposed) return report
    if (report.error === 'stopped') return report
    // 在飞期间用户改了设置/重新配对：旧结果仍写 S1 诊断，但不得用旧 epoch 的失败/成功去重建或停止新的重试状态
    if (this.settingsEpoch === epoch) {
      if (report.ok || report.error === 'delete-guard') {
        // 到达对端后仅被本机删除保护拦下，连接本身是通的
        this.updateRetryAfterSync(peerId, true, manual, 'ok')
      } else if (report.error) {
        this.updateRetryAfterSync(peerId, false, manual, retryFailureCode ?? classifyFailure(report.error))
      }
    }
    return report
  }

  /**
   * H3 接缝：用调用方提供的 PeerTransport（如设备端 hub transport）跑一轮与 LAN peer 完全相同的
   * runPeerSync（规划/合并/冲突/删除保护/基线更新语义都不变）。
   * - hub peer 不写入 settings.peers；基线仍存 state.peers[peer.id]（与 LAN 相同，靠 setPeerBase）。
   * - 成功才由 runPeerSync 更新基线；stale/401/网络错误在 commit/同步抛错时本轮不更新基线。
   * - peer 配置由 H6 调用方构造（id 必须等于 transport.state() 的 deviceId；建议 hubPeerId(vaultId)）。
   * - 不接入 syncAll/自动重试队列（H6 再驱）；LAN 的 syncPeer/attemptPeerSync/runPeerSync 未改动。
   */
  async syncHubPeer(
    peer: PeerConfig,
    transport: PeerTransport,
    manual = false,
  ): Promise<SyncReport> {
    const settings = this.deps.settings()
    const at = Date.now()
    const report: SyncReport = {
      peerId: peer.id,
      ok: false,
      pulled: 0,
      pushed: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      merged: 0,
      conflicts: 0,
      at,
    }
    if (this.syncingPeers.has(peer.id)) {
      report.error = 'busy'
      return report
    }
    if (manual) this.beginManualSync(peer.id)
    const standalone = !this.syncingAll
    if (standalone) {
      this.stopRequested = false
      this.stoppedRun = false
      this.progressBegin()
    }
    this.syncingPeers.add(peer.id)
    this.deps.onStatus()
    let holdingLocalWrite = false
    try {
      const acquired = await this.localWrite.enterOutbound()
      if (!acquired || this.disposed) {
        report.error = 'disposed'
        return report
      }
      holdingLocalWrite = true
      await this.scanAll({ recover: true })
      // Hub 通道使用独立的单文件上限（默认 64 MB，硬顶同平台 64 MiB）
      const hubLimitMB = Math.min(MAX_FILE_LIMIT_MB, Math.max(1, Math.floor(settings.hubMaxFileMB ?? DEFAULT_MAX_FILE_MB)))
      await this.runPeerSync(
        peer,
        transport,
        report,
        settings,
        at,
        manual,
        peer.id,
        hubLimitMB * 1024 * 1024,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      report.error = message
      if (message === 'stopped') {
        this.stoppedRun = true
      } else {
        this.lastError = message
        await this.ledger.append({
          at,
          peerId: peer.id,
          peerName: peer.name,
          action: 'error',
          result: 'fail',
          detail: message,
        })
      }
    } finally {
      if (holdingLocalWrite) this.localWrite.leave('outbound')
      this.syncingPeers.delete(peer.id)
      if (standalone) {
        if (this.stopRequested) this.stoppedRun = true
        this.stopRequested = false
        this.progressState = null
      }
      this.deps.onStatus()
    }
    return report
  }

  /** 在一个地址上完成一轮同步：WS 优先，传输失败只对当轮回退 HTTP（不写回 transport）。 */
  private async attemptPeerSync(
    peer: PeerConfig,
    address: string,
    report: SyncReport,
    settings: Settings,
    encryption: boolean,
    at: number,
    manual: boolean,
  ): Promise<void> {
    const primary: TransportKind = peer.transport === 'ws' ? 'ws' : peer.transport === 'p2p' ? 'p2p' : 'http'

    let client: PeerTransport | null = null
    try {
      client = this.makePeerClient(peer, encryption, primary, address)
      await this.runPeerSync(peer, client, report, settings, at, manual)
    } catch (error) {
      if (primary !== 'ws' || !this.isTransportFailure(error)) throw error
      client?.close?.()
      client = this.makePeerClient(peer, encryption, 'http', address)
      this.resetReport(report)
      await this.runPeerSync(peer, client, report, settings, at, manual)
    } finally {
      client?.close?.()
    }
  }

  // ───────────────────────────── 直连存储（WebDAV） ─────────────────────────────

  private parseStoragePeerId(peerId: string): { storageId: string; deviceId: string } | null {
    const match = /^st:(.+):([0-9a-f]{16})$/.exec(peerId)
    return match ? { storageId: match[1]!, deviceId: match[2]! } : null
  }

  private storagePeerId(storageId: string, deviceId: string): string {
    return `st:${storageId}:${deviceId}`
  }

  private async loadStorageState(): Promise<StoragesLocalFile> {
    if (!this.storageStateCache) {
      this.storageStateStore = this.storageStateStore ?? new StorageStateStore(this.deps.store)
      this.storageStateCache = await this.storageStateStore.load()
    }
    return this.storageStateCache
  }

  private async saveStorageState(): Promise<void> {
    if (!this.storageStateCache) return
    this.storageStateStore = this.storageStateStore ?? new StorageStateStore(this.deps.store)
    await this.storageStateStore.save(this.storageStateCache)
  }

  private async openStorageSpace(cfg: StorageConfig): Promise<StorageSpace> {
    // 保留键（__proto__/constructor/…）或非法 id 的配置直接安全拒绝：绝不把状态写到原型上
    if (!isValidStorageConfigId(cfg.id)) throw new StorageSpaceError('bad-config', 'storage id is invalid or reserved')
    if (!cfg.spaceCode) throw new StorageSpaceError('space-not-configured')
    if (!this.deps.rawHttp) throw new StorageSpaceError('raw-http-unavailable')
    const store = createRemoteStore(cfg, this.deps.rawHttp)
    const file = await this.loadStorageState()
    const spaceId = parseSpaceCode(cfg.spaceCode).spaceId
    let local = Object.hasOwn(file.remotes, cfg.id) ? file.remotes[cfg.id] : undefined
    if (!local || local.spaceId !== spaceId) {
      local = newStorageDeviceState(spaceId)
      Object.defineProperty(file.remotes, cfg.id, { value: local, enumerable: true, writable: true, configurable: true })
    }
    return new StorageSpace({
      store,
      configId: cfg.id,
      spaceCode: cfg.spaceCode,
      prefix: cfg.prefix,
      local,
      saveLocal: () => this.saveStorageState(),
      now: () => this.clock.now(),
    })
  }

  private localBlobIndexFor(): Map<string, string> {
    if (!this.localBlobIndex) {
      this.localBlobIndex = new Map()
      for (const [path, meta] of Object.entries(this.deps.state.files)) {
        if (!meta.deleted && meta.hash) this.localBlobIndex.set(meta.hash, path)
      }
    }
    return this.localBlobIndex
  }

  /**
   * 发布前按明文 SHA-256 取本地字节：先按 state.files 索引读 port 并校验；再查本地 blobs（拉取/合并/快照留的）；
   * 最后从 dataSets 的记录用 canonical/hashRecord 重建。找不到 → null（publishOwn 拒绝发布，不写脏清单）。
   */
  private async readLocalBlob(hash: string): Promise<Uint8Array | null> {
    const path = this.localBlobIndexFor().get(hash)
    if (path) {
      try {
        const bytes = await this.deps.port.read(path)
        if (sha256(bytes) === hash) return bytes
      } catch {
        /* 文件可能刚被删/改；继续试 blobs 里的快照 */
      }
    }
    const blob = await this.blobs.get(hash)
    if (blob && sha256(blob) === hash) return blob
    for (const set of this.dataSets.values()) {
      for (const record of set.records.values()) {
        if (hashRecord(record) !== hash) continue
        const bytes = utf8Encode(canonical(record))
        if (sha256(bytes) !== hash) continue
        try {
          await this.blobs.put(hash, bytes)
        } catch {
          /* 缓存失败不影响本次发布返回字节 */
        }
        return bytes
      }
    }
    return null
  }

  private async fetchStorageRemoteState(deviceId: string, cfg: StorageConfig): Promise<Manifest> {
    const space = await this.openStorageSpace(cfg)
    const listing = await space.listDeviceManifests()
    const head = listing.devices.find((device) => device.deviceId === deviceId)
    if (!head) throw new Error('device-missing')
    return head.manifest
  }

  /**
   * 直连存储同步：对每个远端设备合成 peer `st:<cfg.id>:<storageDeviceId>` 复用 runPeerSync（base 存在 state.peers），
   * 全部跑完后发布自己的新 manifest（先 blob 后 manifest）。绝不给 settings.peers 写入合成 peer；
   * 一台设备失败不阻塞其它设备；本轮失败/成功写 cfg.lastError/lastSyncAt 与台账（只写安全短码）。
   */
  async syncStorage(cfg: StorageConfig, manual: boolean): Promise<SyncReport> {
    const at = this.clock.now()
    const report: SyncReport = {
      peerId: `st:${cfg.id}`,
      ok: false,
      pulled: 0,
      pushed: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      merged: 0,
      conflicts: 0,
      at,
    }
    if (this.syncingStorages.has(cfg.id)) {
      report.error = 'busy'
      return report
    }
    // 自动同步轮：尚未完成首次体积预检确认（未加入空间也算未就绪）的存储不上传，避免一口气把配额吃满
    if (!manual && cfg.spaceCode && cfg.preflightAt === undefined) {
      report.error = 'preflight-required'
      return report
    }
    const standalone = !this.syncingAll
    if (standalone) {
      this.stopRequested = false
      this.stoppedRun = false
      this.progressBegin()
    }
    this.syncingStorages.add(cfg.id)
    this.deps.onStatus()
    let holdingLocalWrite = false
    let firstError: string | undefined
    let published: PublishResult | null = null
    try {
      const acquired = await this.localWrite.enterOutbound()
      if (!acquired || this.disposed) {
        report.error = 'disposed'
        return report
      }
      holdingLocalWrite = true
      await this.scanAll({ recover: true })
      this.localBlobIndex = null
      const space = await this.openStorageSpace(cfg)
      await space.ensureDirs()
      const listing = await space.listDeviceManifests()
      this.storageDevices.set(
        cfg.id,
        listing.devices.map((device) => ({
          deviceId: device.deviceId,
          deviceName: device.deviceName,
          platform: device.platform,
          rev: device.rev,
          isSelf: device.deviceId === space.selfDeviceId,
        })),
      )
      this.storageBlocked.set(cfg.id, listing.blocked)
      const settings = this.deps.settings()
      // 该存储独立的单文件上限（默认 64 MB，硬顶 64 MiB；只约束推送到这个存储的文件）
      const maxFileBytes =
        Math.min(MAX_FILE_LIMIT_MB, Math.max(1, Math.floor(cfg.maxFileMB ?? DEFAULT_MAX_FILE_MB))) * 1024 * 1024

      // 云端占用：按全网 manifest 汇总 sizes（条目 9），不逐个 HEAD blob；汇总不可靠时置 undefined，配额闸 fail-closed
      let usedBytes: number | undefined
      try {
        usedBytes = space.usageFromDevices(listing.devices).plaintextBytes
        this.storageUsageBytes.set(cfg.id, usedBytes)
      } catch {
        usedBytes = undefined
        this.storageUsageBytes.delete(cfg.id)
      }
      // 容量预算闸：已用 + 本轮待上传 > 配额（90% 保护线）→ 到线停住；汇总不可靠也 fail-closed 停住
      const quotaBlocked = this.evaluateStorageQuota(cfg, space, listing, maxFileBytes, usedBytes)
      if (quotaBlocked) {
        report.error = 'quota-guard'
        cfg.lastError = 'quota-guard'
        this.lastError = 'quota-guard'
        await this.deps.saveSettings()
        await this.ledger.append({
          at,
          peerId: report.peerId,
          peerName: cfg.name,
          action: 'error',
          result: 'fail',
          detail: 'quota-guard',
        })
        return report
      }

      const targets = listing.devices.filter((device) => device.deviceId !== space.selfDeviceId)
      for (const target of targets) {
        this.throwIfStopped()
        const peer: PeerConfig = {
          id: this.storagePeerId(cfg.id, target.deviceId),
          name: target.deviceName || target.deviceId.slice(0, 8),
          address: '',
          token: '',
          platform: target.platform,
          hasServer: false,
          autoSync: true,
        }
        const deviceReport: SyncReport = {
          peerId: peer.id,
          ok: false,
          pulled: 0,
          pushed: 0,
          deletedLocal: 0,
          deletedRemote: 0,
          merged: 0,
          conflicts: 0,
          at,
        }
        try {
          await this.runPeerSync(
            peer,
            new StorageDeviceTransport(space, target),
            deviceReport,
            settings,
            at,
            manual,
            target.deviceId,
            maxFileBytes,
          )
          report.pulled += deviceReport.pulled
          report.pushed += deviceReport.pushed
          report.deletedLocal += deviceReport.deletedLocal
          report.deletedRemote += deviceReport.deletedRemote
          report.merged += deviceReport.merged
          report.conflicts += deviceReport.conflicts
          if (deviceReport.error && !firstError) firstError = deviceReport.error
        } catch (error) {
          if (error instanceof Error && error.message === 'stopped') throw error
          const code = storageErrorCode(error)
          if (!firstError) firstError = code
          await this.ledger.append({
            at,
            peerId: report.peerId,
            peerName: cfg.name,
            action: 'error',
            result: 'fail',
            detail: `${code} (${target.deviceName || target.deviceId.slice(0, 8)})`,
          })
        }
      }
      this.throwIfStopped()
      if (listing.blocked.length > 0 && !firstError) firstError = 'remote-rollback'
      if (listing.warnings.length > 0) {
        const codes = [...new Set(listing.warnings.map((warning) => warning.code))].sort()
        await this.ledger.append({
          at,
          peerId: report.peerId,
          peerName: cfg.name,
          action: 'error',
          result: 'info',
          detail: `warnings: ${codes.join(',')}`,
        })
      }
      try {
        // 推给该存储的清单也要摘掉超过本存储单文件上限的文件：否则对端会按清单来拉、blob 也会被上传
        let ownManifest = this.manifest()
        if (Number.isFinite(maxFileBytes)) {
          const files: typeof ownManifest.files = {}
          for (const [path, meta] of Object.entries(ownManifest.files)) {
            if (meta && !meta.deleted && meta.size > maxFileBytes) continue
            files[path] = meta
          }
          ownManifest = { ...ownManifest, files }
        }
        let uploadedBytes = 0
        published = await space.publishOwn(ownManifest, (hash) => this.readLocalBlob(hash), {
          shouldStop: () => this.stopRequested,
          onUpload: (bytes) => {
            uploadedBytes += bytes
            this.progressUpload(bytes)
          },
        })
        if (uploadedBytes > 0) {
          this.storageUsageBytes.set(cfg.id, (this.storageUsageBytes.get(cfg.id) ?? 0) + uploadedBytes)
        }
        if (published.published) {
          // 本轮开头列出的设备不含刚发布的自己（首次同步/换身份后）：把 self 补进状态，供 UI 显示设备数/rev
          const manifest = this.manifest()
          const selfId = space.selfDeviceId
          const devices = (this.storageDevices.get(cfg.id) ?? []).map((item) => ({
            ...item,
            isSelf: item.deviceId === selfId,
          }))
          const existing = devices.find((item) => item.deviceId === selfId)
          if (existing) {
            existing.rev = published.rev
            existing.deviceName = manifest.deviceName
            existing.platform = manifest.platform
          } else {
            devices.push({
              deviceId: selfId,
              deviceName: manifest.deviceName,
              platform: manifest.platform,
              rev: published.rev,
              isSelf: true,
            })
          }
          this.storageDevices.set(cfg.id, devices)
          // 条目 13：self 游标（lastRev/lastHead/lastContentHash）由 StorageSpace.publishOwn
          // 在远端 manifest 确认写入成功后才推进；失败抛错时不改游标，重启后按旧游标幂等重传，
          // 不重复推进、不漏传。引擎侧不再往 state.peers 写合成 self peer（那是三方合并用的对端基线）。
          await this.ledger.append({
            at,
            peerId: report.peerId,
            peerName: cfg.name,
            action: 'push',
            result: 'ok',
            detail: `manifest rev ${published.rev} (${published.uploaded} blobs)`,
          })
        }
      } catch (error) {
        const code = storageErrorCode(error)
        if (!firstError) firstError = code
      }
      report.ok = firstError === undefined
      if (firstError) report.error = firstError
      if (report.ok) {
        cfg.lastSyncAt = this.clock.now()
        delete cfg.lastError
        this.lastSyncAt = cfg.lastSyncAt
        this.lastError = undefined
      } else {
        cfg.lastError = firstError
        this.lastError = firstError
      }
      await this.deps.saveSettings()
      // 条目 8：同步成功后节流触发一次远端孤儿 blob GC，best-effort，失败不影响本轮结果
      if (report.ok) await this.maybeGcStorageBlobs(cfg, space)
      await this.ledger.append({
        at,
        peerId: report.peerId,
        peerName: cfg.name,
        action: 'sync-end',
        result: report.conflicts > 0 ? 'conflict' : report.ok ? 'ok' : 'fail',
        detail: `pull ${report.pulled} / push ${report.pushed} / merge ${report.merged} / conflict ${report.conflicts} / devices ${targets.length}${published?.published ? ` / manifest rev ${published.rev}` : ''}${firstError ? ` / ${firstError}` : ''}`,
      })
      if (report.conflicts > 0 && settings.notifyOnConflict) this.deps.notifyConflicts?.(report.conflicts)
    } catch (error) {
      const code = storageErrorCode(error)
      report.ok = false
      report.error = code
      if (code === 'stopped') {
        // 用户主动停止：不算失败，不写 lastError、不记失败台账、不动基线（下轮幂等续上）
        this.stoppedRun = true
      } else {
        cfg.lastError = code
        this.lastError = code
        try {
          await this.deps.saveSettings()
        } catch {
          /* 保存设置失败不影响返回分类码 */
        }
        await this.ledger.append({
          at,
          peerId: report.peerId,
          peerName: cfg.name,
          action: 'error',
          result: 'fail',
          detail: code,
        })
      }
    } finally {
      if (holdingLocalWrite) this.localWrite.leave('outbound')
      this.syncingStorages.delete(cfg.id)
      if (standalone) {
        if (this.stopRequested) this.stoppedRun = true
        this.stopRequested = false
        this.progressState = null
      }
      this.deps.onStatus()
    }
    return report
  }

  /** 发布/上传阶段的字节进度（blob 粒度）：已传一个对象后 total/done 各 +1、字节按密文长度累加 */
  private progressUpload(bytes: number): void {
    if (!this.progressState) this.progressState = { done: 0, total: 0, bytesDone: 0, bytesTotal: 0 }
    this.progressState.total += 1
    this.progressState.done += 1
    this.progressState.bytesTotal += Math.max(0, bytes)
    this.progressState.bytesDone += Math.max(0, bytes)
    this.deps.onStatus()
  }

  /**
   * 直连存储容量预算闸（条目 9，fail-closed）：
   * - 达到「配额 × 保护线」拦下本轮；
   * - 配置了配额但 manifest 汇总不可靠（usedBytes=undefined）也拦下，不放行超额写入。
   * 返回非空表示被拦下；未配置配额或未到线时返回 null 并清掉旧的拦截记录。
   */
  private evaluateStorageQuota(
    cfg: StorageConfig,
    space: StorageSpace,
    listing: StorageDeviceListing,
    maxFileBytes: number = Number.POSITIVE_INFINITY,
    usedBytes?: number,
  ): { usedBytes: number; limitBytes: number; pendingBytes: number; pendingFiles: number } | null {
    const quotaMB = cfg.quotaMB
    if (typeof quotaMB !== 'number' || !Number.isFinite(quotaMB) || quotaMB <= 0) {
      this.storageQuotaBlocked.delete(cfg.id)
      return null
    }
    const limitBytes = Math.floor(quotaMB * 1024 * 1024)
    const pending = this.estimatePendingUploadBytes(space, listing, maxFileBytes)
    const decision = checkQuotaFailClosed({
      usedBytes,
      pendingBytes: pending.bytes,
      quotaBytes: limitBytes,
      guardRatio: STORAGE_QUOTA_GUARD_RATIO,
    })
    if (decision.ok) {
      this.storageQuotaBlocked.delete(cfg.id)
      return null
    }
    const info = {
      usedBytes: decision.usedBytes ?? 0,
      limitBytes,
      pendingBytes: pending.bytes,
      pendingFiles: pending.files,
    }
    this.storageQuotaBlocked.set(cfg.id, info)
    return info
  }

  /** 估算本轮还要新上传多少字节：本地存在、但云端所有设备清单里都没有同 hash 文件（且本地也没传过）的部分 */
  private estimatePendingUploadBytes(
    space: StorageSpace,
    listing: StorageDeviceListing,
    maxFileBytes: number = Number.POSITIVE_INFINITY,
  ): { files: number; bytes: number } {
    const present = new Set<string>()
    for (const device of listing.devices) {
      for (const meta of Object.values(device.manifest.files)) {
        if (meta && !meta.deleted && meta.hash) present.add(meta.hash)
      }
      for (const bucket of Object.values(device.manifest.data ?? {})) {
        for (const hash of Object.values(bucket)) if (hash) present.add(hash)
      }
    }
    let files = 0
    let bytes = 0
    for (const meta of Object.values(this.deps.state.files)) {
      if (meta.deleted || !meta.hash) continue
      // 超过本存储单文件上限的文件本来就不推，不计入待上传预算
      if (typeof meta.size === 'number' && meta.size > maxFileBytes) continue
      if (present.has(meta.hash)) continue
      const blobId = space.local.blobIds[meta.hash]
      if (blobId && space.local.blobsSeen.includes(blobId)) continue
      files += 1
      bytes += typeof meta.size === 'number' && meta.size > 0 ? meta.size : 0
    }
    return { files, bytes }
  }

  /** 删除某个直连存储配置时清理本机同步状态（state.peers 的 st: 基线、pendingPush、远端删除批次、storages.json 条目）；不动本地文件与远端对象 */
  async forgetStorage(storageId: string): Promise<void> {
    const prefix = `st:${storageId}:`
    for (const key of Object.keys(this.deps.state.peers)) {
      if (key.startsWith(prefix)) delete this.deps.state.peers[key]
    }
    this.deps.state.pendingPush = this.deps.state.pendingPush.filter((entry) => !entry.peerId.startsWith(prefix))
    await this.deletionBatches.load()
    for (const batch of this.deletionBatches.list()) {
      if (batch.direction === 'remote' && batch.peerId.startsWith(prefix)) await this.deletionBatches.remove(batch.id)
    }
    const file = await this.loadStorageState()
    if (Object.hasOwn(file.remotes, storageId)) {
      delete file.remotes[storageId]
      await this.saveStorageState()
    }
    this.storageDevices.delete(storageId)
    this.storageBlocked.delete(storageId)
    this.storageUsageBytes.delete(storageId)
    this.storageQuotaBlocked.delete(storageId)
    await this.deps.saveState()
    this.deps.onStatus()
  }

  /**
   * 接受某台远端存储设备的回退：清除回滚检测的 observed 记录，并重置该设备的本地基线（state.peers[st:…]）。
   * 重置基线后旧代不会被误当成"对端删除"：本地较新的文件保留/作为 add-add 冲突呈现，由用户决定。
   */
  async acceptStorageRollback(storageId: string, deviceId: string): Promise<boolean> {
    const cfg = (this.deps.settings().storages ?? []).find((item) => item.id === storageId)
    if (!cfg) return false
    const space = await this.openStorageSpace(cfg)
    await space.acceptRollback(deviceId)
    const peerId = this.storagePeerId(storageId, deviceId)
    if (peerId in this.deps.state.peers) {
      delete this.deps.state.peers[peerId]
      await this.deps.saveState()
    }
    const blocked = this.storageBlocked.get(storageId)
    if (blocked) this.storageBlocked.set(storageId, blocked.filter((item) => item.deviceId !== deviceId))
    return true
  }


  private resetReport(report: SyncReport): void {
    report.ok = false
    report.pulled = 0
    report.pushed = 0
    report.deletedLocal = 0
    report.deletedRemote = 0
    report.merged = 0
    report.conflicts = 0
    report.error = undefined
  }

  private async runPeerSync(
    peer: PeerConfig,
    client: PeerTransport,
    report: SyncReport,
    settings: Settings,
    at: number,
    manual: boolean,
    /** 远端 manifest.deviceId 的期望值；LAN peer 缺省 = peer.id，直连存储传 storageDeviceId */
    expectedRemoteDeviceId: string = peer.id,
    /** 该通道的单文件上限（字节）；超过上限的本地文件不向这个通道推送；Infinity = 不限制（局域网） */
    maxFileBytes: number = Number.POSITIVE_INFINITY,
  ): Promise<void> {
    const locked = await client.lock()
    if (!locked) throw new Error('peer-busy')
    try {
      const verifyRemote = (remote: Manifest): void => {
        if (remote.protocol !== 1) throw new Error('protocol-mismatch')
        // 纵深防御（S3 review R3/F2）：任何远端写（含 flushPending）之前先核对设备身份
        if (remote.deviceId !== expectedRemoteDeviceId) throw new Error('device-mismatch')

      }
      const initialRemote = await client.state()
      verifyRemote(initialRemote)
      let remote = initialRemote
      const pendingBefore = this.deps.state.pendingPush.filter((entry) => entry.peerId === peer.id)
      const hadPending = pendingBefore.length > 0
      // 仅当该 peer 的 pending 全部来自显式冲突解决（resolved 标记）时，才让 Hub commitPending 先提交；
      // 未标记/旧/混合/未解决的 pending 仍走原 payload 权威规划，绝不被 flushPending 的 staged 强推覆盖远端。
      const pendingAllResolved = hadPending && pendingBefore.every((entry) => entry.resolved === true)
      const isStoragePeer = expectedRemoteDeviceId !== peer.id

      if (hadPending) {

        await this.flushPending(client, peer)
        // H3 复核修复：Hub 的 putFile/deleteFile/putData 只 stage，不立即写远端；冲突解决写回的 pendingPush
        // 若只等普通 commit（payload 仅 agreed）会在重新规划时再次被判冲突，pending 永远不提交。
        // 可选接缝：只有实现 commitPending 的 transport（Hub）才在 flushPending 后先提交这些 pending 变更；
        // LAN/Ws 不实现 → 完全零行为变化。失败时抛错，本轮不更新基线，下一轮重新 state/规划（本地内容保留）。
        if (pendingAllResolved && client.commitPending) await client.commitPending()
        // pending 推送可能改变对端清单：写入后重新取 state 并再次核对身份
        remote = await client.state()
        verifyRemote(remote)
        if (isStoragePeer) {
          // dumb storage：flushPending 只上传 blob，对端 manifest 不会立刻变。resolve/keep 的含义是"本地强制覆盖"，
          // 所以把已成功 flush 的路径基线重置为"当前远端值"——下一轮计划会判成本地已改→push（而不是再次冲突或拉回旧值），
          // 直到对端同步并发布包含我们内容的新 manifest。
          const peerBase =
            this.deps.state.peers[peer.id] ??
            (this.deps.state.peers[peer.id] = { name: peer.name, files: {}, data: {}, dataDeleted: {} })
          let touched = false
          for (const entry of pendingBefore) {
            const still = this.deps.state.pendingPush.some(
              (item) =>
                item.peerId === peer.id &&
                item.kind === entry.kind &&
                item.path === entry.path &&
                item.collection === entry.collection &&
                item.id === entry.id,
            )
            if (still) continue
            if (entry.kind === 'file') {
              const meta = remote.files[entry.path]
              peerBase.files[entry.path] = meta && !meta.deleted ? meta.hash : ''
              touched = true
            } else if (entry.collection && entry.id) {
              const bucket = (peerBase.data[entry.collection] ??= {})
              const hash = remote.data[entry.collection]?.[entry.id]
              if (hash !== undefined) bucket[entry.id] = hash
              else delete bucket[entry.id]
              touched = true
            }
          }
          if (touched) await this.deps.saveState()
        }

      }

      const base = this.deps.state.peers[peer.id]?.files ?? {}
      const plans = planFiles(this.deps.state.files, remote.files, base)
      // 通道单文件上限：超限的本地文件不参与本通道的出站（局域网传 Infinity，不过滤）
      const sendable = this.filterPlansByLimit(plans, maxFileBytes)
      this.progressAdd(
        sendable.length,
        sendable.reduce((sum, item) => sum + (this.deps.state.files[item.path]?.size ?? remote.files[item.path]?.size ?? 0), 0),
      )
      await this.deletionBatches.load()
      const deletePlans = plans.filter((item) => item.action === 'delete-local')
      // 改名（同轮旧路径删除 + 新路径同 hash 的远端新增）不计入删除阈值；旧路径仍按普通计划删除
      // 新路径从 remote.files 中 base 没有的项构造（包含本地已有同 hash 新副本、规划器不出 pull 的情况）
      const addedRemote: PathHash[] = this.remoteAddedPaths(remote, base)
      const paired = pairMovedPaths(
        deletePlans.map((item) => ({ path: item.path, hash: item.localHash })),
        addedRemote,
      )
      const countedPaths = new Set(paired.remainingDeletes.map((item) => item.path))
      const countedDeletePlans = deletePlans.filter((item) => countedPaths.has(item.path))
      if (settings.deleteGuardPercent > 0) {
        let blocked = false
        const existingBatches = this.deletionBatches
          .list()
          .filter((batch) => batch.direction === 'remote' && batch.peerId === peer.id)
        if (existingBatches.length > 0) {
          const batch = existingBatches[0]!
          const overlap = batch.files.some((item) => countedPaths.has(item.path))
          if (!overlap) {
            // 对端清单已不再要求这批删除：自动关闭，不自动执行
            for (const item of existingBatches) await this.deletionBatches.remove(item.id)
          } else {
            const old = new Map(batch.files.map((item) => [item.path, item] as const))
            const files = countedDeletePlans.map(
              (plan) =>
                old.get(plan.path) ?? {
                  path: plan.path,
                  hash: this.deps.state.files[plan.path]?.hash ?? plan.localHash ?? '',
                },
            )
            const total = countUndeletedFiles(this.deps.state.files)
            await this.deletionBatches.update({
              ...batch,
              files,
              count: files.length,
              total,
              percent: total > 0 ? Math.round((files.length / total) * 100) : 0,
            })
            for (const extra of existingBatches.slice(1)) await this.deletionBatches.remove(extra.id)
            blocked = true
          }
        }
        if (!blocked && countedDeletePlans.length > 0) {
          const total = countUndeletedFiles(this.deps.state.files)
          const deleteGuard = checkDeleteGuard({
            deletes: countedDeletePlans.length,
            localFiles: total,
            percent: settings.deleteGuardPercent,
            min: settings.deleteGuardMin,
          })
          if (deleteGuard.blocked) {
            const files = countedDeletePlans.map((plan) => ({
              path: plan.path,
              hash: this.deps.state.files[plan.path]?.hash ?? plan.localHash ?? '',
            }))
            const batch: DeletionBatch = {
              id: `del-${Date.now().toString(36)}-${randomHex(4)}`,
              direction: 'remote',
              peerId: peer.id,
              peerName: peer.name,
              createdAt: Date.now(),
              files,
              count: files.length,
              total,
              percent: Math.round(deleteGuard.ratio),
            }
            await this.deletionBatches.add(batch)
            this.deps.notify(
              this.deps.translate?.('center.deleteBatch.remote', {
                name: peer.name,
                n: batch.count,
                p: batch.percent,
              }) ?? `来自 ${peer.name} 的 ${batch.count} 个删除（占库 ${batch.percent}%）`,
              8000,
            )
            blocked = true
          }
        }
        if (blocked) {
          report.error = 'delete-guard'
          this.deps.onStatus()
          return
        }
      } else {
        // 0=关闭删除保护：清理该 peer 残留的待确认远端批次，按旧语义放行
        for (const batch of this.deletionBatches
          .list()
          .filter((item) => item.direction === 'remote' && item.peerId === peer.id)) {
          await this.deletionBatches.remove(batch.id)
        }
      }
      const agreed: Record<string, string> = {}
      let newConflicts = 0
      // 同一轮同步（含多文件 pull/merge/delete）共享 batchId，便于恢复中心按批全部恢复
      const syncBatchId = this.newVersionBatch('sync')

      for (const item of sendable) {
        this.throwIfStopped()
        const outcome = await this.applyFilePlan(client, peer, item, remote, syncBatchId)
        if (outcome.conflict) newConflicts += 1
        if (outcome.hash !== undefined) agreed[item.path] = outcome.hash
        if (outcome.counted) {
          if (outcome.counted === 'pull') report.pulled += 1
          else if (outcome.counted === 'push') report.pushed += 1
          else if (outcome.counted === 'delete-local') report.deletedLocal += 1
          else if (outcome.counted === 'delete-remote') report.deletedRemote += 1
          else if (outcome.counted === 'merge') report.merged += 1
        }
        this.progressBump(this.deps.state.files[item.path]?.size ?? 0)
      }
      // 用户点了停止：在文件边界停下，不进入提交/基线更新（已完成的本地写入/已上传 blob 保留，下轮幂等续上）
      this.throwIfStopped()

      // 两边本来就一样、但基线落后的，也顺手记上，避免下次误判。
      // H3 复核修复：conflict（含 delete-modify）的本地 tombstone 不能记为 agreed[path]=''，否则 commit payload
      // 会带上删除并覆盖远端修改（LAN/hub 共用）。这里只影响 agreed/基线汇总，不改 plans/applyFilePlan/合并。
      const conflictPaths = new Set(
        plans.filter((item) => item.action === 'conflict').map((item) => item.path),
      )
      for (const [path, meta] of Object.entries(this.deps.state.files)) {
        if (meta.deleted) {
          if (base[path] && !conflictPaths.has(path)) agreed[path] = ''
          continue
        }
        const remoteMeta = remote.files[path]
        if (remoteMeta && !remoteMeta.deleted && remoteMeta.hash === meta.hash) agreed[path] = meta.hash
      }

      const dataAgreed = await this.syncData(client, peer, remote)
      newConflicts += dataAgreed.conflicts
      report.conflicts = newConflicts

      this.throwIfStopped()
      await client.commit({
        peerId: this.deps.state.deviceId,
        files: agreed,
        data: dataAgreed.data,
        dataDeleted: dataAgreed.deleted,
      })

      if (isStoragePeer) {
        // dumb storage：对端 manifest 不可变，基线 = "上次看到的远端清单"（不是 agreed）。
        // 本地 push/merge 在远端 manifest 变化前保持"本地已改"状态，每轮幂等重推（blob 已缓存不会重传），
        // 直到对端同步并发布新代；未解决的冲突保留旧基线，避免下一轮被误判成普通 push 而自动"解决"。
        const peerBase = this.deps.state.peers[peer.id] ?? { name: peer.name, files: {}, data: {}, dataDeleted: {} }
        const oldFiles = peerBase.files ?? {}
        const oldData = peerBase.data ?? {}
        const nextFiles: Record<string, string> = {}
        for (const path of new Set([...Object.keys(remote.files), ...Object.keys(oldFiles)])) {
          if (this.hasOpenConflict('file', path, peer.id)) {
            if (path in oldFiles) nextFiles[path] = oldFiles[path]!
            continue
          }
          const meta = remote.files[path]
          if (meta && !meta.deleted) nextFiles[path] = meta.hash
        }
        const nextData: Record<string, Record<string, string>> = {}
        for (const [collection, bucket] of Object.entries(remote.data)) nextData[collection] = { ...bucket }
        const nextDataDeleted: Record<string, Record<string, number>> = {}
        for (const [collection, bucket] of Object.entries(remote.dataDeleted)) nextDataDeleted[collection] = { ...bucket }
        for (const conflict of this.conflicts.list()) {
          if ((conflict.status ?? 'open') !== 'open') continue
          if (conflict.kind !== 'record' || conflict.peerId !== peer.id || !conflict.recordId) continue
          const collection = conflict.path
          const id = conflict.recordId
          const oldHash = oldData[collection]?.[id]
          if (oldHash !== undefined) {
            nextData[collection] = nextData[collection] ?? {}
            nextData[collection]![id] = oldHash
          } else if (nextData[collection]) {
            delete nextData[collection]![id]
          }
          const oldDel = peerBase.dataDeleted?.[collection]?.[id]
          if (oldDel !== undefined) {
            nextDataDeleted[collection] = nextDataDeleted[collection] ?? {}
            nextDataDeleted[collection]![id] = oldDel
          }
        }
        setPeerBase(this.deps.state, peer.id, peer.name, nextFiles, nextData, nextDataDeleted, Date.now())
      } else {
        const merged = mergeAgreement(
          this.deps.state.peers[peer.id],
          agreed,
          dataAgreed.data,
          dataAgreed.deleted,
        )
        setPeerBase(
          this.deps.state,
          peer.id,
          peer.name,
          merged.files,
          merged.data,
          merged.dataDeleted,
          Date.now(),
        )
      }
      peer.lastSyncAt = Date.now()
      peer.lastSeenAt = Date.now()
      recordPeerDiagnosis(peer, { ok: true, code: 'ok', at: Date.now() })
      this.lastSyncAt = Date.now()
      this.lastError = undefined
      report.ok = true
      await this.deps.saveState()
      await this.deps.saveSettings()
      await this.ledger.append({
        at,
        peerId: peer.id,
        peerName: peer.name,
        action: 'sync-end',
        result: report.conflicts > 0 ? 'conflict' : 'ok',
        detail: `pull ${report.pulled} / push ${report.pushed} / merge ${report.merged} / conflict ${report.conflicts}`,
      })
      if (report.conflicts > 0 && settings.notifyOnConflict) {
        this.deps.notifyConflicts?.(report.conflicts)
      }
      // H4：只读成功（0-op commit）后显式确认设备游标；有 ops 的 commit 已由 server 设 cursor。
      // 只在本轮 report.ok/无新冲突/基线+state 已保存后调用；best-effort：失败只记日志，不 fail 本轮、
      // 不回滚基线，也不自动循环重试（下一轮成功会再确认）。LAN/Ws 未实现该可选方法 → 零行为变化。
      if (report.conflicts === 0 && client.confirmCursor) {
        try {
          await client.confirmCursor(remote.rev)
        } catch (error) {
          this.deps.log(`cursor confirm failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      await client.unlock()
    }
  }

  /** 同 peer 各轮/各传输共享下载断点缓存；换版本或完成/失败由客户端清，TTL 10min。 */
  private downloadStoreFor(peerId: string): DownloadResumeStore {
    let store = this.downloadStores.get(peerId)
    if (!store) {
      store = new DownloadResumeStore()
      this.downloadStores.set(peerId, store)
    }
    return store
  }

  /** 按 peer 配置选择传输：WS 失败时由调用方回退 HTTP；p2p 不回退到 WS/HTTP。 */
  private makePeerClient(
    peer: PeerConfig,
    encryption: boolean,
    transport: 'ws' | 'http' | 'p2p',

    address = peer.address,
  ): PeerTransport {
    const base = {
      address,
      token: peer.token,
      deviceId: this.deps.state.deviceId,
      deviceName: this.deps.deviceName(),
      platform: this.deps.platform,
      encryption,
      timeoutMs: transport === 'ws' ? 20_000 : 30_000,
      downloadSessions: this.downloadStoreFor(peer.id),
    }
    if (transport === 'ws') {
      if (!this.deps.createWsClient) throw new Error('ws-unavailable')
      return this.deps.createWsClient({ ...base, reconnect: false })
    }
    if (transport === 'p2p') {
      if (!this.deps.createP2pClient) throw new Error('p2p-unavailable')
      return this.deps.createP2pClient({
        address,
        token: peer.token,
        deviceId: base.deviceId,
        deviceName: base.deviceName,
        platform: base.platform,
        encryption,
        timeoutMs: base.timeoutMs,
      })
    }
    return new PeerClient({ ...base, http: this.deps.http })
  }

  private isTransportFailure(error: unknown): boolean {
    const code = (error as { code?: string })?.code ?? (error instanceof Error ? error.message : '')
    return ['network', 'timeout', 'closed', 'not-connected', 'ws-unavailable'].includes(code)
  }

  private async flushPending(client: PeerTransport, peer: PeerConfig): Promise<void> {
    const state = this.deps.state
    const keep: typeof state.pendingPush = []
    for (const entry of state.pendingPush) {
      if (entry.peerId !== peer.id) {
        keep.push(entry)
        continue
      }
      try {
        if (entry.kind === 'file') {
          const meta = state.files[entry.path]
          if (meta && !meta.deleted) {
            const bytes = await this.deps.port.read(entry.path)
            await client.putFile(entry.path, bytes)
          } else {
            await client.deleteFile(entry.path)
          }
        } else if (entry.collection && entry.id) {
          const set = this.dataSets.get(entry.collection)
          const record = set?.records.get(entry.id)
          if (record) await client.putData(entry.collection, [{ id: entry.id, record }])
          else await client.putData(entry.collection, [{ id: entry.id, record: null }])
        }
      } catch {
        keep.push(entry)
      }
    }
    state.pendingPush = keep
  }

  private newVersionBatch(prefix: string): string {
    return `${prefix}-${this.clock.now().toString(36)}-${randomHex(4)}`
  }

  private peerVersionMeta(peerId: string | undefined, fallbackName?: string): { peerId?: string; peerName?: string } {
    if (!peerId) return {}
    const known = this.deps.settings().peers.find((peer) => peer.id === peerId)
    const peerName = (known?.name ?? fallbackName ?? '').trim()
    return { peerId, ...(peerName ? { peerName } : {}) }
  }

  private async snapshotFile(
    path: string,
    bytes: Uint8Array | null,
    source: VersionEntry['source'],
    meta: { peerId?: string; peerName?: string; batchId?: string; role?: VersionEntry['role'] } = {},
  ): Promise<void> {
    if (!bytes || bytes.length === 0) return
    const hash = sha256(bytes)
    const now = this.clock.now()
    await this.blobs.put(hash, bytes)
    await this.versions.record({
      path,
      hash,
      size: bytes.length,
      mtime: now,
      at: now,
      source,
      ...(meta.peerId ? { peerId: meta.peerId } : {}),
      ...(meta.peerName ? { peerName: meta.peerName } : {}),
      ...(meta.batchId ? { batchId: meta.batchId } : {}),
      ...(meta.role ? { role: meta.role } : {}),
    })
  }

  private queuePushForAllPeers(path: string): void {
    for (const peer of this.deps.settings().peers) {
      const exists = this.deps.state.pendingPush.some(
        (entry) => entry.peerId === peer.id && entry.kind === 'file' && entry.path === path,
      )
      if (!exists) this.deps.state.pendingPush.push({ peerId: peer.id, kind: 'file', path })
    }
  }

  /** 远端新增路径：base 没有该路径且当前远端不是墓碑（含本地已有同 hash 副本、l===r 无 plan 的情况）。 */
  private remoteAddedPaths(remote: Manifest, base: Record<string, string>): PathHash[] {
    const added: PathHash[] = []
    for (const [path, meta] of Object.entries(remote.files)) {
      if (!meta || meta.deleted || !meta.hash) continue
      if (base[path]) continue
      added.push({ path, hash: meta.hash })
    }
    return added
  }

  /** 删除保护阈值实际计入的远端删除路径（排除改名配对）。 */
  private remoteCountedDeletePaths(remote: Manifest, base: Record<string, string>): Set<string> {
    const plans = planFiles(this.deps.state.files, remote.files, base)
    const deletePlans = plans.filter((item) => item.action === 'delete-local')
    const paired = pairMovedPaths(
      deletePlans.map((item) => ({ path: item.path, hash: item.localHash })),
      this.remoteAddedPaths(remote, base),
    )
    return new Set(paired.remainingDeletes.map((item) => item.path))
  }

  /** 确认远端批次前重新取对端当前清单（WS→HTTP 当轮回退；失败抛错由调用方 fail-closed）。 */
  private async fetchRemoteStateForConfirm(peer: PeerConfig): Promise<Manifest> {
    const primary: TransportKind = peer.transport === 'ws' ? 'ws' : peer.transport === 'p2p' ? 'p2p' : 'http'

    const encryption = this.deps.settings().encryption
    let client: PeerTransport | null = null
    try {
      client = this.makePeerClient(peer, encryption, primary)
      return await client.state()
    } catch (error) {
      if (primary !== 'ws' || !this.isTransportFailure(error)) throw error
      client?.close?.()
      client = this.makePeerClient(peer, encryption, 'http')
      return await client.state()
    } finally {
      client?.close?.()
    }
  }

  private async applyFilePlan(
    client: PeerTransport,
    peer: PeerConfig,
    item: PlanItem,
    remote: Manifest,
    batchId: string,
  ): Promise<{ hash?: string; counted?: string; conflict?: boolean }> {
    const state = this.deps.state
    const meta = { ...this.peerVersionMeta(peer.id, peer.name), batchId }
    try {
      if (item.action === 'pull') {
        const bytes = await client.download(item.path, item.remoteHash)
        const current = await this.readIfExists(item.path)
        await this.snapshotFile(item.path, current ?? null, 'pull', { ...meta, role: 'before' })
        await atomicWriteFile(this.deps.port, item.path, bytes)
        await this.snapshotFile(item.path, bytes, 'pull', { ...meta, role: 'after' })
        setLocalFile(state, item.path, { hash: item.remoteHash, size: bytes.length, mtime: Date.now() })
        await this.rememberText(item.path, bytes)
        await this.ledger.append(this.entry(peer, 'pull', item.path, 'ok', bytes.length))
        return { hash: item.remoteHash, counted: 'pull' }
      }
      if (item.action === 'delete-local') {
        await this.trashFile(item.path, { peerId: peer.id, peerName: peer.name }, batchId)
        setLocalFile(state, item.path, null)
        await this.ledger.append(this.entry(peer, 'delete-local', item.path, 'ok'))
        return { hash: '', counted: 'delete-local' }
      }
      if (item.action === 'push') {
        const bytes = await this.deps.port.read(item.path)
        const hash = sha256(bytes)
        if (hash !== item.localHash) {
          setLocalFile(state, item.path, { hash, size: bytes.length, mtime: Date.now() })
          return {}
        }
        await this.snapshotFile(item.path, bytes, 'push', { ...meta, role: 'after' })
        await client.putFile(item.path, bytes)
        await this.ledger.append(this.entry(peer, 'push', item.path, 'ok', bytes.length))
        return { hash: item.localHash, counted: 'push' }
      }
      if (item.action === 'delete-remote') {
        await client.deleteFile(item.path)
        await this.ledger.append(this.entry(peer, 'delete-remote', item.path, 'ok'))
        return { hash: '', counted: 'delete-remote' }
      }
      if (item.action === 'merge') {
        return await this.mergeFile(client, peer, item, batchId)
      }
      // conflict
      const created = await this.createFileConflict(client, peer, item, remote)
      return { conflict: created }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await this.ledger.append(this.entry(peer, 'error', item.path, 'fail', undefined, message))
      throw error
    }
  }

  private async mergeFile(
    client: PeerTransport,
    peer: PeerConfig,
    item: PlanItem,
    batchId: string,
  ): Promise<{ hash?: string; counted?: string; conflict?: boolean }> {
    const meta = { ...this.peerVersionMeta(peer.id, peer.name), batchId }
    const localBytes = await this.deps.port.read(item.path)
    const remoteBytes = await client.download(item.path, item.remoteHash)
    const baseBytes = await this.blobs.get(item.baseHash)
    const canMerge =
      baseBytes !== null &&
      isTextPath(item.path) &&
      localBytes.length <= MAX_MERGE_BYTES &&
      remoteBytes.length <= MAX_MERGE_BYTES &&
      baseBytes.length <= MAX_MERGE_BYTES
    if (!canMerge) {
      const created = await this.createFileConflict(client, peer, item, undefined, localBytes, remoteBytes, baseBytes)
      return { conflict: created }
    }
    const result = mergeTexts(utf8Decode(baseBytes), utf8Decode(localBytes), utf8Decode(remoteBytes))
    if (result.clean) {
      const out = utf8Encode(result.text)
      await this.undo.push({ path: item.path, label: 'auto-merge', before: localBytes, after: out })
      await this.snapshotFile(item.path, localBytes, 'merge', { ...meta, role: 'before' })
      await atomicWriteFile(this.deps.port, item.path, out)
      await this.snapshotFile(item.path, out, 'merge', { ...meta, role: 'after' })
      setLocalFile(this.deps.state, item.path, { hash: sha256(out), size: out.length, mtime: Date.now() })
      await this.rememberText(item.path, out)
      await client.putFile(item.path, out)
      await this.ledger.append(this.entry(peer, 'auto-merge', item.path, 'ok', out.length))
      return { hash: sha256(out), counted: 'merge' }
    }
    const created = await this.createFileConflict(client, peer, item, undefined, localBytes, remoteBytes, baseBytes)
    return { conflict: created }
  }

  private async createFileConflict(
    client: PeerTransport,
    peer: PeerConfig,
    item: PlanItem,
    _remote?: Manifest,
    localBytes?: Uint8Array,
    remoteBytes?: Uint8Array,
    baseBytes?: Uint8Array | null,
  ): Promise<boolean> {
    // 忽略记忆：同一位置/子路径被忽略过，不再冒泡
    if (this.ignored.isIgnored({ kind: 'file', path: item.path, subPath: item.path })) return false
    // 同一处冲突只留一条：轮询同步会反复看到同一个未解决冲突（同源去重在 store.add 兜底）
    if (this.hasOpenConflict('file', item.path, peer.id)) return false
    const local = localBytes ?? (await this.readIfExists(item.path))
    let right = remoteBytes
    if (!right && item.remoteHash) {
      try {
        right = await client.download(item.path, item.remoteHash)
      } catch {
        right = undefined
      }
    }
    const base = baseBytes ?? (item.baseHash ? await this.blobs.get(item.baseHash) : null)
    // 删除-修改冲突：记录首次删除时间（本地墓碑优先；远端墓碑时间可选）
    const localMeta = this.deps.state.files[item.path]
    const firstDeletedAt = localMeta?.deleted ? localMeta.deletedAt : undefined
    // 条目 24/16：文本文件冲突定位到冲突块行号（path#Lx-y），解决时只精准替换该块；
    // 非文本 / 无法定位块时回退整路径，保持旧行为。
    let subPath: string = item.path
    if (isTextPath(item.path) && local && right) {
      try {
        const merged = mergeTexts(
          base ? utf8Decode(base) : '',
          utf8Decode(local),
          utf8Decode(right),
        )
        if (merged.conflicts.length > 0) {
          const ranges = merged.conflicts.map((block) => `L${block.baseStart + 1}-${block.baseEnd + 1}`)
          subPath = `${item.path}#${ranges[0]}`
        }
      } catch {
        subPath = item.path
      }
    }
    await this.conflicts.add(
      {
        kind: 'file',
        path: item.path,
        subPath,
        label: item.path.slice(item.path.lastIndexOf('/') + 1),
        reason: item.reason ?? 'both-modified',
        peerId: peer.id,
        peerName: peer.name,
        localHash: item.localHash,
        remoteHash: item.remoteHash,
        baseHash: item.baseHash,
        localSize: local?.length,
        remoteSize: right?.length,
        localMtime: localMeta?.mtime,
        ...(typeof firstDeletedAt === 'number' && firstDeletedAt > 0 ? { firstDeletedAt } : {}),
      },
      { base: base ?? undefined, local: local ?? undefined, remote: right },
    )
    await this.ledger.append(this.entry(peer, 'conflict', item.path, 'conflict'))
    return true
  }

  private hasOpenConflict(kind: 'file' | 'record', path: string, peerId: string, recordId?: string): boolean {
    return this.conflicts.list().some(
      (item) =>
        item.status === 'open' &&
        item.kind === kind &&
        item.path === path &&
        item.peerId === peerId &&
        (recordId === undefined || item.recordId === recordId),
    )
  }

  /** 记录冲突签名：交给忽略记忆与同源去重判断。 */
  private recordConflictSignature(path: string, recordId: string, fields?: string[]) {
    return { kind: 'record' as const, path, recordId, subPath: fields?.length ? `${recordId}#${[...fields].sort().join(',')}` : recordId }
  }

  /** 本地已经没有这份账本时，按上次记下的路径重建一个空集合，用来接对端的记录或做冲突解决 */
  private ensureDataSet(collection: string): DataRecordSet | undefined {
    const existing = this.dataSets.get(collection)
    if (existing) return existing
    const path = this.deps.state.dataFiles[collection]?.path
    if (!path) return undefined
    const relative = path.startsWith('bz-bill/') ? path.slice('bz-bill/'.length) : path
    const set: DataRecordSet = {
      key: collection,
      label: `bz bill · ${relative}`,
      path,
      format: 'jsonl',
      idField: 'id',
      timestampField: 'updatedAt',
      reloadPlugin: 'bz-bill',
      records: new Map(),
      order: [],
      valid: true,
      fileHash: '',
      mtime: 0,
    }
    this.dataSets.set(collection, set)
    this.dataPaths.add(path)
    return set
  }

  /** 空设备收到远端 data collections 时，让 adapter 按已知 key 规则建立空集合（仍需 adapter 写回本地文件）。 */
  private async discoverDataSet(collection: string): Promise<DataRecordSet | undefined> {
    const pluginId = collectionPluginId(collection)
    if (pluginId && !isPluginDataSyncEnabled(this.deps.settings(), pluginId)) return undefined
    for (const adapter of this.adapters) {
      if (!adapter.discover) continue
      try {
        const set = await adapter.discover(collection, this.deps.port, this.deps.configDir)
        if (!set || set.key !== collection) continue
        this.dataSets.set(collection, set)
        this.dataPaths.add(set.path)
        return set
      } catch (error) {
        this.deps.log(`data discover failed (${adapter.id}): ${String(error)}`)
      }
    }
    return undefined
  }

  /** §22：把解析问题码映射到 i18n 文案；无 translate 上下文时回退 key 本身。 */
  private describeDataIssue(set: DataRecordSet): string {
    const issues = set.issues ?? []
    const translate = this.deps.translate
    const vars: Record<string, string | number> = { count: issues.length, path: set.path }
    let key = 'sync.data.parseIssues'
    const first = issues[0]
    if (first) {
      vars.line = first.line
      switch (first.code) {
        case 'bad-json-doc':
        case 'bad-json':
        case 'not-array':
          key = 'sync.data.badJson'
          break
        case 'not-object':
          key = 'sync.data.notObjectLine'
          break
        case 'missing-id':
          key = 'sync.data.missingIdLine'
          break
        default:
          key = 'sync.data.badJsonlLine'
      }
    }
    return translate ? translate(key, vars) : key
  }

  private entry(
    peer: PeerConfig,
    action: LedgerEntry['action'],
    path: string,
    result: LedgerEntry['result'],
    bytes?: number,
    detail?: string,
  ): LedgerEntry {
    return {
      at: Date.now(),
      peerId: peer.id,
      peerName: peer.name,
      action,
      path,
      result,
      bytes,
      detail,
    }
  }

  /** 区分「文件确实不存在」与「读取/IO 失败」：前者返回 undefined，后者抛出，禁止把读失败当已删除。 */
  private async readIfExists(path: string): Promise<Uint8Array | undefined> {
    try {
      return await this.deps.port.read(path)
    } catch (error) {
      let present = false
      try {
        present = await this.deps.port.exists(path)
      } catch {
        throw error instanceof Error ? error : new Error(String(error))
      }
      if (!present) return undefined
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  /** 文本内容进基线库：下次三方合并要靠它当 base */
  private async rememberText(path: string, bytes: Uint8Array): Promise<void> {
    if (!isTextPath(path) || bytes.length > MAX_MERGE_BYTES) return
    try {
      await this.blobs.put(sha256(bytes), bytes)
    } catch {
      /* 存不下不影响本次同步 */
    }
  }

  /**
   * 用调用方已读取的同一份字节做版本快照、回收站副本与删除，不再二次读：
   * 消除 hash 校验后的二次读窗口；读取到移除之间仍有极窄外部写入窗口（已知残余/backlog，不声称绝对无 TOCTOU）。
   */
  private async trashBytes(
    path: string,
    bytes: Uint8Array,
    peer: { peerId?: string; peerName?: string } = {},
    batchId?: string,
  ): Promise<void> {
    const resolvedName =
      peer.peerName ?? (peer.peerId ? this.peerVersionMeta(peer.peerId, peer.peerName).peerName : undefined)
    await this.snapshotFile(path, bytes, 'delete', {
      ...(peer.peerId ? { peerId: peer.peerId } : {}),
      ...(resolvedName ? { peerName: resolvedName } : {}),
      batchId: batchId ?? this.newVersionBatch('delete'),
      role: 'before',
    })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    await this.deps.store.writeBinary(`trash/${stamp}/${path}`, bytes)
    await this.deps.port.remove(path)
  }

  private async trashFile(
    path: string,
    peer: { peerId?: string; peerName?: string } = {},
    batchId?: string,
  ): Promise<void> {
    const bytes = await this.readIfExists(path)
    if (!bytes) return
    await this.trashBytes(path, bytes, peer, batchId)
  }

  // ───────────────────────────── 数据 ─────────────────────────────

  /**
   * §19：消费记录合并产出的 LWW 落败值——reason==='timestamp' 的落败侧写进恢复中心：
   * 落 blob + VersionStore 索引（source=merge/role=before），previewVersion 可回看；
   * reason==='conflict' 的落败侧已随冲突记录保存，这里不重复写入。同 hash+路径去重。
   */
  private async persistMergeLosers(
    set: DataRecordSet,
    recordId: string,
    losers: RecordLoser[] | undefined,
    peer: PeerConfig | undefined,
    batchId: string | undefined,
  ): Promise<void> {
    if (!losers || losers.length === 0) return
    const now = this.clock.now()
    for (const loser of losers) {
      if (loser.reason !== 'timestamp') continue
      const field = loser.field || ''
      const envelope = {
        kind: 'lww-loser' as const,
        collection: set.key,
        recordId,
        field,
        winner: loser.winner,
        base: loser.base,
        local: loser.local,
        remote: loser.remote,
        reason: loser.reason,
        at: now,
      }
      const envelopeText = canonical(envelope)
      const dedupKey = `${set.key}#${recordId}|${field}|${loser.winner}|${hashRecord(envelope)}`
      if (this.persistedLoserKeys.has(dedupKey)) continue
      const path = `${set.path}#${recordId}`
      const bytes = utf8Encode(envelopeText)
      const hash = sha256(bytes)
      // 跨轮次兜底：同路径已有同 hash 版本则不再重复记索引（blob 也幂等）
      const prior = this.versions.list(path).some((entry) => entry.hash === hash)
      if (prior) {
        this.persistedLoserKeys.add(dedupKey)
        continue
      }
      await this.blobs.put(hash, bytes)
      await this.versions.record({
        path,
        hash,
        size: bytes.length,
        mtime: now,
        at: now,
        source: 'merge',
        role: 'before',
        peerId: peer?.id,
        peerName: peer?.name,
        batchId,
      })
      this.persistedLoserKeys.add(dedupKey)
      await this.ledger.append({
        at: now,
        peerId: peer?.id ?? this.deps.state.deviceId,
        peerName: peer?.name ?? this.deps.settings().deviceName,
        action: 'auto-merge',
        path,
        result: 'ok',
        detail: `lww-loser ${field} winner=${loser.winner}`,
      })
    }
  }

  /**
   * 条目 8：同步成功后节流触发一次远端孤儿 blob GC（best-effort）。
   * 失败只记日志/台账，不影响本轮同步结果；不改 storage-space 布局。
   */
  private async maybeGcStorageBlobs(cfg: StorageConfig, space: StorageSpace | null): Promise<void> {
    if (!space) return
    const now = this.clock.now()
    const last = this.storageGcLastAt.get(cfg.id) ?? 0
    if (now - last < SyncEngine.STORAGE_GC_INTERVAL_MS) return
    try {
      const result = await space.gcOrphanBlobs()
      // 节流时间戳只在 GC 成功后记录；失败不占节流窗口，下轮可重试。
      this.storageGcLastAt.set(cfg.id, now)
      await this.ledger.append({
        at: now,
        peerId: cfg.id,
        peerName: cfg.name ?? cfg.id,
        action: 'auto-merge',
        result: 'info',
        detail: `gc-orphans scanned=${result.scanned} deleted=${result.deleted} failed=${result.failed}`,
      })
    } catch (error) {
      this.deps.log?.(`storage gc failed: ${storageErrorCode(error)}`)
    }
  }

  private async syncData(
    client: PeerTransport,
    peer: PeerConfig,
    remote: Manifest,
  ): Promise<{
    data: Record<string, Record<string, string>>
    deleted: Record<string, Record<string, number>>
    conflicts: number
  }> {
    const settings = this.deps.settings()
    const data: Record<string, Record<string, string>> = {}
    const deleted: Record<string, Record<string, number>> = {}
    let conflicts = 0
    if (!settings.syncBillData) return { data, deleted, conflicts }

    const base = this.deps.state.peers[peer.id]?.data ?? {}
    const baseDeleted = this.deps.state.peers[peer.id]?.dataDeleted ?? {}
    const touched = new Set<string>()

    const keys = new Set<string>([
      ...this.dataSets.keys(),
      ...Object.keys(remote.data),
      ...Object.keys(remote.dataDeleted),
      ...Object.keys(base),
      ...Object.keys(baseDeleted),
      ...Object.keys(this.deps.state.dataDeleted),
    ])
    for (const key of keys) {
      // 分插件开关关着：该插件数据不参与本轮合并（本地基线保持，不广告也不拉取）
      const pluginId = collectionPluginId(key)
      if (pluginId && !isPluginDataSyncEnabled(settings, pluginId)) continue
      const existing = this.dataSets.get(key)
      if (existing && !existing.valid) continue
      // 本地整份删掉、对面还有记录时，也要为这个集合建一个空壳来接/做冲突
      const set = existing ?? (await this.discoverDataSet(key))
      if (!set) continue
      const remoteBucket = remote.data[key] ?? {}
      const remoteDeleted = remote.dataDeleted[key] ?? {}
      const baseBucket = base[key] ?? {}
      const baseDel = baseDeleted[key] ?? {}
      const localDeleted = this.deps.state.dataDeleted[key] ?? {}
      const ids = new Set<string>([
        ...set.records.keys(),
        ...Object.keys(remoteBucket),
        ...Object.keys(baseBucket),
        ...Object.keys(localDeleted),
        ...Object.keys(remoteDeleted),
      ])
      const changed = new Set<string>()
      const fetchIds: string[] = []
      // 每集合只建一次可变桶，逐条写入；避免 per-id 展开外层集合造成大批量 O(n²)
      const dataBucket: Record<string, string> = (data[key] ??= {})
      const deletedBucket: Record<string, number> = (deleted[key] ??= {})
      const tombstoneStamp = (id: string): number => {
        const candidates = [localDeleted[id], remoteDeleted[id], deletedBucket[id]].filter(
          (v): v is number => typeof v === 'number' && v > 0,
        )
        return candidates.length > 0 ? Math.min(...candidates) : Date.now()
      }

      for (const id of ids) {
        const record = set.records.get(id)
        const l = record ? hashRecord(record) : ''
        const r = remoteBucket[id] ?? ''
        const b = baseBucket[id] ?? ''
        const lDel = Boolean(localDeleted[id])
        const rDel = Boolean(remoteDeleted[id])
        const lh = lDel ? '' : l
        const rh = rDel ? '' : r
        if (lh === rh) {
          if (lh === '') {
            if (baseBucket[id] !== undefined || baseDel[id] || localDeleted[id] || rDel) {
              deletedBucket[id] = tombstoneStamp(id)
            }
          } else {
            dataBucket[id] = lh
          }
          continue
        }
        if (lh === b) {
          if (rh === '') {
            await this.applyRemoteRecord(set, id, null)
            changed.add(id)
            deletedBucket[id] = tombstoneStamp(id)
          } else {
            fetchIds.push(id)
          }
          continue
        }
        if (rh === b) {
          if (lh === '') {
            await client.putData(key, [{ id, record: null }])
            deletedBucket[id] = tombstoneStamp(id)
          } else {
            await client.putData(key, [{ id, record }])
            dataBucket[id] = lh
          }
          continue
        }
        // 两边都动
        if (lh === '' || rh === '') {
          const signature = this.recordConflictSignature(key, id)
          if (this.ignored.isIgnored(signature)) continue
          if (this.hasOpenConflict('record', key, peer.id, id)) continue
          const localRec = record ?? null
          const remoteRec = rh ? await this.fetchRecord(client, key, id) : null
          const baseRec = b ? await this.readBaseRecord(b) : undefined
          const firstDeletedAt = tombstoneStamp(id)
          await this.conflicts.add(
            {
              ...signature,
              kind: 'record',
              path: key,
              recordId: id,
              label: (set.labelOf ?? recordLabel)(localRec ?? remoteRec ?? undefined, id),
              reason: 'delete-modify',
              peerId: peer.id,
              peerName: peer.name,
              localHash: lh,
              remoteHash: rh,
              baseHash: b,
              fields: [],
              firstDeletedAt,
            },
            {
              base: baseRec ? utf8Encode(canonical(baseRec)) : undefined,
              local: localRec ? utf8Encode(canonical(localRec)) : undefined,
              remote: remoteRec ? utf8Encode(canonical(remoteRec)) : undefined,
            },
          )
          conflicts += 1
          continue
        }
        if (b === '') {
          const signature = this.recordConflictSignature(key, id)
          if (this.ignored.isIgnored(signature)) continue
          if (this.hasOpenConflict('record', key, peer.id, id)) continue
          const remoteRec = await this.fetchRecord(client, key, id)
          await this.conflicts.add(
            {
              ...signature,
              kind: 'record',
              path: key,
              recordId: id,
              label: (set.labelOf ?? recordLabel)(record, id),
              reason: 'add-add',
              peerId: peer.id,
              peerName: peer.name,
              localHash: lh,
              remoteHash: rh,
              fields: [],
            },
            {
              local: utf8Encode(canonical(record)),
              remote: remoteRec ? utf8Encode(canonical(remoteRec)) : undefined,
            },
          )
          conflicts += 1
          continue
        }
        const remoteRec = await this.fetchRecord(client, key, id)
        const baseRec = await this.readBaseRecord(b)
        if (!remoteRec) continue
        const merged = (set.mergeRecord ?? mergeRecord)(baseRec, record ?? {}, remoteRec, set.timestampField)
        if (merged.conflicts.length === 0) {
          const hash = hashRecord(merged.record)
          await this.applyRemoteRecord(set, id, merged.record)
          await this.blobs.putText(hash, canonical(merged.record))
          await client.putData(key, [{ id, record: merged.record }])
          dataBucket[id] = hash
          changed.add(id)
          await this.ledger.append(this.entry(peer, 'auto-merge', `${key}#${id}`, 'ok'))
          // §19：消费 LWW 落败值进恢复中心（conflict 落败侧不在此重复）
          await this.persistMergeLosers(set, id, merged.losers, peer, undefined)
        } else {
          const signature = this.recordConflictSignature(key, id, merged.conflicts)
          if (this.ignored.isIgnored(signature)) continue
          if (this.hasOpenConflict('record', key, peer.id, id)) continue
          await this.conflicts.add(
            {
              ...signature,
              kind: 'record',
              path: key,
              recordId: id,
              label: (set.labelOf ?? recordLabel)(record, id),
              reason: 'field-conflict',
              peerId: peer.id,
              peerName: peer.name,
              localHash: lh,
              remoteHash: rh,
              baseHash: b,
              fields: merged.conflicts,
            },
            {
              base: baseRec ? utf8Encode(canonical(baseRec)) : undefined,
              local: utf8Encode(canonical(record)),
              remote: utf8Encode(canonical(remoteRec)),
            },
          )
          conflicts += 1
          // 同条目中既有真冲突、又有时间戳决胜叶子时，LWW 落败值仍进恢复中心；
          // reason==='conflict' 的落败侧随冲突记录保存，persistMergeLosers 内部跳过。
          await this.persistMergeLosers(set, id, merged.losers, peer, undefined)
        }
      }

      if (fetchIds.length) {
        const records = await client.getData(key, fetchIds)
        for (const id of fetchIds) {
          const rec = records[id]
          if (rec && typeof rec === 'object') {
            await this.applyRemoteRecord(set, id, rec as JsonRecord)
            const hash = hashRecord(rec)
            await this.blobs.putText(hash, canonical(rec))
            dataBucket[id] = hash
            changed.add(id)
            await this.ledger.append(this.entry(peer, 'pull', `${key}#${id}`, 'ok'))
          }
        }
      }

      if (changed.size > 0) {
        touched.add(key)
        const adapter = this.adapters.find((a) => set.key.startsWith(`${a.id}:`))
        if (adapter) {
          try {
            await adapter.write(this.deps.port, set, set.records, set.order)
          } catch (error) {
            const code = error instanceof Error ? error.message : String(error)
            if (code === 'doc-concurrent-modified') {
              await this.ledger.append({
                at: Date.now(),
                peerId: peer.id,
                peerName: peer.name,
                action: 'error',
                path: set.path,
                result: 'info',
                detail: this.deps.translate?.('sync.data.concurrentModified', {}) ?? code,
              })
            }
            throw error
          }
        }
        // 重扫一遍，保证状态与磁盘一致（顺序 / 删除都会变）
        await this.rescanCollection(key)
      }
    }

    if (touched.size > 0) {
      await this.deps.saveState()
      if (settings.autoReloadBill) {
        const pluginIds = new Set<string>()
        for (const key of touched) {
          const plugin = this.dataSets.get(key)?.reloadPlugin
          if (plugin) pluginIds.add(plugin)
        }
        for (const plugin of pluginIds) {
          try {
            await this.deps.reloadPlugin(plugin)
          } catch (error) {
            this.deps.log(`reload ${plugin} failed: ${String(error)}`)
          }
        }
      }
    }
    return { data, deleted, conflicts }
  }

  private async applyRemoteRecord(
    set: DataRecordSet,
    id: string,
    record: JsonRecord | null,
  ): Promise<void> {
    if (record) {
      set.records.set(id, record)
      if (!set.order.includes(id)) set.order.push(id)
    } else {
      set.records.delete(id)
      set.order = set.order.filter((item) => item !== id)
    }
  }

  private async fetchRecord(client: PeerTransport, collection: string, id: string): Promise<JsonRecord | null> {
    const records = await client.getData(collection, [id])
    const value = records[id]
    return value && typeof value === 'object' ? (value as JsonRecord) : null
  }

  private async readBaseRecord(hash: string): Promise<JsonRecord | undefined> {
    const text = await this.blobs.getText(hash)
    if (!text) return undefined
    try {
      return JSON.parse(text) as JsonRecord
    } catch {
      return undefined
    }
  }

  private async rescanCollection(key: string): Promise<void> {
    const set = this.dataSets.get(key)
    if (!set) return
    try {
      const bytes = await this.deps.port.read(set.path)
      set.fileHash = sha256(bytes)
      const st = await this.deps.port.stat(set.path)
      set.mtime = st?.mtime ?? Date.now()
      this.deps.state.dataFiles[key] = { hash: set.fileHash, mtime: set.mtime, path: set.path }
      for (const [id, record] of set.records) {
        const hash = hashRecord(record)
        setLocalRecord(this.deps.state, key, id, hash)
        await this.blobs.putText(hash, canonical(record))
      }
      // 远端删除已在 set.records 里被移除的记录：本地 state.data 也要跟着清掉并记入 dataDeleted，
      // 否则重写文件后 state.data 仍留着已不存在的记录哈希（下一轮扫描因 fileHash/mtime 未变不会纠正）。
      for (const id of Object.keys(this.deps.state.data[key] ?? {})) {
        if (!set.records.has(id)) setLocalRecord(this.deps.state, key, id, null)
      }
    } catch {
      /* 文件被删 */
    }
  }

  // ───────────────────────────── 冲突解决 ─────────────────────────────

  private async runLocalWrite<T>(work: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new Error('disposed')
    const acquired = await this.localWrite.enterOutbound()
    if (!acquired || this.disposed) throw new Error('disposed')
    try {
      return await work()
    } finally {
      this.localWrite.leave('outbound')
    }
  }

  /**
   * 解决前漂移校验：文件冲突打开时记录的 localHash 必须与当前本地内容一致；
   * 打开时本地有、解决时消失，或哈希不符，都视为漂移，抛 ConflictDriftError，不覆盖新改动。
   */
  private assertFileNotDrifted(item: ConflictRecord, localBytes: Uint8Array | undefined): void {
    if (!item.localHash) return
    if (localBytes === undefined || sha256(localBytes) !== item.localHash) {
      throw new ConflictDriftError(item.id)
    }
  }

  /** 记录冲突解决前漂移校验：当前本地记录哈希必须与打开时记录的 localHash 一致。 */
  private assertRecordNotDrifted(item: ConflictRecord, current: JsonRecord | undefined, existed: boolean): void {
    if (!item.localHash) return
    if (!existed || !current || hashRecord(current) !== item.localHash) {
      throw new ConflictDriftError(item.id)
    }
  }

  /** 供 UI/API 解决前预检：返回是否漂移及原因；不做任何写入。 */
  async conflictDriftStatus(id: string): Promise<{ drift: boolean; reason?: 'local-changed' | 'missing' }> {
    const item = this.conflicts.find(id)
    if (!item) return { drift: false }
    if (item.kind === 'file') {
      const localBytes = await this.readIfExists(item.path)
      if (!item.localHash) return { drift: false }
      if (localBytes === undefined) return { drift: true, reason: 'missing' }
      return sha256(localBytes) === item.localHash ? { drift: false } : { drift: true, reason: 'local-changed' }
    }
    const set = this.dataSets.get(item.path) ?? (await this.discoverDataSet(item.path))
    if (!item.localHash) return { drift: false }
    const current = set?.records.get(item.recordId ?? '')
    if (!set || current === undefined) return { drift: true, reason: 'missing' }
    return hashRecord(current) === item.localHash ? { drift: false } : { drift: true, reason: 'local-changed' }
  }

  async resolveFileConflict(
    id: string,
    choice: 'local' | 'remote' | 'merge',
    merged?: Uint8Array,
    blockChoices?: Array<'local' | 'remote'>,
  ): Promise<void> {
    return this.runLocalWrite(async () => {
    const item = this.conflicts.find(id)
    if (!item || item.kind !== 'file') return
    const resolveBatchId = this.newVersionBatch('resolve')
    const localBytes = await this.readIfExists(item.path)
    // 漂移校验：内容在打开后被改过则拒绝覆盖，提示重载
    this.assertFileNotDrifted(item, localBytes)
    const before = localBytes ?? new Uint8Array()
    let out: Uint8Array | null = null
    if (choice === 'local') {
      out = localBytes ?? null
    } else if (choice === 'remote') {
      out = (await this.conflicts.content(id, 'remote')) ?? null
    } else {
      out = merged ?? null
    }
    if (out) {
      await this.undo.push({ path: item.path, label: 'resolve', before, after: out, beforeExisted: localBytes !== undefined })
      await atomicWriteFile(this.deps.port, item.path, out)
      setLocalFile(this.deps.state, item.path, { hash: sha256(out), size: out.length, mtime: Date.now() })
    } else {
      await this.undo.push({ path: item.path, label: 'resolve', before, beforeExisted: localBytes !== undefined })
      await this.trashFile(
        item.path,
        { ...(item.peerId ? { peerId: item.peerId } : {}), ...(item.peerName ? { peerName: item.peerName } : {}) },
        resolveBatchId,
      )
      setLocalFile(this.deps.state, item.path, null)
    }
    this.deps.state.pendingPush.push({ peerId: item.peerId, kind: 'file', path: item.path, resolved: true })
    await this.conflicts.markResolved(id, choice, blockChoices ? { choices: blockChoices } : {})
    await this.pruneResolvedConflicts()
    await this.deps.saveState()
    await this.ledger.append({
      at: Date.now(),
      peerId: item.peerId,
      peerName: item.peerName,
      action: 'resolve',
      path: item.path,
      result: 'ok',
      detail: choice,
    })
    this.deps.onStatus()
    if (!this.batchResolving) void this.syncPeer(item.peerId, false)
    })
  }

  async resolveRecordConflict(
    id: string,
    choices: Record<string, 'local' | 'remote'>,
    side?: 'local' | 'remote',
    blockChoices?: Array<'local' | 'remote'>,
  ): Promise<void> {
    return this.runLocalWrite(async () => {
    const item = this.conflicts.find(id)
    if (!item || item.kind !== 'record' || !item.recordId) return
    const baseBytes = await this.conflicts.content(id, 'base')
    const localBytes = await this.conflicts.content(id, 'local')
    const remoteBytes = await this.conflicts.content(id, 'remote')
    const parse = (bytes: Uint8Array | null): JsonRecord | undefined => {
      if (!bytes) return undefined
      try {
        return JSON.parse(utf8Decode(bytes)) as JsonRecord
      } catch {
        return undefined
      }
    }
    const base = parse(baseBytes)
    const local = parse(localBytes)
    const remote = parse(remoteBytes)
    const set = this.dataSets.get(item.path) ?? (await this.discoverDataSet(item.path))
    if (!set) return

    // 漂移校验：当前本地记录与打开时不一致则拒绝覆盖（取本地保留场景的当前记录）
    const currentLocal = set.records.get(item.recordId)
    this.assertRecordNotDrifted(item, currentLocal, set.records.has(item.recordId))

    // 一边删除、一边修改：没有字段可逐项选，只能决定「保留哪一边」
    if (!local || !remote) {
      const keep = side ?? (local ? 'local' : 'remote')
      const record = keep === 'local' ? local : remote
      if (record) {
        set.records.set(item.recordId, record)
        if (!set.order.includes(item.recordId)) set.order.push(item.recordId)
      } else {
        set.records.delete(item.recordId)
        set.order = set.order.filter((id) => id !== item.recordId)
      }
      const adapter = this.adapters.find((a) => set.key.startsWith(`${a.id}:`))
      if (adapter) await adapter.write(this.deps.port, set, set.records, set.order)
      const hash = record ? hashRecord(record) : null
      setLocalRecord(this.deps.state, item.path, item.recordId, hash)
      if (record) await this.blobs.putText(hash!, canonical(record))
      this.deps.state.pendingPush.push({
        peerId: item.peerId,
        kind: 'record',
        path: item.path,
        collection: item.path,
        id: item.recordId,
        resolved: true,
      })
      await this.conflicts.markResolved(id, keep, { choices: blockChoices ?? [keep] })
      await this.pruneResolvedConflicts()
      await this.deps.saveState()
      if (this.deps.settings().autoReloadBill && set.reloadPlugin) {
        try {
          await this.deps.reloadPlugin(set.reloadPlugin)
        } catch {
          /* 插件可能没装 */
        }
      }
      this.deps.onStatus()
      if (!this.batchResolving) void this.syncPeer(item.peerId, false)
      return
    }

    const merged = (set.resolveRecord ?? resolveRecord)(base, local, remote, set.timestampField, choices)
    set.records.set(item.recordId, merged)
    if (!set.order.includes(item.recordId)) set.order.push(item.recordId)
    const adapter = this.adapters.find((a) => set.key.startsWith(`${a.id}:`))
    if (adapter) await adapter.write(this.deps.port, set, set.records, set.order)
    const hash = hashRecord(merged)
    setLocalRecord(this.deps.state, item.path, item.recordId, hash)
    await this.blobs.putText(hash, canonical(merged))
    this.deps.state.pendingPush.push({
      peerId: item.peerId,
      kind: 'record',
      path: item.path,
      collection: item.path,
      id: item.recordId,
      resolved: true,
    })
    await this.conflicts.markResolved(id, 'custom', blockChoices ? { choices: blockChoices } : {})
    await this.pruneResolvedConflicts()
    await this.deps.saveState()
    if (this.deps.settings().autoReloadBill && set.reloadPlugin) {
      try {
        await this.deps.reloadPlugin(set.reloadPlugin)
      } catch {
        /* 插件可能没装 */
      }
    }
    this.deps.onStatus()
    if (!this.batchResolving) void this.syncPeer(item.peerId, false)
    })
  }

  /**
   * 撤回一次已处理的冲突：
   * 1. 本机内容恢复为处理前的「本地版本」（conflicts/<id>/local 原文；当前内容先进撤回栈）；
   * 2. 冲突条目从 resolved 改回 open（原三份内容保留，逐块选择清空），重新出现在待处理里；
   * 3. 撤掉 pendingPush 里这条路径的 resolved 标记；
   * 4. 不立即触发同步（等用户在新一轮里重新决定）。
   */
  async revertResolvedConflict(id: string): Promise<boolean> {
    return this.runLocalWrite(async () => {
    const item = this.conflicts.find(id)
    if (!item || item.status !== 'resolved') return false
    const now = this.clock.now()
    const localBytes = await this.conflicts.content(id, 'local')
    // 处理前的本地版本没留下来（被清理）却还记着本地 hash：不能把当前内容误当「本地已删除」删掉
    if (!localBytes && item.localHash) throw new Error('conflict-content-missing')
    if (item.kind === 'file') {
      const currentBytes = await this.readIfExists(item.path)
      const before = currentBytes ?? new Uint8Array()
      if (localBytes) {
        await this.undo.push({
          path: item.path,
          label: 'revert',
          before,
          after: localBytes,
          beforeExisted: currentBytes !== undefined,
        })
        await atomicWriteFile(this.deps.port, item.path, localBytes)
        setLocalFile(this.deps.state, item.path, { hash: sha256(localBytes), size: localBytes.length, mtime: Date.now() })
      } else {
        await this.undo.push({ path: item.path, label: 'revert', before, beforeExisted: currentBytes !== undefined })
        if (currentBytes !== undefined) {
          await this.trashFile(
            item.path,
            { ...(item.peerId ? { peerId: item.peerId } : {}), ...(item.peerName ? { peerName: item.peerName } : {}) },
            this.newVersionBatch('resolve'),
          )
        }
        setLocalFile(this.deps.state, item.path, null)
      }
      this.deps.state.pendingPush = this.deps.state.pendingPush.filter(
        (entry) => !(entry.resolved && entry.kind === 'file' && entry.path === item.path),
      )
      await this.conflicts.reopen(id, now)
      await this.deps.saveState()
      await this.ledger.append({
        at: now,
        peerId: item.peerId,
        peerName: item.peerName,
        action: 'resolve',
        path: item.path,
        result: 'info',
        detail: 'revert',
      })
      this.deps.onStatus()
      return true
    }

    if (!item.recordId) return false
    const set = this.dataSets.get(item.path) ?? (await this.discoverDataSet(item.path))
    if (!set) return false
    let record: JsonRecord | undefined
    if (localBytes) {
      try {
        record = JSON.parse(utf8Decode(localBytes)) as JsonRecord
      } catch {
        record = undefined
      }
    }
    if (record) {
      set.records.set(item.recordId, record)
      if (!set.order.includes(item.recordId)) set.order.push(item.recordId)
    } else {
      set.records.delete(item.recordId)
      set.order = set.order.filter((rid) => rid !== item.recordId)
    }
    const adapter = this.adapters.find((a) => set.key.startsWith(`${a.id}:`))
    if (adapter) await adapter.write(this.deps.port, set, set.records, set.order)
    const hash = record ? hashRecord(record) : null
    setLocalRecord(this.deps.state, item.path, item.recordId, hash)
    if (record && hash) await this.blobs.putText(hash, canonical(record))
    this.deps.state.pendingPush = this.deps.state.pendingPush.filter(
      (entry) =>
        !(entry.resolved && entry.kind === 'record' && entry.path === item.path && entry.id === item.recordId),
    )
    await this.conflicts.reopen(id, now)
    await this.deps.saveState()
    if (this.deps.settings().autoReloadBill && set.reloadPlugin) {
      try {
        await this.deps.reloadPlugin(set.reloadPlugin)
      } catch {
        /* 插件可能没装 */
      }
    }
    await this.ledger.append({
      at: now,
      peerId: item.peerId,
      peerName: item.peerName,
      action: 'resolve',
      path: `${item.path}#${item.recordId}`,
      result: 'info',
      detail: 'revert',
    })
    this.deps.onStatus()
    return true
    })
  }

  /**
   * 批量处理当前全部待处理冲突：统一按「保留本机」或「保留对方」逐条应用，快速清场。
   * 文件冲突按整份文件取舍；记录冲突把需要决定的字段全部选同一边（自动合并的其它字段保留合并结果）。
   * 返回成功处理的条数；单条失败不影响其余。
   */
  async resolveConflictsBatch(side: 'local' | 'remote'): Promise<number> {
    const open = this.conflicts.list().filter((item) => (item.status ?? 'open') === 'open')
    let done = 0
    // 批量解决进行中：单条解决不各自触发同步，收尾只调度一次同步，避免每条一次同步风暴/重入
    this.batchResolving = true
    try {
      for (const item of open) {
        try {
          if (item.kind === 'file') {
            await this.resolveFileConflict(item.id, side)
          } else {
            const choices: Record<string, 'local' | 'remote'> = {}
            for (const field of item.fields ?? []) choices[field] = side
            await this.resolveRecordConflict(item.id, choices, side)
          }
          done += 1
        } catch (error) {
          // 单条失败（含漂移拒绝）继续下一条；台账记稳定错误码，不写敏感内容。
          const code =
            error instanceof ConflictDriftError
              ? error.code
              : error instanceof Error && error.name
                ? error.name
                : 'unknown'
          this.deps.log?.(`resolve conflict ${item.id} failed: ${code}`)
          await this.ledger.append({
            at: this.clock.now(),
            peerId: item.peerId,
            peerName: item.peerName,
            action: 'resolve',
            path: item.path,
            result: 'fail',
            detail: `resolve-fail:${code}`,
          })
        }
      }
    } finally {
      this.batchResolving = false
    }
    if (done > 0) {
      this.deps.onStatus()
      void this.syncAll(false)
    }
    return done
  }

  async ignoreConflict(id: string): Promise<void> {
    const item = this.conflicts.find(id)
    if (item) {
      // 忽略记忆按位置/子路径持久生效：重载后同根因冲突不再冒泡
      await this.ignored.remember({
        kind: item.kind,
        path: item.path,
        ...(item.recordId ? { recordId: item.recordId } : {}),
        ...(item.subPath ? { subPath: item.subPath } : {}),
      })
    }
    // 关闭同源副本
    await this.conflicts.remove(id)
    await this.deps.saveState()
    this.deps.onStatus()
  }

  /** 待确认删除批次（持久化在 .store，重载仍在）。 */
  listDeletionBatches(): DeletionBatch[] {
    return this.deletionBatches.list()
  }

  /**
   * 保留：
   * - 远端批次：取消删除；对这些路径重置对端基线并排入重新推送，让对端恢复文件；批次关闭不再弹。
   * - 本机批次：不传播删除；把缺失路径从本地清单/各 peer 基线移除并安排从对端拉回（若对端有）；批次关闭。
   */
  async keepDeletionBatch(id: string, hubTransport?: PeerTransport): Promise<boolean> {
    return this.runLocalWrite(async () => {
    await this.deletionBatches.load()
    const batch = this.deletionBatches.find(id)
    if (!batch) return false
    const state = this.deps.state
    const batchPaths = new Set(batch.files.map((entry) => entry.path))
    if (batch.direction === 'remote') {
      const storagePeer = this.parseStoragePeerId(batch.peerId)
      const peerKnown =
        this.deps.settings().peers.some((peer) => peer.id === batch.peerId) ||
        (storagePeer !== null && (this.deps.settings().storages ?? []).some((item) => item.id === storagePeer.storageId))
      const isHubPeer = batch.peerId.startsWith('hub:')
      let hubRemote: Manifest | undefined
      if (hubTransport) {
        // H4：hub peer 的 keep 必须用 hub transport 重读当前清单并核对身份；失败/身份不符 fail-safe 保留批次。
        try {
          hubRemote = await hubTransport.state()
        } catch {
          this.deps.log(`keep deletion batch ${id}: hub state unavailable`)
          return false
        }
        if (hubRemote.protocol !== 1 || hubRemote.deviceId !== batch.peerId) {
          this.deps.log(`keep deletion batch ${id}: hub identity mismatch`)
          return false
        }
      } else if (isHubPeer) {
        this.deps.log(`keep deletion batch ${id}: hub transport required`)
        return false
      }
      const peerExists = peerKnown || hubRemote !== undefined

      const peerBase = state.peers[batch.peerId]
      for (const entry of batch.files) {
        const exists = await this.deps.port.exists(entry.path)
        if (!exists) continue
        const localMeta = state.files[entry.path]
        const localHash = localMeta && !localMeta.deleted ? localMeta.hash : ''
        if (hubRemote) {
          // 远端已不再删除（可能被别的新一代恢复/改过）：不强制 push 本地旧版本，不动基线，交给下一轮
          // 正常 plan 做 merge/冲突；若内容已相同则无需 pending。避免 keep 覆盖他人新内容。
          const remoteFile = hubRemote.files[entry.path]
          if (remoteFile && !remoteFile.deleted && remoteFile.hash !== localHash) continue
        }
        if (peerBase?.files) delete peerBase.files[entry.path]
        if (peerExists && state.files[entry.path] && !state.files[entry.path]!.deleted) {
          const remoteFile = hubRemote?.files[entry.path]
          if (remoteFile && !remoteFile.deleted && remoteFile.hash === localHash) continue
          const already = state.pendingPush.some(
            (pending) => pending.peerId === batch.peerId && pending.kind === 'file' && pending.path === entry.path,
          )
          if (!already) {
            state.pendingPush.push({
              peerId: batch.peerId,
              kind: 'file',
              path: entry.path,
              ...(hubRemote ? { resolved: true } : {}),
            })
          }
        }
      }
    } else {
      // R1（S6 review）：保留本机时，先清掉所有 peer 中指向本批路径的 file pendingPush；
      // 否则下次 flushPending 会把对端文件当删除推送，保留下来的文件反而在两端消失。
      state.pendingPush = state.pendingPush.filter(
        (pending) => !(pending.kind === 'file' && batchPaths.has(pending.path)),
      )
      for (const entry of batch.files) {
        const exists = await this.deps.port.exists(entry.path)
        if (exists) continue
        // 不写墓碑：移除本地条目/各对端基线，下次同步按「对端有、本地无基线」拉回；对端也删则自然相同不传播
        if (state.files[entry.path]) {
          delete state.files[entry.path]
          state.rev += 1
        }
        for (const peerBase of Object.values(state.peers)) {
          if (peerBase.files) delete peerBase.files[entry.path]
        }
      }
    }
    await this.deletionBatches.remove(id)
    await this.deps.saveState()
    this.deps.onStatus()
    return true
    })
  }

  /**
   * 确认删除：
   * - 远端批次：仅删除清单内且当前本地 hash 仍等于审批 hash 的文件（回收站+版本快照）；已变更者转冲突不删。
   * - 本机批次：对仍缺的路径建立墓碑（删除并同步），已恢复的跳过。
   */
  async confirmDeletionBatch(id: string, hubTransport?: PeerTransport): Promise<boolean> {
    return this.runLocalWrite(async () => {
      await this.deletionBatches.load()
      const batch = this.deletionBatches.find(id)
      if (!batch) return false
      const state = this.deps.state
      const settings = this.deps.settings()
      if (batch.direction === 'remote') {
        if (settings.deleteGuardPercent <= 0) {
          await this.deletionBatches.remove(id)
          this.deps.onStatus()
          return false
        }
        const peer = settings.peers.find((item) => item.id === batch.peerId)
        const storagePeer = this.parseStoragePeerId(batch.peerId)
        const storageCfg = storagePeer ? (settings.storages ?? []).find((item) => item.id === storagePeer.storageId) : undefined
        if (!peer && !(storagePeer && storageCfg) && !(hubTransport && batch.peerId.startsWith('hub:'))) {
          await this.deletionBatches.remove(id)
          this.deps.onStatus()
          return false
        }
        let remote: Manifest
        if (hubTransport && batch.peerId.startsWith('hub:')) {
          try {
            remote = await hubTransport.state()
          } catch {
            this.deps.log(`confirm deletion batch ${id}: hub state unavailable`)
            return false
          }
        } else if (batch.peerId.startsWith('hub:')) {
          this.deps.log(`confirm deletion batch ${id}: hub transport required`)
          return false
        } else {
          try {
            remote = peer
              ? await this.fetchRemoteStateForConfirm(peer)
              : await this.fetchStorageRemoteState(storagePeer!.deviceId, storageCfg!)
          } catch {
            this.deps.log(`confirm deletion batch ${id}: remote state unavailable`)
            return false
          }
        }
        if (remote.protocol !== 1) {
          this.deps.log(`confirm deletion batch ${id}: remote protocol mismatch`)
          return false
        }
        const expectedDeviceId = batch.peerId.startsWith('hub:') ? batch.peerId : (peer ? peer.id : storagePeer!.deviceId)
        if (remote.deviceId !== expectedDeviceId) {

          this.deps.log(`confirm deletion batch ${id}: remote identity mismatch`)
          return false
        }
        const base = state.peers[batch.peerId]?.files ?? {}

        const counted = this.remoteCountedDeletePaths(remote, base)
        const still = batch.files.filter((entry) => counted.has(entry.path))
        if (still.length === 0) {
          await this.deletionBatches.remove(id)
          this.deps.onStatus()
          return false
        }
        if (still.length !== batch.files.length) {
          const total = countUndeletedFiles(state.files)
          await this.deletionBatches.update({
            ...batch,
            files: still,
            count: still.length,
            total,
            percent: total > 0 ? Math.round((still.length / total) * 100) : 0,
          })
          this.deps.onStatus()
          return false
        }
        // R8：先完整预读，任何读失败都不进入删除/写状态阶段（批次保留可重试）；同一份字节用于 hash 校验+trash/快照。
        const snapshots = new Map<string, Uint8Array | undefined>()
        for (const entry of batch.files) {
          snapshots.set(entry.path, await this.readIfExists(entry.path))
        }
        for (const entry of batch.files) {
          const bytes = snapshots.get(entry.path)
          if (!bytes) {
            if (state.files[entry.path] && !state.files[entry.path]!.deleted) {
              setLocalFile(state, entry.path, null)
            }
            continue
          }
          const currentHash = sha256(bytes)
          if (currentHash === entry.hash) {
            await this.trashBytes(
              entry.path,
              bytes,
              { peerId: batch.peerId, peerName: batch.peerName },
              batch.id,
            )
            setLocalFile(state, entry.path, null)
            await this.ledger.append({
              at: Date.now(),
              peerId: batch.peerId,
              peerName: batch.peerName,
              action: 'delete-local',
              path: entry.path,
              result: 'ok',
            })
          } else if (!this.ignored.isIgnored({ kind: 'file', path: entry.path, subPath: entry.path }) && !this.hasOpenConflict('file', entry.path, batch.peerId)) {
            const baseBytes = await this.blobs.get(entry.hash)
            await this.conflicts.add(
              {
                kind: 'file',
                path: entry.path,
                subPath: entry.path,
                label: entry.path.slice(entry.path.lastIndexOf('/') + 1),
                reason: 'delete-modify',
                peerId: batch.peerId,
                peerName: batch.peerName,
                localHash: currentHash,
                remoteHash: '',
                baseHash: entry.hash,
                localSize: bytes.length,
                remoteSize: 0,
                localMtime: state.files[entry.path]?.mtime,
              },
              { base: baseBytes ?? undefined, local: bytes },
            )
            await this.ledger.append({
              at: Date.now(),
              peerId: batch.peerId,
              peerName: batch.peerName,
              action: 'conflict',
              path: entry.path,
              result: 'conflict',
            })
          }
        }
      } else {
        // 本地批次：先预检所有路径是否存在；存在性检查抛错同样中止且保留批次，不把错误当缺失写墓碑。
        const exists = new Map<string, boolean>()
        for (const entry of batch.files) {
          exists.set(entry.path, await this.deps.port.exists(entry.path))
        }
        for (const entry of batch.files) {
          if (exists.get(entry.path)) continue
          if (state.files[entry.path] && !state.files[entry.path]!.deleted) {
            setLocalFile(state, entry.path, null)
          }
        }
      }
      await this.deletionBatches.remove(id)
      await this.deps.saveState()
      this.deps.onStatus()
      return true
    })
  }

  private newUndoGroup(): string {
    return `undo-${this.clock.now().toString(36)}-${randomHex(4)}`
  }

  /** 应用一条撤销记录（不保存/不广播，由调用方统一收尾）：不存在路径回滚为删除并传播删除，存在路径写回 before（含空文件）。 */
  private async applyUndoEntry(entry: UndoEntry): Promise<void> {
    const before = this.undo.beforeBytes(entry)
    if (entry.beforeExisted === false) {
      if (await this.deps.port.exists(entry.path)) await this.deps.port.remove(entry.path)
      setLocalFile(this.deps.state, entry.path, null)
    } else {
      await atomicWriteFile(this.deps.port, entry.path, before)
      setLocalFile(this.deps.state, entry.path, {
        hash: sha256(before),
        size: before.length,
        mtime: Date.now(),
      })
    }
    for (const peer of this.deps.settings().peers) {
      const exists = this.deps.state.pendingPush.some(
        (item) => item.peerId === peer.id && item.kind === 'file' && item.path === entry.path,
      )
      if (!exists) this.deps.state.pendingPush.push({ peerId: peer.id, kind: 'file', path: entry.path })
    }
    await this.deps.store.remove(`undo/${entry.id}.json`)
  }

  async undoEntry(id: string): Promise<boolean> {
    return this.runLocalWrite(async () => {
      const entry = await this.undo.get(id)
      if (!entry) return false
      await this.applyUndoEntry(entry)
      await this.deps.saveState()
      this.deps.onStatus()
      void this.syncAll(false)
      return true
    })
  }

  /** 撤销最近一次恢复组（同 groupId 的全部项）；旧条目无 groupId 时按单条独立回滚。统一一次保存/同步。 */
  async undoLatest(): Promise<{ ok: boolean; count: number; paths: string[] }> {
    return this.runLocalWrite(async () => {
      const entries = await this.undo.list()
      const first = entries[0]
      if (!first) return { ok: false, count: 0, paths: [] }
      const key = first.groupId ?? first.id
      const group = entries.filter((entry) => (entry.groupId ?? entry.id) === key)
      const paths: string[] = []
      for (const entry of group) {
        await this.applyUndoEntry(entry)
        if (!paths.includes(entry.path)) paths.push(entry.path)
      }
      await this.deps.saveState()
      this.deps.onStatus()
      void this.syncAll(false)
      return { ok: true, count: group.length, paths }
    })
  }

  // ───────────────────────────── 服务端入口 ─────────────────────────────

  fileVersions(path: string): VersionEntry[] {
    const clean = normalizeVaultPath(path)
    return clean ? this.versions.list(clean) : []
  }

  /** 全部路径的历史版本（恢复中心按来源设备+批次分组）。 */
  allVersions(): VersionEntry[] {
    return this.versions.list()
  }

  versionUsage(): { count: number; bytes: number } {
    return this.versions.usage()
  }

  /** 只读预览：缺失 blob 返回 missing，不抛错；二进制仅元数据。 */
  async previewVersion(hash: string): Promise<VersionPreview> {
    const bytes = await this.blobs.get(hash)
    return previewVersionContent(bytes)
  }

  /** 解析落败信封 blob；非信封（普通文件版本）返回 null，走原文件恢复链路。 */
  private parseLoserEnvelope(bytes: Uint8Array): LoserEnvelope | null {
    try {
      const parsed = JSON.parse(utf8Decode(bytes)) as Record<string, unknown>
      if (!parsed || parsed.kind !== 'lww-loser') return null
      if (typeof parsed.collection !== 'string' || !parsed.collection) return null
      if (typeof parsed.recordId !== 'string' || !parsed.recordId) return null
      if (typeof parsed.winner !== 'string' || (parsed.winner !== 'local' && parsed.winner !== 'remote')) return null
      return parsed as unknown as LoserEnvelope
    } catch {
      return null
    }
  }

  /** 数组条目身份段匹配：`[id:<field>:<value>]` 与对象身份字段对齐；索引段不参与回写定位。 */
  private loserIdentityMatches(item: unknown, segment: string): boolean {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false
    const record = item as Record<string, unknown>
    const key = segment.startsWith('[') && segment.endsWith(']') ? segment.slice(1, -1) : segment
    if (!key.startsWith('id:')) return false
    const rest = key.slice(3)
    const colon = rest.indexOf(':')
    if (colon < 0) return false
    const field = rest.slice(0, colon)
    const expected = rest.slice(colon + 1)
    return String(record[field]) === expected
  }

  /** 按文档子路径（点分 + `[id:...]` 条目段）把落败值写回记录；路径落空不改动。 */
  private setLoserField(root: JsonRecord, field: string, value: unknown): void {
    const segments = parseDocPath(field)
    if (segments.length === 0) return
    let cur: unknown = root
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!
      if (seg.startsWith('[')) {
        if (!Array.isArray(cur)) return
        const next = (cur as unknown[]).find((item: unknown) => this.loserIdentityMatches(item, seg))
        if (typeof next !== 'object' || next === null || Array.isArray(next)) return
        cur = next
      } else {
        if (typeof cur !== 'object' || cur === null || Array.isArray(cur)) return
        cur = (cur as Record<string, unknown>)[seg]
      }
    }
    const last = segments[segments.length - 1]!
    if (last.startsWith('[')) {
      if (!Array.isArray(cur)) return
      const index = cur.findIndex((item) => this.loserIdentityMatches(item, last))
      if (index < 0) return
      if (value === undefined) cur.splice(index, 1)
      else cur[index] = value
      return
    }
    if (typeof cur !== 'object' || cur === null || Array.isArray(cur)) return
    if (value === undefined) delete (cur as Record<string, unknown>)[last]
    else (cur as Record<string, unknown>)[last] = value
  }

  /**
   * §19 落败值记录级恢复：找到集合与原记录，把落败侧字段写回原数据文件，
   * 绝不创建 `<path>#<recordId>` 文件、绝不把 `#` 路径排入文件推送；
   * 集合/记录不可用时抛 `lww-loser-unrecoverable`，不写任何文件。
   */
  private async restoreLoserEnvelope(
    envelope: LoserEnvelope,
    batchId: string,
    undoGroupId: string,
  ): Promise<string> {
    let set = this.dataSets.get(envelope.collection)
    if (!set) set = await this.discoverDataSet(envelope.collection)
    if (!set) throw new Error('lww-loser-unrecoverable')
    const current = set.records.get(envelope.recordId)
    if (!current || typeof current !== 'object') throw new Error('lww-loser-unrecoverable')

    // 落败值 = 未被保留的另一侧；winner=local 保留本机，恢复 remote，反之亦然。
    const restoreValue = envelope.winner === 'local' ? envelope.remote : envelope.local
    if (restoreValue === undefined) throw new Error('lww-loser-unrecoverable')

    // 恢复前快照当前数据文件（before），标识用真实数据文件路径，不写 `#` 版本项。
    const currentBytes = await this.readIfExists(set.path)
    if (currentBytes && currentBytes.length > 0) {
      await this.snapshotFile(set.path, currentBytes, 'snapshot', { batchId, role: 'before' })
    }

    const restored = JSON.parse(JSON.stringify(current)) as JsonRecord
    if (envelope.field) {
      this.setLoserField(restored, envelope.field, restoreValue)
    } else {
      const fallback = JSON.parse(JSON.stringify(restoreValue)) as JsonRecord
      Object.assign(restored, fallback)
    }

    set.records.set(envelope.recordId, restored)
    if (!set.order.includes(envelope.recordId)) set.order.push(envelope.recordId)

    const adapter = this.adapters.find((item) => set.key.startsWith(`${item.id}:`))
    if (adapter) await adapter.write(this.deps.port, set, set.records, set.order)

    const restoredBytes = await this.readIfExists(set.path)
    const restoredHash = hashRecord(restored)
    setLocalRecord(this.deps.state, envelope.collection, envelope.recordId, restoredHash)
    await this.blobs.putText(restoredHash, canonical(restored))

    // after 快照同样落在真实数据文件路径；不记 `#` 路径版本项。
    const now = this.clock.now()
    if (restoredBytes && restoredBytes.length > 0) {
      await this.snapshotFile(set.path, restoredBytes, 'snapshot', { batchId, role: 'after' })
    }

    // 记录级推送给各 peer：复用 record pendingPush，不走文件级 queuePushForAllPeers。
    for (const peer of this.deps.settings().peers) {
      const exists = this.deps.state.pendingPush.some(
        (pending) =>
          pending.peerId === peer.id &&
          pending.kind === 'record' &&
          pending.collection === envelope.collection &&
          pending.id === envelope.recordId,
      )
      if (!exists) {
        this.deps.state.pendingPush.push({
          peerId: peer.id,
          kind: 'record',
          path: set.path,
          collection: envelope.collection,
          id: envelope.recordId,
          resolved: true,
        })
      }
    }

    await this.undo.push({
      path: set.path,
      label: 'restore-lww-loser',
      before: currentBytes ?? new Uint8Array(),
      after: restoredBytes ?? undefined,
      beforeExisted: currentBytes !== undefined,
      groupId: undoGroupId,
      at: now,
    })
    await this.ledger.append({
      at: now,
      peerId: this.deps.state.deviceId,
      peerName: this.deps.settings().deviceName,
      action: 'resolve',
      path: `${envelope.collection}#${envelope.recordId}`,
      result: 'ok',
      detail: `lww-loser-restore ${envelope.field || 'record'} winner=${envelope.winner}`,
    })
    return set.path
  }

  /** 恢复单项（不保存/不广播）：读当前内容区分不存在与读失败，先留 before 快照，写入结果标 after，并记录 Undo。 */
  private async restoreOne(path: string, hash: string, batchId: string, undoGroupId: string): Promise<string> {
    const bytes = await this.blobs.get(hash)
    if (!bytes) throw new Error('version-missing')
    // LWW 落败信封：走记录级字段恢复，不落 `#` 文件、不扩散 `#` 路径。
    const loser = this.parseLoserEnvelope(bytes)
    if (loser) return this.restoreLoserEnvelope(loser, batchId, undoGroupId)

    const clean = normalizeVaultPath(path)
    if (!clean) throw new Error('bad-path')
    if (shouldIgnore(clean, this.ignoreOptions())) {
      throw new Error('path-not-syncable')
    }
    // L1：readIfExists 区分不存在与读失败；读失败在写目标/建 Undo 之前抛出
    const current = await this.readIfExists(clean)
    const currentExisted = current !== undefined
    if (current && current.length > 0) {
      await this.snapshotFile(clean, current, 'snapshot', { batchId, role: 'before' })
    }
    await atomicWriteFile(this.deps.port, clean, bytes)
    await this.blobs.put(hash, bytes)
    const now = this.clock.now()
    await this.versions.record({
      path: clean,
      hash,
      size: bytes.length,
      mtime: now,
      at: now,
      source: 'snapshot',
      batchId,
      role: 'after',
    })
    setLocalFile(this.deps.state, clean, { hash, size: bytes.length, mtime: now })
    this.queuePushForAllPeers(clean)
    await this.undo.push({
      path: clean,
      label: 'restore-version',
      before: current ?? new Uint8Array(),
      after: bytes,
      beforeExisted: currentExisted,
      groupId: undoGroupId,
      at: now,
    })
    this.noteChange('modify', clean)
    return clean
  }

  /** 去重恢复目标：同一路径重复出现时按版本元数据（after 优先/at 新/同 at 后记录）选最终态，绝不旧覆盖新。 */
  private dedupeRestoreItems(items: Array<{ path: string; hash: string }>): Array<{ path: string; hash: string }> {
    const rank = (item: { path: string; hash: string }, inputIndex: number): { at: number; after: boolean; order: number } => {
      const clean = normalizeVaultPath(item.path)
      const versions = clean ? this.versions.list(clean) : []
      let best: { at: number; after: boolean; order: number } | undefined
      versions.forEach((version, index) => {
        if (version.hash !== item.hash) return
        const candidate = { at: version.at, after: version.role === 'after', order: index }
        if (
          !best ||
          (candidate.after !== best.after
            ? candidate.after
            : candidate.at !== best.at
              ? candidate.at > best.at
              : candidate.order > best.order)
        ) {
          best = candidate
        }
      })
      return best ?? { at: Number.NEGATIVE_INFINITY, after: false, order: inputIndex }
    }
    const chosen = new Map<string, { index: number; rank: { at: number; after: boolean; order: number } }>()
    items.forEach((item, index) => {
      const candidate = rank(item, index)
      const previous = chosen.get(item.path)
      if (
        !previous ||
        (candidate.after !== previous.rank.after
          ? candidate.after
          : candidate.at !== previous.rank.at
            ? candidate.at > previous.rank.at
            : candidate.order > previous.rank.order)
      ) {
        chosen.set(item.path, { index, rank: candidate })
      }
    })
    const chosenIndexes = new Set([...chosen.values()].map((item) => item.index))
    return items.filter((_, index) => chosenIndexes.has(index))
  }

  /** 从历史版本恢复：单项恢复后统一保存/刷新/同步一次；blob 缺失报 version-missing 不删当前。 */
  async restoreVersion(path: string, hash: string, batchId?: string): Promise<void> {
    return this.runLocalWrite(async () => {
      await this.restoreOne(path, hash, batchId ?? this.newVersionBatch('restore'), this.newUndoGroup())
      await this.deps.saveState()
      this.deps.onStatus()
      void this.syncAll(false)
    })
  }

  /** 同批「全部恢复」：按路径去重结果态、逐项报告，全部完成后统一保存/刷新/只触发一次同步。 */
  async restoreVersions(
    items: Array<{ path: string; hash: string }>,
  ): Promise<Array<{ path: string; hash: string; ok: boolean; error?: string }>> {
    if (items.length === 0) return []
    return this.runLocalWrite(async () => {
      await this.versions.load()
      const planned = this.dedupeRestoreItems(items)
      if (planned.length === 0) return []
      const batchId = planned.length > 1 ? this.newVersionBatch('restore-batch') : undefined
      const undoGroupId = this.newUndoGroup()
      const reports: Array<{ path: string; hash: string; ok: boolean; error?: string }> = []
      let succeeded = 0
      for (const item of planned) {
        try {
          const clean = await this.restoreOne(item.path, item.hash, batchId ?? this.newVersionBatch('restore'), undoGroupId)
          reports.push({ path: clean, hash: item.hash, ok: true })
          succeeded += 1
        } catch (error) {
          reports.push({
            path: item.path,
            hash: item.hash,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      if (succeeded > 0) {
        await this.deps.saveState()
        this.deps.onStatus()
        void this.syncAll(false)
      }
      return reports
    })
  }

  private async runInboundWrite<T>(work: () => Promise<T>): Promise<T> {
    if (!this.localWrite.tryEnterInbound()) throw new Error('busy')
    try {
      return await work()
    } finally {
      this.localWrite.leave('inbound')
    }
  }

  async applyIncomingFile(path: string, bytes: Uint8Array, peerId?: string): Promise<void> {
    return this.runInboundWrite(() => this.writeIncomingFile(path, bytes, peerId))
  }

  private async writeIncomingFile(path: string, bytes: Uint8Array, peerId?: string): Promise<void> {
    const clean = normalizeVaultPath(path)
    if (!clean) throw new Error('bad-path')
    if (shouldIgnore(clean, this.ignoreOptions())) {
      throw new Error('path-not-syncable')
    }
    const meta = { ...this.peerVersionMeta(peerId), batchId: this.newVersionBatch('incoming') }
    const old = await this.readIfExists(clean)
    if (old && old.length > 0) {
      const oldHash = sha256(old)
      await this.blobs.put(oldHash, old)
      await this.snapshotFile(clean, old, 'pull', { ...meta, role: 'before' })
    }
    await atomicWriteFile(this.deps.port, clean, bytes)
    const hash = sha256(bytes)
    await this.blobs.put(hash, bytes)
    await this.snapshotFile(clean, bytes, 'pull', { ...meta, role: 'after' })
    setLocalFile(this.deps.state, clean, { hash, size: bytes.length, mtime: Date.now() })
    await this.rememberText(clean, bytes)
    await this.deps.saveState()
  }

  async applyIncomingDelete(path: string, peerId?: string): Promise<void> {
    return this.runInboundWrite(() => this.deleteIncomingFile(path, peerId))
  }

  private async deleteIncomingFile(path: string, peerId?: string): Promise<void> {
    const clean = normalizeVaultPath(path)
    if (!clean) throw new Error('bad-path')
    if (shouldIgnore(clean, this.ignoreOptions())) {
      throw new Error('path-not-syncable')
    }
    await this.trashFile(clean, this.peerVersionMeta(peerId), this.newVersionBatch('delete'))
    setLocalFile(this.deps.state, clean, null)
    await this.deps.saveState()
  }

  incomingData(collection: string, ids: string[]): Record<string, unknown> {
    const set = this.dataSets.get(collection)
    const out: Record<string, unknown> = {}
    for (const id of ids) out[id] = set?.records.get(id) ?? null
    return out
  }

  async applyIncomingData(
    collection: string,
    entries: Array<{ id: string; record: unknown }>,
  ): Promise<void> {
    return this.runInboundWrite(() => this.writeIncomingData(collection, entries))
  }

  private async writeIncomingData(
    collection: string,
    entries: Array<{ id: string; record: unknown }>,
  ): Promise<void> {
    // 插件分开关关着：对端推送的数据安静忽略（不报错打断对端同步，本机也不落盘）
    const pluginId = collectionPluginId(collection)
    if (pluginId && !isPluginDataSyncEnabled(this.deps.settings(), pluginId)) return
    let set = this.dataSets.get(collection)
    if (!set) {
      // 对面把整份账本删了，后来又在冲突里选择保留本地记录：按原来的路径重建文件。
      set = await this.discoverDataSet(collection)
      if (!set) throw new Error('collection-unknown')
    }
    for (const entry of entries) {
      if (entry.record && typeof entry.record === 'object') {
        set.records.set(entry.id, entry.record as JsonRecord)
        if (!set.order.includes(entry.id)) set.order.push(entry.id)
      } else {
        set.records.delete(entry.id)
        set.order = set.order.filter((id) => id !== entry.id)
      }
    }
    const adapter = this.adapters.find((a) => set.key.startsWith(`${a.id}:`))
    if (adapter) await adapter.write(this.deps.port, set, set.records, set.order)
    for (const entry of entries) {
      setLocalRecord(this.deps.state, collection, entry.id, entry.record ? hashRecord(entry.record) : null)
    }
    await this.rescanCollection(collection)
    await this.deps.saveState()
    if (this.deps.settings().autoReloadBill && set.reloadPlugin) {
      try {
        await this.deps.reloadPlugin(set.reloadPlugin)
      } catch {
        /* 没装就跳过 */
      }
    }
  }

  async ledgerTail(limit = 100): Promise<LedgerEntry[]> {
    return this.ledger.tail(limit)
  }

  async listTrash(): Promise<Array<{ name: string; path: string; size: number; at: number }>> {
    const names = await this.deps.store.list('trash')
    const out: Array<{ name: string; path: string; size: number; at: number }> = []
    for (const name of names.sort().reverse()) {
      const rest = name.slice('trash/'.length)
      const slash = rest.indexOf('/')
      if (slash < 0) continue
      const original = rest.slice(slash + 1)
      const meta = await this.deps.port.stat(this.deps.store.pathOf(name))
      out.push({ name, path: original, size: meta?.size ?? 0, at: meta?.mtime ?? 0 })
    }
    return out
  }

  async restoreTrash(name: string): Promise<string | null> {
    return this.runLocalWrite(async () => {
      const bytes = await this.deps.store.readBinary(name)
      if (!bytes) return null
      const rest = name.slice('trash/'.length)
      const slash = rest.indexOf('/')
      if (slash < 0) return null
      const path = normalizeVaultPath(rest.slice(slash + 1))
      if (!path) return null
      const restoreBatchId = this.newVersionBatch('restore-trash')
      const current = await this.readIfExists(path)
      const currentExisted = current !== undefined
      const now = this.clock.now()
      if (current && current.length > 0) {
        await this.snapshotFile(path, current, 'snapshot', { batchId: restoreBatchId, role: 'before' })
      }
      await this.deps.port.mkdir(parentDir(path))
      await atomicWriteFile(this.deps.port, path, bytes)
      const hash = sha256(bytes)
      await this.blobs.put(hash, bytes)
      await this.versions.record({
        path,
        hash,
        size: bytes.length,
        mtime: now,
        at: now,
        source: 'snapshot',
        batchId: restoreBatchId,
        role: 'after',
      })
      setLocalFile(this.deps.state, path, { hash, size: bytes.length, mtime: now })
      await this.rememberText(path, bytes)
      this.queuePushForAllPeers(path)
      await this.undo.push({
        path,
        label: 'restore-trash',
        before: current ?? new Uint8Array(),
        after: bytes,
        beforeExisted: currentExisted,
        groupId: this.newUndoGroup(),
        at: now,
      })
      await this.deps.saveState()
      await this.deps.store.remove(name)
      await this.ledger.append({
        at: Date.now(),
        peerId: '',
        peerName: '',
        action: 'push',
        path,
        result: 'ok',
        bytes: bytes.length,
        detail: 'restore',
      })
      this.deps.onStatus()
      void this.syncAll(false)
      return path
    })
  }

  async clearTrash(): Promise<number> {
    const names = await this.deps.store.list('trash')
    for (const name of names) await this.deps.store.remove(name)
    return names.length
  }

  async clearLedger(): Promise<void> {
    await this.ledger.clear()
  }

  conflictsFor(): number {
    return this.conflicts.openCount()
  }

  /** 供服务端 commit：把对面报来的「已一致」写进基线 */
  async recordPeerCommit(peerId: string, files: Record<string, string>, data: Record<string, Record<string, string>>, dataDeleted: Record<string, Record<string, number>>): Promise<void> {
    return this.runInboundWrite(() => this.writePeerCommit(peerId, files, data, dataDeleted))
  }

  private async writePeerCommit(peerId: string, files: Record<string, string>, data: Record<string, Record<string, string>>, dataDeleted: Record<string, Record<string, number>>): Promise<void> {
    const merged = mergeAgreement(this.deps.state.peers[peerId], files, data, dataDeleted)
    setPeerBase(
      this.deps.state,
      peerId,
      this.deps.state.peers[peerId]?.name ?? peerId,
      merged.files,
      merged.data,
      merged.dataDeleted,
      Date.now(),
    )
    const peer = this.deps.settings().peers.find((item) => item.id === peerId)
    if (peer) {
      const now = Date.now()
      peer.lastSyncAt = now
      // 入站提交也是成功同步：服务端/等待方要立即刷新在线状态，不能等重载时靠 lastSyncAt 迁移
      peer.lastSeenAt = now
      recordPeerDiagnosis(peer, { ok: true, code: 'ok', at: now })
      await this.deps.saveSettings()
    }
    await this.deps.saveState()
  }

  /** 新设备首同步：把题设为「空基线」的旧墓碑清掉，避免一上来就复活/删除 */
  resetPeerBase(peerId: string): void {
    delete this.deps.state.peers[peerId]
  }

  emptyStateFor(deviceId: string): SyncState {
    return emptyState(deviceId)
  }
}
