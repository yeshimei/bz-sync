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
import { utf8Encode } from '../core/bytes'
import type { Manifest, Platform } from '../core/types'
import type { PluginStore } from './storage'
import { isValidStorageConfigId } from '../core/settings'
import type { RemoteObjectMeta, RemoteStore } from './remote-store'
import {
  isBlobId,
  isValidSpaceId,
  openBlob,
  parseSpaceCode,
  sealBlob,
  SPACE_KEY_BYTES,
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

  /** 按 HMAC blobId 取 blob：GET → openBlob（解密+重算 blobId 校验）→ 可选 sha256 校验。缺对象 → blob-missing */
  async getBlob(blobId: string, expectedSha256?: string): Promise<Uint8Array> {
    if (!isBlobId(blobId)) throw new StorageSpaceError('blob-id-missing', 'blob id is not 64 lowercase hex')
    const object = await this.store.get(this.blobKey(blobId))
    if (!object) throw new StorageSpaceError('blob-missing', `blob ${blobId.slice(0, 8)} is missing`)
    const plaintext = await openBlob(this.spaceKey, this.spaceId, blobId, object.bytes)
    if (expectedSha256 !== undefined && sha256(plaintext) !== expectedSha256) {
      throw new StorageSpaceError('blob-hash-mismatch', `plaintext sha256 does not match manifest hash ${expectedSha256.slice(0, 8)}`)
    }
    return plaintext
  }

  /** 清单哈希（明文 SHA-256）→ manifest.blobIds 映射 → HMAC blobId → getBlob + sha256 校验 */
  async getBlobByHash(hash: string, blobIds: Record<string, string> | undefined): Promise<Uint8Array> {
    const blobId = blobIds?.[hash]
    if (!blobId) throw new StorageSpaceError('blob-id-missing', `manifest has no blob mapping for hash ${hash.slice(0, 8)}`)
    if (!isBlobId(blobId)) throw new StorageSpaceError('blob-id-missing', 'mapped blob id is invalid')
    return this.getBlob(blobId, hash)
  }

  /** 上传一个 blob（加密信封）；同 blobId 已在 blobsSeen 则跳过。返回 blobId 与明文 sha256。 */
  async putBlob(plaintext: Uint8Array): Promise<{ blobId: string; sha256: string }> {
    const hash = sha256(plaintext)
    const sealed = await sealBlob(this.spaceKey, this.spaceId, plaintext)
    const cached = this.local.blobIds[hash]
    if (cached && cached !== sealed.blobId) {
      throw new StorageSpaceError('blob-id-mismatch', 'cached blob id does not match recomputed blob id')
    }
    if (!this.local.blobsSeen.includes(sealed.blobId)) {
      await this.store.put(this.blobKey(sealed.blobId), sealed.bytes, { contentType: 'application/octet-stream' })
      this.local.blobsSeen.push(sealed.blobId)
    }
    this.local.blobIds[hash] = sealed.blobId
    await this.saveLocal()
    return { blobId: sealed.blobId, sha256: hash }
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
  /** 该空间在云端的估算占用：列出空间根下全部对象（blob + 清单），累加对象大小（字节） */
  async usageBytes(): Promise<number> {
    const metas = await this.store.list(`${this.root}/`)
    let total = 0
    for (const meta of metas) {
      if (meta.key.startsWith(`${this.root}/`) && typeof meta.size === 'number' && Number.isFinite(meta.size) && meta.size > 0) {
        total += meta.size
      }
    }
    return total
  }

  async publishOwn(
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

    // 4) 先上传全部被引用 blob（验证本地源哈希），得到 sha256 → blobId 映射
    const blobIds: Record<string, string> = {}
    let uploaded = 0
    let changedBlobs = false
    for (const hash of referenced) {
      const cached = this.local.blobIds[hash]
      if (cached && this.local.blobsSeen.includes(cached)) {
        blobIds[hash] = cached
        continue
      }
      const bytes = await blobBytes(hash)
      if (!bytes) {
        if (changedBlobs) await this.saveLocal()
        throw new StorageSpaceError('blob-source-missing', `local bytes for ${hash.slice(0, 8)} are missing; refusing to publish`)
      }
      if (sha256(bytes) !== hash) {
        if (changedBlobs) await this.saveLocal()
        throw new StorageSpaceError('blob-source-mismatch', `local bytes do not hash to ${hash.slice(0, 8)}; refusing to publish`)
      }
      const sealed = await sealBlob(this.spaceKey, this.spaceId, bytes)
      if (cached && cached !== sealed.blobId) {
        throw new StorageSpaceError('blob-id-mismatch', 'cached blob id does not match recomputed blob id')
      }
      if (!this.local.blobsSeen.includes(sealed.blobId)) {
        if (hooks?.shouldStop?.()) {
          // 已上传的 blob 记进本地缓存（下次不重传），本轮不写新 manifest
          if (changedBlobs) await this.saveLocal()
          throw new Error('stopped')
        }
        await this.store.put(this.blobKey(sealed.blobId), sealed.bytes, { contentType: 'application/octet-stream' })
        this.local.blobsSeen.push(sealed.blobId)
        uploaded += 1
        changedBlobs = true
        hooks?.onUpload?.(sealed.bytes.length)
      }
      this.local.blobIds[hash] = sealed.blobId
      blobIds[hash] = sealed.blobId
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
    await this.store.put(manifestKey, sealed.bytes, { contentType: 'application/json' })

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
