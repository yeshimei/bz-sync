/**
 * 直连存储的空间层：在 RemoteStore 之上做
 * - 路径布局：`<用户前缀>/bz-sync/v1/<spaceId>/{blobs,devices/<id>/manifests}`；
 * - 设备 manifest 选择（按 rev 降序逐代调用 T1 selectManifest，坏代回退/告警）、observed 回滚保护；
 * - blob 加解密（T1 sealBlob/openBlob）+ 明文 SHA-256 校验；
 * - 本机 manifest 发布：先全部被引用 blob 再 manifest（唯一提交点），内容不变不发布，rev 单调，
 *   克隆（本机无发布记录/发布记录对不上前缀现状）自动换 storageDeviceId，manifestKeep 裁剪只删自己的旧 manifest；
 * - 每空间本机状态（`.store/storages.json`）的读写与损坏安全处理。
 * 不做：远端 GC、历史版本 UI、S3 目录、跨设备锁。
 */
import { randomHex } from '../core/crypto'
import { sha256 } from '../core/hash'
import { concatBytes, utf8Decode, utf8Encode } from '../core/bytes'
import type { Manifest, Platform } from '../core/types'
import type { PluginStore } from './storage'
import { isValidStorageConfigId } from '../core/settings'
import type { RemoteObjectMeta, RemoteStore } from './remote-store'
import {
  blobIdFor,
  isBlobId,
  isValidSpaceId,
  openBlob,
  openBlobIndex,
  openBlobPart,
  parseSpaceCode,
  sealBlob,
  sealBlobIndex,
  sealBlobPart,
  SPACE_KEY_BYTES,
  type EnvelopeCompression,
} from './storage-crypto'
import {
  isStorageDeviceId,
  parseManifestName,
  selectManifest,
  sealManifest,
  spaceObjectRoot,
  type ManifestCandidate,
  type ManifestWarning,
  type StorageManifestPayload,
} from './storage-manifest'
import { summarizeDevices, type ManifestUsage } from './storage-usage'
import {
  collectReferencedBlobIds,
  listingGcProtected,
  planGcBlobs,
  runGcDeletes,
  type GcResult,
} from './storage-gc'
import {
  assembleChunks,
  buildChunkIndex,
  chunkPlaintext,
  parseChunkIndex,
  planPartResume,
  rangeToChunks,
  DEFAULT_CHUNK_BYTES,
  SEGMENT_THRESHOLD_BYTES,
  type ParsedChunkIndex,
} from './storage-chunk'
import { mapLimit } from './storage-concurrency'

export type StorageSpaceErrorCode =
  | 'blob-missing'
  | 'blob-id-missing'
  | 'blob-id-mismatch'
  | 'blob-source-missing'
  | 'blob-source-mismatch'
  | 'blob-hash-mismatch'
  | 'hash-mismatch'
  | 'remote-file-missing'
  | 'record-invalid'
  | 'space-not-configured'
  | 'storage-state-invalid'
  | 'unsupported-kind'
  | 'raw-http-unavailable'
  | 'storage-missing'
  | 'bad-config'
  | 's3-bucket-missing'
  | 's3-credentials-missing'
  | 'manifest-conflict'
  | 'quota-unavailable'

export class StorageSpaceError extends Error {
  readonly code: StorageSpaceErrorCode

  constructor(code: StorageSpaceErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'StorageSpaceError'
    this.code = code
  }
}

/** 把任意异常归一成安全短码（供台账/设置 lastError 使用；不含凭据/内容/长文本）。 */
export function storageErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(code)) return code
  }
  if (error instanceof Error) {
    const message = error.message.trim().toLowerCase()
    if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(message)) return message
  }
  return 'storage-error'
}

// ───────────────────────────── 本机状态（.store/storages.json） ─────────────────────────────

export interface StorageLocalDeviceState {
  spaceId: string
  /** 每设备每空间独立的存储身份（16 hex），不是 LAN 的 state.deviceId */
  deviceId: string
  lastRev: number
  /** 上次自己发布的 manifest 文件名 */
  lastHead: string
  /** 上次发布内容的稳定哈希（不含 rev/prev/publishedAt/blobIds） */
  lastContentHash: string
  /** 已确认建好的目录 key（避免每次同步重复 MKCOL） */
  dirsCreated: string[]
  /** 已确认传到远端的 blobId（HMAC 地址） */
  blobsSeen: string[]
  /** 见过的每台设备最高 rev（回滚检测） */
  observed: Record<string, number>
  /** 明文 SHA-256 → HMAC blobId（发布与读取映射；manifest.blobIds 的本地缓存） */
  blobIds: Record<string, string>
}

export interface StoragesLocalFile {
  version: 1
  remotes: Record<string, StorageLocalDeviceState>
}

const HEX64_RE = /^[0-9a-f]{64}$/

export function emptyStoragesLocal(): StoragesLocalFile {
  return { version: 1, remotes: {} }
}

export function newStorageDeviceState(spaceId: string): StorageLocalDeviceState {
  return {
    spaceId,
    deviceId: randomHex(8),
    lastRev: 0,
    lastHead: '',
    lastContentHash: '',
    dirsCreated: [],
    blobsSeen: [],
    observed: {},
    blobIds: {},
  }
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 旧/损坏的本地状态安全处理：不抛异常，坏字段回退默认值；spaceId 非法的条目丢弃。 */
export function sanitizeStoragesLocal(raw: unknown): StoragesLocalFile {
  const out = emptyStoragesLocal()
  if (!isPlain(raw) || !isPlain(raw.remotes)) return out
  for (const [configId, value] of Object.entries(raw.remotes)) {
    // 只接受合法且非保留键的配置 id（旧数据里的 __proto__/constructor 等直接丢弃，绝不落到 remotes 原型上）
    if (!isValidStorageConfigId(configId) || !isPlain(value)) continue
    if (!isValidSpaceId(value.spaceId)) continue
    const spaceId = value.spaceId
    const state = newStorageDeviceState(spaceId)
    if (isStorageDeviceId(value.deviceId)) state.deviceId = value.deviceId
    const lastRev =
      typeof value.lastRev === 'number' && Number.isSafeInteger(value.lastRev) && value.lastRev >= 0 ? value.lastRev : 0
    const lastHead =
      typeof value.lastHead === 'string' && value.lastHead !== '' && parseManifestName(value.lastHead) !== null
        ? value.lastHead
        : ''
    if (lastRev > 0) {
      // lastHead 为空但 lastRev>0 = "接受自身回滚后待重发"状态（保留 lastRev 让新代 rev 更大，不因重载丢状态/换身份）
      state.lastRev = lastRev
      state.lastHead = lastHead
      state.lastContentHash =
        lastHead !== '' && typeof value.lastContentHash === 'string' && HEX64_RE.test(value.lastContentHash)
          ? value.lastContentHash
          : ''
    }
    if (Array.isArray(value.dirsCreated)) {
      state.dirsCreated = [...new Set(value.dirsCreated.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 512))]
    }
    if (Array.isArray(value.blobsSeen)) {
      state.blobsSeen = [...new Set(value.blobsSeen.filter((item): item is string => typeof item === 'string' && isBlobId(item)))]
    }
    if (isPlain(value.observed)) {
      for (const [deviceId, rev] of Object.entries(value.observed)) {
        if (isStorageDeviceId(deviceId) && typeof rev === 'number' && Number.isSafeInteger(rev) && rev > 0) {
          state.observed[deviceId] = rev
        }
      }
    }
    if (isPlain(value.blobIds)) {
      for (const [hash, blobId] of Object.entries(value.blobIds)) {
        if (HEX64_RE.test(hash) && typeof blobId === 'string' && isBlobId(blobId)) state.blobIds[hash] = blobId
      }
    }
    // 用 defineProperty 而不是赋值：即使将来 id 规则放宽，也不会触发 __proto__ setter
    Object.defineProperty(out.remotes, configId, { value: state, enumerable: true, writable: true, configurable: true })
  }
  return out
}

export class StorageStateStore {
  constructor(private readonly store: PluginStore) {}

  async load(): Promise<StoragesLocalFile> {
    let raw: unknown = null
    try {
      raw = await this.store.readJson<unknown>('storages.json', null)
    } catch {
      raw = null
    }
    return sanitizeStoragesLocal(raw)
  }

  async save(file: StoragesLocalFile): Promise<void> {
    await this.store.writeJsonAtomic('storages.json', file)
  }
}

// ───────────────────────────── 空间 ─────────────────────────────

export interface StorageSpaceOptions {
  store: RemoteStore
  configId: string
  /** 空间码 `BZS1.<spaceId>.<spaceKey>`；非法抛 StorageCryptoError('space-code-invalid') */
  spaceCode: string
  /** 用户前缀（已由 settings 归一；这里仍做去首尾斜杠） */
  prefix?: string
  /** 本机状态对象（由调用方持有并持久化；本类原地修改） */
  local: StorageLocalDeviceState
  saveLocal: () => Promise<void>
  now?: () => number
  manifestKeep?: number
  /** blob 信封压缩算法；缺省 'none'（旧 BZSB1 兼容）。条目 12。 */
  compression?: EnvelopeCompression
  /** GC 年轻对象保护窗口（毫秒）；缺省 5 分钟。条目 8。 */
  gcGraceMs?: number
  /** 分块明文字节数（条目 10）；缺省 DEFAULT_CHUNK_BYTES，测试可调小 */
  chunkBytes?: number
  /** 超过该明文字节数才走分块布局；缺省 SEGMENT_THRESHOLD_BYTES，测试可调小 */
  segmentThresholdBytes?: number
  /** 出站 blob 上传受控并发（条目 11）；缺省 4，上限 16 */
  blobConcurrency?: number
  /** 条件写降级告警回调：store 不支持条件写、或上一代 manifest 缺 ETag 无法 If-Match 时触发；
   *  每空间实例最多一次，reason 为安全短码（不含凭据/内容）。缺省回落 console.warn 短码。 */
  onConditionalFallback?: (reason: string) => void
  /** manifest 条件写冲突当轮有界重试次数；缺省 3（首次 + 2 次重读重试），上限 10 */
  manifestConflictRetries?: number
}

export interface StorageDeviceHead {
  deviceId: string
  deviceName: string
  platform: Platform
  rev: number
  /** 完整对象 key（含用户前缀） */
  headKey: string
  headName: string
  manifest: StorageManifestPayload
  warnings: ManifestWarning[]
}

export interface StorageDeviceListing {
  devices: StorageDeviceHead[]
  warnings: ManifestWarning[]
  blocked: Array<{ deviceId: string; deviceName: string; rev: number; observedRev: number }>
}

export interface PublishResult {
  published: boolean
  rev: number
  name: string
  uploaded: number
}

/** 发布过程的进度 / 取消钩子（可选）：每上传一个 blob 前检查是否停止，成功后回报密文字节数 */
export interface PublishOwnHooks {
  shouldStop?: () => boolean
  onUpload?: (bytes: number) => void
}

const MANIFEST_TAIL_RE = /^([0-9a-f]{16})\/manifests\/(m-\d{12}-[0-9a-f]{8}\.json)$/
/** 分块密文对象名：`part-000000`（序号零填充 6 位，字典序与序号一致） */
const PART_KEY_RE = /^part-(\d{6,})$/
/** 单对象信封分段 Range 拉取段大小：1 MiB（超大对象优先分段 Range 拼接，失败回退整读） */
const RANGE_SEGMENT_BYTES = 1024 * 1024
const DEFAULT_MANIFEST_CONFLICT_RETRIES = 3

/** 稳定序列化（对象 key 排序）——用于"内容没变不发布"的哈希。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

function contentHashFor(deviceId: string, manifest: Manifest): string {
  return sha256(
    utf8Encode(
      stableStringify({
        protocol: 1,
        deviceId,
        deviceName: manifest.deviceName,
        platform: manifest.platform,
        hasServer: manifest.hasServer,
        files: manifest.files,
        data: manifest.data,
        dataDeleted: manifest.dataDeleted,
      }),
    ),
  )
}

export class StorageSpace {
  readonly store: RemoteStore
  readonly configId: string
  readonly spaceId: string
  readonly spaceKey: Uint8Array
  readonly prefix: string
  /** 空间根 key：`<prefix>/bz-sync/v1/<spaceId>`（无首尾斜杠） */
  readonly root: string
  readonly local: StorageLocalDeviceState
  private readonly saveLocal: () => Promise<void>
  private readonly now: () => number
  private readonly manifestKeep: number
  private readonly compression: EnvelopeCompression
  private readonly gcGraceMs: number
  private readonly chunkBytes: number
  private readonly segmentThreshold: number
  private readonly blobConcurrency: number
  private readonly onConditionalFallback?: (reason: string) => void
  private readonly manifestConflictRetries: number
  private conditionalFallbackReported = false
  /** 分块下载断点缓存：blobId → 已校验块（index → 明文）；供 getBlob/getBlobRange 复用，损坏即清。 */
  private readonly chunkedResume = new Map<string, Map<number, Uint8Array>>()

  constructor(options: StorageSpaceOptions) {
    const parsed = parseSpaceCode(options.spaceCode)
    if (options.local.spaceId !== parsed.spaceId) {
      options.local.spaceId = parsed.spaceId
      options.local.deviceId = randomHex(8)
      options.local.lastRev = 0
      options.local.lastHead = ''
      options.local.lastContentHash = ''
      options.local.dirsCreated = []
    }
    if (!isStorageDeviceId(options.local.deviceId)) options.local.deviceId = randomHex(8)
    this.store = options.store
    this.configId = options.configId
    this.spaceId = parsed.spaceId
    this.spaceKey = parsed.spaceKey
    if (this.spaceKey.length !== SPACE_KEY_BYTES) throw new StorageSpaceError('space-not-configured', 'bad space key length')
    this.prefix = (options.prefix ?? '').replace(/^\/+|\/+$/g, '')
    const base = spaceObjectRoot(parsed.spaceId)
    this.root = this.prefix === '' ? base : `${this.prefix}/${base}`
    this.local = options.local
    this.saveLocal = options.saveLocal
    this.now = options.now ?? (() => Date.now())
    this.manifestKeep = typeof options.manifestKeep === 'number' && options.manifestKeep > 0 ? Math.floor(options.manifestKeep) : 50
    this.compression = options.compression === 'deflate' ? 'deflate' : 'none'
    this.gcGraceMs =
      typeof options.gcGraceMs === 'number' && Number.isFinite(options.gcGraceMs) && options.gcGraceMs >= 0
        ? Math.floor(options.gcGraceMs)
        : 5 * 60 * 1000
    this.chunkBytes =
      typeof options.chunkBytes === 'number' && Number.isInteger(options.chunkBytes) && options.chunkBytes > 0
        ? options.chunkBytes
        : DEFAULT_CHUNK_BYTES
    this.segmentThreshold =
      typeof options.segmentThresholdBytes === 'number' &&
      Number.isFinite(options.segmentThresholdBytes) &&
      options.segmentThresholdBytes >= 0
        ? Math.floor(options.segmentThresholdBytes)
        : SEGMENT_THRESHOLD_BYTES
    this.blobConcurrency = Math.max(
      1,
      Math.min(16, Math.floor(options.blobConcurrency ?? 4)),
    )
    this.onConditionalFallback = options.onConditionalFallback
    this.manifestConflictRetries = Math.max(
      0,
      Math.min(10, Math.floor(options.manifestConflictRetries ?? DEFAULT_MANIFEST_CONFLICT_RETRIES)),
    )
  }

  get selfDeviceId(): string {
    return this.local.deviceId
  }

  spaceRootKey(): string {
    return this.root
  }

  blobKey(blobId: string): string {
    return `${this.root}/blobs/${blobId}`
  }

  /** 分块索引对象 key（条目 10 提交点：parts 全部就位后最后写 index） */
  blobIndexKey(blobId: string): string {
    return `${this.root}/blobs/${blobId}/index`
  }

  /** 分块密文对象 key（part 序号零填充 6 位，字典序与序号一致） */
  blobPartKey(blobId: string, partIndex: number): string {
    return `${this.root}/blobs/${blobId}/part-${String(partIndex).padStart(6, '0')}`
  }

  manifestDir(deviceId: string): string {
    return `${this.root}/devices/${deviceId}/manifests`
  }

  manifestKey(deviceId: string, name: string): string {
    return `${this.manifestDir(deviceId)}/${name}`
  }

  devicesPrefix(): string {
    return `${this.root}/devices/`
  }

  /** 建 blobs 与 devices/<self>/manifests 目录（WebDAV 才有；缓存避免重复 MKCOL） */
  async ensureDirs(): Promise<void> {
    const ensure = this.store.ensureCollection?.bind(this.store)
    if (!ensure) return
    const dirs = [`${this.root}/blobs`, `${this.root}/devices/${this.local.deviceId}/manifests`]
    let changed = false
    for (const dir of dirs) {
      if (this.local.dirsCreated.includes(dir)) continue
      await ensure(dir)
      this.local.dirsCreated.push(dir)
      changed = true
    }
    if (changed) await this.saveLocal()
  }

  /** 换一个新的本机存储身份（克隆冲突/回滚后重建用）；旧身份前缀成为远端设备，下次合并。 */
  async resetIdentity(): Promise<void> {
    this.local.deviceId = randomHex(8)
    this.local.lastRev = 0
    this.local.lastHead = ''
    this.local.lastContentHash = ''
    this.local.dirsCreated = []
    await this.saveLocal()
  }

  /** 接受某台设备的回退（清除 observed 记录，下次以它的当前 manifest 为准） */
  async acceptRollback(deviceId: string): Promise<void> {
    let changed = false
    if (Object.hasOwn(this.local.observed, deviceId)) {
      delete this.local.observed[deviceId]
      changed = true
    }
    if (deviceId === this.local.deviceId) {
      // 自己的命名空间回退：保留 lastRev（让重发的新代 rev 大于此前已发布/他端已见的 rev），
      // 清空 lastHead/lastContentHash 强制重新发布当前本地内容（publishOwn 对 lastHead==='' 不换身份）。
      if (this.local.lastHead !== '' || this.local.lastContentHash !== '') {
        this.local.lastHead = ''
        this.local.lastContentHash = ''
        changed = true
      }
    }
    if (changed) await this.saveLocal()
  }

  // ───────────────────────────── blob ─────────────────────────────

  /** 按 HMAC blobId 取 blob：分块布局逐块解密组装；旧单对象布局（BZSB1/BZSE1）继续可读。缺对象 → blob-missing */
  async getBlob(blobId: string, expectedSha256?: string): Promise<Uint8Array> {
    if (!isBlobId(blobId)) throw new StorageSpaceError('blob-id-missing', 'blob id is not 64 lowercase hex')
    const parsed = await this.readChunkedIndex(blobId)
    if (parsed) {
      const needed = parsed.chunks.map((descriptor) => descriptor.index)
      const parts = await this.readChunkParts(blobId, parsed, needed)
      const plaintext = await assembleChunks(
        parsed.chunks.map((descriptor) => ({ index: descriptor.index, data: parts.get(descriptor.index)! })),
        parsed,
      )
      if (expectedSha256 !== undefined && sha256(plaintext) !== expectedSha256) {
        throw new StorageSpaceError('blob-hash-mismatch', `plaintext sha256 does not match manifest hash ${expectedSha256.slice(0, 8)}`)
      }
      return plaintext
    }

    // 旧单对象布局：BZSB1（无压缩）/ BZSE1（压缩）信封继续可读
    const envelope = await this.readObjectEnvelope(this.blobKey(blobId))
    if (!envelope) throw new StorageSpaceError('blob-missing', `blob ${blobId.slice(0, 8)} is missing`)
    const plaintext = await openBlob(this.spaceKey, this.spaceId, blobId, envelope)
    if (expectedSha256 !== undefined && sha256(plaintext) !== expectedSha256) {
      throw new StorageSpaceError('blob-hash-mismatch', `plaintext sha256 does not match manifest hash ${expectedSha256.slice(0, 8)}`)
    }
    return plaintext
  }

  /**
   * 读取 blob 明文半开区间 [start, end)。
   * - 分块布局：rangeToChunks 映射到涉及 part，复用已校验断点缓存/按需下载解密后裁明文区间；
   * - 旧单对象信封（BZSB1/BZSE1）：GCM 认证覆盖整份密文，无法单独解密某段，先整份取回再切片。
   * 越界裁剪到明文总长；空区间返回空 Uint8Array。
   */
  async getBlobRange(blobId: string, start: number, end: number): Promise<Uint8Array> {
    if (!isBlobId(blobId)) throw new StorageSpaceError('blob-id-missing', 'blob id is not 64 lowercase hex')
    const requestedStart = Number.isFinite(start) && start >= 0 ? Math.floor(start) : 0
    const requestedEnd = Number.isFinite(end) && end >= requestedStart ? Math.floor(end) : requestedStart
    if (requestedEnd <= requestedStart) return new Uint8Array(0)

    const parsed = await this.readChunkedIndex(blobId)
    if (parsed) {
      const lo = Math.max(0, Math.min(requestedStart, parsed.totalLength))
      const hi = Math.max(lo, Math.min(requestedEnd, parsed.totalLength))
      if (hi <= lo) return new Uint8Array(0)
      const indexes = rangeToChunks(lo, hi, parsed.chunkSize)
      const parts = await this.readChunkParts(blobId, parsed, indexes)
      const slices: Uint8Array[] = []
      let cursor = lo
      for (const index of indexes) {
        const descriptor = parsed.chunks[index]!
        const data = parts.get(index)
        if (!data) throw new StorageSpaceError('blob-missing', `blob ${blobId.slice(0, 8)} part ${index} is missing`)
        const sliceLo = Math.max(cursor, descriptor.start)
        const sliceHi = Math.min(hi, descriptor.end)
        if (sliceHi > sliceLo) slices.push(data.subarray(sliceLo - descriptor.start, sliceHi - descriptor.start))
        cursor = sliceHi
      }
      return concatBytes(slices)
    }

    const envelope = await this.readObjectEnvelope(this.blobKey(blobId))
    if (!envelope) throw new StorageSpaceError('blob-missing', `blob ${blobId.slice(0, 8)} is missing`)
    const plaintext = await openBlob(this.spaceKey, this.spaceId, blobId, envelope)
    const lo = Math.max(0, Math.min(requestedStart, plaintext.length))
    const hi = Math.max(lo, Math.min(requestedEnd, plaintext.length))
    return plaintext.slice(lo, hi)
  }

  /** 读取并解析分块索引；无索引（旧单对象布局）返回 null。 */
  private async readChunkedIndex(blobId: string): Promise<ParsedChunkIndex | null> {
    const indexMeta = await this.store.head(this.blobIndexKey(blobId))
    if (!indexMeta) return null
    const indexObject = await this.store.get(this.blobIndexKey(blobId))
    if (!indexObject) throw new StorageSpaceError('blob-missing', `blob ${blobId.slice(0, 8)} index is missing`)
    return parseChunkIndex(
      JSON.parse(utf8Decode(await openBlobIndex(this.spaceKey, this.spaceId, blobId, indexObject.bytes))),
    )
  }

  /**
   * 分块下载编排（断点续传）：对照内存断点缓存做 planPartResume 规划，已校验块直接复用；
   * 缺失块经 getRange（store 支持）整段拉取，失败回退 store.get；解密后逐块校验长度与摘要，
   * 任一不符清空该 blob 断点缓存并按失败抛出。
   */
  private async readChunkParts(
    blobId: string,
    parsed: ParsedChunkIndex,
    indexes: number[],
  ): Promise<Map<number, Uint8Array>> {
    const session = this.chunkedResume.get(blobId) ?? new Map<number, Uint8Array>()
    const present = new Map<number, number>()
    for (const [index, data] of session) present.set(index, data.length)
    const resume = planPartResume(parsed.chunks, present)
    const existing = new Set(resume.existing)
    const result = new Map<number, Uint8Array>()
    for (const index of indexes) {
      if (existing.has(index) && session.has(index)) result.set(index, session.get(index)!)
    }
    const needed = [...new Set(indexes.filter((index) => !existing.has(index)))]
    const settled = await mapLimit(needed, this.blobConcurrency, async (index) => {
      const descriptor = parsed.chunks[index]!
      const bytes = await this.readPartBytes(blobId, index)
      const data = await openBlobPart(
        this.spaceKey,
        this.spaceId,
        blobId,
        index,
        bytes,
        { maxPlaintextBytes: parsed.totalLength },
      )
      if (data.length !== descriptor.length || sha256(data) !== descriptor.sha256) {
        throw new StorageSpaceError('blob-hash-mismatch', `part ${index} digest/length does not match index`)
      }
      return { index, data }
    })
    const failed = settled.find((item) => !item.ok)
    if (failed) {
      this.chunkedResume.delete(blobId)
      throw failed.error instanceof Error ? failed.error : new Error(String(failed.error))
    }
    for (const item of settled) {
      if (!item.ok || !item.value) continue
      session.set(item.value.index, item.value.data)
      result.set(item.value.index, item.value.data)
    }
    this.chunkedResume.set(blobId, session)
    return result
  }

  /** 读单个分块密文：store 支持 getRange 时按整段 Range 拉取；拿不到/长度不符时回退 store.get。 */
  private async readPartBytes(blobId: string, index: number): Promise<Uint8Array> {
    const key = this.blobPartKey(blobId, index)
    const meta = await this.store.head(key)
    if (meta) {
      const ranged = await this.tryGetRange(key, 0, meta.size)
      if (ranged && ranged.length === meta.size) return ranged
    }
    const object = await this.store.get(key)
    if (!object) throw new StorageSpaceError('blob-missing', `blob ${blobId.slice(0, 8)} part ${index} is missing`)
    return object.bytes
  }

  /**
   * 按区间读对象；store 未实现 getRange、Range 异常或返回 null 时返回 null，由上层回退整读。
   * Range 仅用于搬运完整密文片段，不做分段解密（GCM 认证覆盖整份密文）。
   */
  private async tryGetRange(key: string, start: number, end: number): Promise<Uint8Array | null> {
    const getRange = this.store.getRange?.bind(this.store)
    if (!getRange) return null
    try {
      const object = await getRange(key, start, end)
      if (!object) return null
      return object.bytes
    } catch {
      return null
    }
  }

  /**
   * 取回整份对象密文信封。store 支持 getRange 时按 1 MiB 分段拼接；任一段缺失/长度不符/异常 →
   * 回退 store.get 整读；两者都拿不到返回 null。整份信封交给 openBlob/openBlobPart 做 GCM 认证。
   */
  private async readObjectEnvelope(key: string): Promise<Uint8Array | null> {
    const getRange = this.store.getRange?.bind(this.store)
    if (!getRange) {
      const object = await this.store.get(key)
      return object ? object.bytes : null
    }
    let meta: RemoteObjectMeta | null = null
    try {
      meta = await this.store.head(key)
    } catch {
      meta = null
    }
    if (meta && meta.size > 0) {
      try {
        const segments: Uint8Array[] = []
        for (let start = 0; start < meta.size; start += RANGE_SEGMENT_BYTES) {
          const end = Math.min(meta.size, start + RANGE_SEGMENT_BYTES)
          const object = await getRange(key, start, end)
          if (!object || object.bytes.length !== end - start) throw new Error('range-short')
          segments.push(object.bytes)
        }
        const assembled = concatBytes(segments)
        if (assembled.length === meta.size) return assembled
      } catch {
        // 分段拼接失败（服务端忽略 Range / 段缺失 / 异常）→ 回退整读
      }
    }
    const object = await this.store.get(key)
    return object ? object.bytes : null
  }

  /** 清单哈希（明文 SHA-256）→ manifest.blobIds 映射 → HMAC blobId → getBlob + sha256 校验 */
  async getBlobByHash(hash: string, blobIds: Record<string, string> | undefined): Promise<Uint8Array> {
    const blobId = blobIds?.[hash]
    if (!blobId) throw new StorageSpaceError('blob-id-missing', `manifest has no blob mapping for hash ${hash.slice(0, 8)}`)
    if (!isBlobId(blobId)) throw new StorageSpaceError('blob-id-missing', 'mapped blob id is invalid')
    return this.getBlob(blobId, hash)
  }

  /**
   * 上传一个 blob：按明文大小选布局（超过阈值走分块加密布局，否则单对象信封）；同 blobId 已在 blobsSeen 则跳过。
   * 返回 blobId、明文 sha256 与本轮是否新上传。本地状态由调用方统一 saveLocal。
   */
  private async uploadPlaintext(
    plaintext: Uint8Array,
    hooks?: PublishOwnHooks,
  ): Promise<{ blobId: string; sha256: string; uploaded: boolean }> {
    const hash = sha256(plaintext)
    const blobId = await blobIdFor(this.spaceKey, this.spaceId, plaintext)
    const cached = this.local.blobIds[hash]
    if (cached && cached !== blobId) {
      throw new StorageSpaceError('blob-id-mismatch', 'cached blob id does not match recomputed blob id')
    }
    let uploaded = false
    if (!this.local.blobsSeen.includes(blobId)) {
      if (hooks?.shouldStop?.()) throw new Error('stopped')
      if (plaintext.length > this.segmentThreshold) {
        await this.uploadChunked(plaintext, blobId, hooks)
      } else {
        const sealed = await sealBlob(this.spaceKey, this.spaceId, plaintext, { alg: this.compression })
        if (cached && cached !== sealed.blobId) {
          throw new StorageSpaceError('blob-id-mismatch', 'cached blob id does not match recomputed blob id')
        }
        await this.store.put(this.blobKey(sealed.blobId), sealed.bytes, { contentType: 'application/octet-stream' })
        hooks?.onUpload?.(sealed.bytes.length)
      }
      this.local.blobsSeen.push(blobId)
      uploaded = true
    }
    this.local.blobIds[hash] = blobId
    return { blobId, sha256: hash, uploaded }
  }

  /**
   * 分块上传（条目 10）：已有且校验通过的 part 跳过（断点续传），缺失/损坏块有界并发重传；
   * parts 全部就位后最后密封并写索引（提交点），失败不发布半成品索引。
   */
  private async uploadChunked(plaintext: Uint8Array, blobId: string, hooks?: PublishOwnHooks): Promise<void> {
    const plan = await chunkPlaintext(plaintext, this.chunkBytes)
    // WebDAV 需要逐级建集合；S3 无目录概念（ensureCollection 可选省略）
    await this.store.ensureCollection?.(`${this.root}/blobs/${blobId}`)
    const prefix = `${this.root}/blobs/${blobId}/`
    const metas = await this.store.list(prefix)
    const existing = new Map<number, RemoteObjectMeta>()
    for (const meta of metas) {
      const match = PART_KEY_RE.exec(meta.key.slice(prefix.length))
      if (match) existing.set(Number(match[1]), meta)
    }
    const missing: number[] = []
    for (const descriptor of plan.chunks) {
      // 存在性按 head 判定；密文长度不等于明文长度，校验以整块 GET 解密 + 摘要为准
      if (existing.has(descriptor.index)) {
        const partObject = await this.store.get(this.blobPartKey(blobId, descriptor.index))
        if (partObject) {
          try {
            const data = await openBlobPart(
              this.spaceKey,
              this.spaceId,
              blobId,
              descriptor.index,
              partObject.bytes,
              { maxPlaintextBytes: plan.totalLength },
            )
            if (data.length === descriptor.length && sha256(data) === descriptor.sha256) continue
          } catch {
            /* 校验失败 → 落入 missing 重传 */
          }
        }
      }
      missing.push(descriptor.index)
    }
    const settled = await mapLimit(missing, this.blobConcurrency, async (index) => {
      const descriptor = plan.chunks[index]!
      const slice = plaintext.subarray(descriptor.start, descriptor.end)
      const { bytes } = await sealBlobPart(this.spaceKey, this.spaceId, blobId, index, slice, { alg: this.compression })
      await this.store.put(this.blobPartKey(blobId, index), bytes, { contentType: 'application/octet-stream' })
      hooks?.onUpload?.(bytes.length)
    })
    const failed = settled.find((item) => !item.ok)
    if (failed) throw failed.error instanceof Error ? failed.error : new Error(String(failed.error))

    // 提交点：parts 全部就位后最后密封并写索引；此前不留下任何可被解析的半成品索引
    const indexPayload = buildChunkIndex(plan, this.compression)
    const sealedIndex = await sealBlobIndex(
      this.spaceKey,
      this.spaceId,
      blobId,
      utf8Encode(JSON.stringify(indexPayload)),
    )
    await this.store.put(this.blobIndexKey(blobId), sealedIndex.bytes, { contentType: 'application/octet-stream' })
  }

  /** 上传一个 blob（加密信封，按空间配置的压缩算法）；同 blobId 已在 blobsSeen 则跳过。返回 blobId 与明文 sha256。 */
  async putBlob(plaintext: Uint8Array): Promise<{ blobId: string; sha256: string }> {
    const result = await this.uploadPlaintext(plaintext)
    await this.saveLocal()
    return { blobId: result.blobId, sha256: result.sha256 }
  }

  // ───────────────────────────── 设备 manifest ─────────────────────────────

  private async selectDeviceHead(
    deviceId: string,
    metas: RemoteObjectMeta[],
    warnings: ManifestWarning[],
  ): Promise<StorageDeviceHead | null> {
    const byRev = new Map<number, Array<{ name: string; key: string; suffix: string }>>()
    for (const meta of metas) {
      const name = meta.key.slice(meta.key.lastIndexOf('/') + 1)
      const parsed = parseManifestName(name)
      if (!parsed) continue
      const list = byRev.get(parsed.rev) ?? []
      list.push({ name, key: meta.key, suffix: parsed.suffix })
      byRev.set(parsed.rev, list)
    }
    const revs = [...byRev.keys()].sort((a, b) => b - a)
    for (const rev of revs) {
      const group = byRev.get(rev)!.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
      const candidates: ManifestCandidate[] = []
      for (const item of group) {
        const object = await this.store.get(item.key)
        if (!object) {
          warnings.push({ code: 'manifest-corrupt', name: item.name, detail: 'manifest-missing' })
          continue
        }
        candidates.push({ name: item.name, bytes: object.bytes })
      }
      if (candidates.length === 0) continue
      const result = await selectManifest({
        spaceKey: this.spaceKey,
        spaceId: this.spaceId,
        storageDeviceId: deviceId,
        candidates,
      })
      warnings.push(...result.warnings)
      if (result.selected) {
        const payload = result.selected.payload
        return {
          deviceId,
          deviceName: payload.deviceName,
          platform: payload.platform,
          rev: result.selected.rev,
          headKey: this.manifestKey(deviceId, result.selected.name),
          headName: result.selected.name,
          manifest: payload,
          warnings: result.warnings,
        }
      }
    }
    return null
  }

  /**
   * 列出 devices/ 下全部设备当前 head（含本机）。坏代回退由 selectManifest 负责（按 rev 降序逐代取第一份合法）。
   * observed 记录过更高 rev 的设备被 `remote-rollback` 拒收（不合并旧代），放进 blocked。
   */
  async listDeviceManifests(): Promise<StorageDeviceListing> {
    const warnings: ManifestWarning[] = []
    const blocked: StorageDeviceListing['blocked'] = []
    const metas = await this.store.list(`${this.root}/devices/`)
    const groups = new Map<string, RemoteObjectMeta[]>()
    const prefix = `${this.root}/devices/`
    for (const meta of metas) {
      if (!meta.key.startsWith(prefix)) continue
      const match = MANIFEST_TAIL_RE.exec(meta.key.slice(prefix.length))
      if (!match) continue
      const deviceId = match[1]!
      const list = groups.get(deviceId) ?? []
      list.push(meta)
      groups.set(deviceId, list)
    }
    const devices: StorageDeviceHead[] = []
    let observedChanged = false
    for (const [deviceId, list] of groups) {
      const head = await this.selectDeviceHead(deviceId, list, warnings)
      if (!head) continue
      const observed = this.local.observed[deviceId]
      if (observed !== undefined && head.rev < observed) {
        blocked.push({ deviceId, deviceName: head.deviceName, rev: head.rev, observedRev: observed })
        continue
      }
      if (observed === undefined || head.rev > observed) {
        this.local.observed[deviceId] = head.rev
        observedChanged = true
      }
      devices.push(head)
    }
    if (observedChanged) await this.saveLocal()
    devices.sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0))
    return { devices, warnings, blocked }
  }

  // ───────────────────────────── 发布本机 manifest ─────────────────────────────

  private async ownManifestNames(): Promise<string[]> {
    const dir = this.manifestDir(this.local.deviceId)
    const metas = await this.store.list(`${dir}/`)
    const names: string[] = []
    for (const meta of metas) {
      const name = meta.key.slice(meta.key.lastIndexOf('/') + 1)
      if (parseManifestName(name)) names.push(name)
    }
    return names
  }

  /**
   * 发布本机 manifest：先上传所有被引用 blob（缺失/校验失败则不发布），再写新代 manifest（唯一提交点）。
   * 内容不变不发布；rev 单调（本地 lastRev 与自己前缀现状取大者 + 1）；克隆/前缀对不上 → 换新 storageDeviceId；
   * 成功后按 manifestKeep 删自己的旧 manifest（绝不删 blob）。失败时不改 lastRev/lastHead/lastContentHash。
   */
  /** 按全网 head manifest 汇总占用（条目 9）：文件明文字节 + 计数；不逐个 HEAD blob。 */
  usageFromDevices(devices: StorageDeviceHead[]): ManifestUsage {
    return summarizeDevices(devices)
  }

  /** 列出设备清单后汇总占用；清单读取失败会向外抛，由上层 fail-closed 处理。 */
  async manifestUsage(): Promise<ManifestUsage> {
    const listing = await this.listDeviceManifests()
    return this.usageFromDevices(listing.devices)
  }

  /** 兼容旧调用：按 manifest 汇总的明文字节数（不再按对象清单大小累加）。 */
  async usageBytes(): Promise<number> {
    return (await this.manifestUsage()).plaintextBytes
  }

  /**
   * 回收云端孤儿 blob（条目 8）：被全网清单引用 / 本机 blobsSeen / 年轻竞态窗口内的对象保留，
   * 其余无引用对象有界并发删除并计数。失败隔离，不抛错中断；结果含扫描/保留/删除/失败/字节。
   */
  async gcOrphanBlobs(opts: { graceMs?: number; concurrency?: number; retries?: number } = {}): Promise<GcResult> {
    const listing = await this.listDeviceManifests()
    // 条目 8 保护边界：存在被回滚阻断的设备、或 manifest 损坏等严重告警时，本轮跳过删除（优先不误删）；
    // 本机 blobsSeen 与全网 head 引用仍按正常口径保护，只是不执行任何回收。
    const protectedListing = listingGcProtected(listing)
    const referenced = collectReferencedBlobIds(listing.devices)
    const localSeen = new Set(this.local.blobsSeen)
    const metas = await this.store.list(`${this.root}/blobs/`)
    // 条目 10：分块布局按目录归组（`blobs/<blobId>/index` + `part-XXXXXX`），孤儿回收整组删除；
    // 单对象布局（`blobs/<blobId>`）各自成组。part/index 子键不单独计数，用量仍按 manifest 汇总。
    const blobsPrefix = `${this.root}/blobs/`
    const groups = new Map<string, { blobId: string; mtime: number; size: number; keys: string[] }>()
    for (const meta of metas) {
      if (!meta.key.startsWith(blobsPrefix)) continue
      const rel = meta.key.slice(blobsPrefix.length)
      const slash = rel.indexOf('/')
      const head = slash < 0 ? rel : rel.slice(0, slash)
      if (!isBlobId(head)) continue
      const group = groups.get(head) ?? { blobId: head, mtime: 0, size: 0, keys: [] }
      group.keys.push(meta.key)
      group.size += Math.max(0, meta.size)
      if (meta.mtime > group.mtime) group.mtime = meta.mtime
      groups.set(head, group)
    }
    if (protectedListing) {
      return { scanned: groups.size, protected: groups.size, deleted: 0, failed: 0, deletedBytes: 0, failures: [] }
    }
    const entries = [...groups.values()].map((group) => ({ blobId: group.blobId, mtime: group.mtime, size: group.size }))
    const graceMs = typeof opts.graceMs === 'number' && Number.isFinite(opts.graceMs) ? opts.graceMs : this.gcGraceMs
    const plan = planGcBlobs(entries, referenced, localSeen, this.now(), graceMs)
    const keysByBlob = new Map([...groups].map(([id, group]) => [id, group.keys]))
    return runGcDeletes(
      plan,
      async (blobId) => {
        const keys = keysByBlob.get(blobId) ?? [this.blobKey(blobId)]
        for (const key of keys) await this.store.delete(key)
      },
      { concurrency: opts.concurrency, retries: opts.retries },
    )
  }

  /**
   * 条件写 manifest（条目 15）：支持 precondition 的存储用 If-Match（上一代 ETag）/ If-None-Match（全新设备）；
   * 412/目标缺失 → manifest-conflict，由上层重读合并，绝不静默覆盖。
   * 存储不实现 putConditional 时退回普通 PUT（降级路径；不做互斥，依赖单实例发布）。
   */
  private async putManifestConditional(
    key: string,
    bytes: Uint8Array,
    prevHead: string,
  ): Promise<void> {
    const putConditional = this.store.putConditional?.bind(this.store)
    if (!putConditional) {
      // 存储不实现条件写：降级为普通 PUT（不做互斥，依赖单实例发布），报告一次降级。
      this.reportConditionalFallback('put-conditional-unsupported')
      await this.store.put(key, bytes, { contentType: 'application/json' })
      return
    }
    let ifMatch: string | undefined
    if (prevHead !== '') {
      const prevKey = this.manifestKey(this.local.deviceId, prevHead)
      const meta = await this.store.head(prevKey)
      if (meta === null) {
        // 上一代已不在前缀：另一实例可能已换身份/发布，保守判冲突，不覆盖。
        throw new StorageSpaceError('manifest-conflict', 'previous head is missing; another writer may have published')
      }
      if (meta.etag) {
        ifMatch = meta.etag
      } else {
        // 上一代缺 ETag，无法构造 If-Match：退化为不带前置条件的条件写，报告一次降级。
        this.reportConditionalFallback('previous-etag-missing')
      }
    }
    const result = await putConditional(key, bytes, {
      contentType: 'application/json',
      ifMatch,
      ifNoneMatch: prevHead === '' ? '*' : undefined,
    })
    if (result.status === 'conflict' || result.status === 'missing') {
      throw new StorageSpaceError('manifest-conflict', `conditional manifest write ${result.status}`)
    }
  }

  /** 条件写降级告警：每空间实例最多一次；优先走注入回调，缺省 console.warn 短码（不含凭据/内容）。 */
  private reportConditionalFallback(reason: string): void {
    if (this.conditionalFallbackReported) return
    this.conditionalFallbackReported = true
    if (this.onConditionalFallback) {
      try {
        this.onConditionalFallback(reason)
      } catch {
        /* 回调异常不阻塞发布 */
      }
    } else {
      console.warn(`bz-sync: manifest conditional write degraded: ${reason}`)
    }
  }

  /**
   * 发布本机 manifest（条目 15 冲突当轮有界重试）：捕获 manifest-conflict 后重读本机前缀现状，
   * 按 max(lastRev, remoteRev)+1 保持单调重试；超过次数仍冲突才抛出，且不推进 lastRev/lastHead/lastContentHash。
   * 非冲突错误（blob 源缺失/不符、网络/传输错误等）原样抛出，不重试。
   */
  async publishOwn(
    manifest: Manifest,
    blobBytes: (sha256: string) => Promise<Uint8Array | null>,
    hooks?: PublishOwnHooks,
  ): Promise<PublishResult> {
    let attempt = 0
    for (;;) {
      try {
        return await this.publishOwnOnce(manifest, blobBytes, hooks)
      } catch (error) {
        const conflict = error instanceof StorageSpaceError && error.code === 'manifest-conflict'
        if (!conflict || attempt >= this.manifestConflictRetries) throw error
        attempt += 1
        // 重读本机前缀现状：另一实例可能已发新代；prev head 的最新 ETag 在条件写内重新 HEAD 取。
        await this.ownManifestNames()
      }
    }
  }

  private async publishOwnOnce(
    manifest: Manifest,
    blobBytes: (sha256: string) => Promise<Uint8Array | null>,
    hooks?: PublishOwnHooks,
  ): Promise<PublishResult> {
    // 1) 自己前缀现状：克隆检测 + rev/prev
    let ownNames = await this.ownManifestNames()
    let maxRev = 0
    for (const name of ownNames) {
      const parsed = parseManifestName(name)
      if (parsed && parsed.rev > maxRev) maxRev = parsed.rev
    }
    let rotated = false
    if (this.local.lastRev === 0) {
      if (ownNames.length > 0) rotated = true
    } else if (maxRev > this.local.lastRev) {
      // 前缀 rev 已超过本地记录（克隆实例/同 id 被别的实例继续发布）：换新身份，绝不覆盖对方的新代。
      // 该判断必须先于"待重发（lastHead===''）"分支：待重发只允许在 maxRev<=lastRev 时同 id 重发。
      rotated = true
    } else if (this.local.lastHead === '') {
      // 明确要求重新发布（例如接受自身回滚后，远端只到 rev1、本地 lastRev=2）且前缀没有超前：
      // 不换身份，用 rev=max(lastRev,maxRev)+1 覆盖本地当前内容
    } else if (maxRev === this.local.lastRev && !ownNames.includes(this.local.lastHead)) {
      rotated = true
    }
    if (rotated) {
      await this.resetIdentity()
      await this.ensureDirs()
      ownNames = await this.ownManifestNames()
      maxRev = 0
    }

    // 2) 内容没变 → 不发布
    const contentHash = contentHashFor(this.local.deviceId, manifest)
    if (this.local.lastRev > 0 && this.local.lastHead !== '' && this.local.lastContentHash === contentHash) {
      return { published: false, rev: this.local.lastRev, name: this.local.lastHead, uploaded: 0 }
    }

    // 3) 引用集：files（非墓碑）+ data 记录
    const referenced: string[] = []
    const seen = new Set<string>()
    const addHash = (hash: string): void => {
      if (!hash || seen.has(hash)) return
      seen.add(hash)
      referenced.push(hash)
    }
    for (const meta of Object.values(manifest.files)) {
      if (!meta.deleted && meta.hash) addHash(meta.hash)
    }
    for (const bucket of Object.values(manifest.data)) {
      for (const hash of Object.values(bucket)) addHash(hash)
    }

    // 4) 受控并发上传全部被引用 blob（条目 11）：错误隔离（单条失败不中断其余上传），
    //    全部成功才继续写 manifest；失败不推进游标，已上传 blob 记入本地缓存供下轮幂等续传。
    const blobIds: Record<string, string> = {}
    let uploaded = 0
    const settled = await mapLimit(referenced, this.blobConcurrency, async (hash) => {
      const cached = this.local.blobIds[hash]
      if (cached && this.local.blobsSeen.includes(cached)) return { hash, blobId: cached, uploaded: false }
      const bytes = await blobBytes(hash)
      if (!bytes) {
        throw new StorageSpaceError('blob-source-missing', `local bytes for ${hash.slice(0, 8)} are missing; refusing to publish`)
      }
      if (sha256(bytes) !== hash) {
        throw new StorageSpaceError('blob-source-mismatch', `local bytes do not hash to ${hash.slice(0, 8)}; refusing to publish`)
      }
      const result = await this.uploadPlaintext(bytes, hooks)
      return { hash, blobId: result.blobId, uploaded: result.uploaded }
    })
    const failed = settled.find((item) => !item.ok)
    const changedBlobs = settled.some((item) => item.ok && item.value?.uploaded)
    if (failed) {
      // 已成功上传的 blob 已记进本地缓存；本轮不写新 manifest、不推进游标
      if (changedBlobs) await this.saveLocal()
      throw failed.error instanceof Error ? failed.error : new Error(String(failed.error))
    }
    for (const item of settled) {
      if (!item.ok || !item.value) continue
      blobIds[item.value.hash] = item.value.blobId
      if (item.value.uploaded) uploaded += 1
    }
    if (changedBlobs) await this.saveLocal()

    // 5) 新代 manifest（rev 取 max(本地 lastRev, 前缀现状 maxRev) + 1；prev 取上次 head）
    const rev = Math.max(this.local.lastRev, maxRev) + 1
    const prev = this.local.lastHead
    const sealed = await sealManifest({
      spaceKey: this.spaceKey,
      spaceId: this.spaceId,
      storageDeviceId: this.local.deviceId,
      manifest: { ...manifest, protocol: 1, deviceId: this.local.deviceId, rev },
      prev,
      publishedAt: this.now(),
      blobIds,
    })
    const manifestKey = this.manifestKey(this.local.deviceId, sealed.name)
    await this.putManifestConditional(manifestKey, sealed.bytes, prev)

    // 6) 唯一提交点成功后才更新本机发布记录
    this.local.lastRev = rev
    this.local.lastHead = sealed.name
    this.local.lastContentHash = contentHash
    await this.saveLocal()

    // 7) 裁剪自己的旧 manifest（只删自己的；不删 blob；失败忽略）
    if (this.manifestKeep > 0) {
      const cutoff = rev - (this.manifestKeep - 1)
      const names = [...new Set([...ownNames, sealed.name])]
      for (const name of names) {
        const parsed = parseManifestName(name)
        if (!parsed || parsed.rev >= cutoff) continue
        try {
          await this.store.delete(this.manifestKey(this.local.deviceId, name))
        } catch {
          /* 旧代删除失败不影响发布结果 */
        }
      }
    }
    return { published: true, rev, name: sealed.name, uploaded }
  }
}
