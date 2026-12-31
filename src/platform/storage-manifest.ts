/**
 * 直连存储的 manifest 信封与代选择（纯函数、无 IO）：每设备不可变代、AAD 绑定、条目校验与坏代回退。
 * 载荷就是现有 `Manifest` 全字段 + spaceId / storageDeviceId / prev / publishedAt；不复制一份冲突的清单类型。
 *
 * 口径（storage-design.md / storage-impl-notes.md）：
 * - 文件 `m-<rev 12 位零填充>-<随机 8 hex>.json`，目录 `devices/<16 hex storageDeviceId>/manifests/`
 * - 信封 `{v:1, alg:'A256GCM', rev, prev, n:b64(iv 12B), d:b64(ct)}`
 * - `K_man = HKDF(spaceKey, salt=spaceIdBytes, info='bz-sync/v1/manifest')`
 * - AAD = `bz-sync/v1/manifest|spaceId|storageDeviceId|rev|prev`
 * - 选择 head：按 rev 降序、同 rev 按文件名字典序降序，取第一个能解密且字段一致的代；坏代回退并告警
 */
import { fromBase64, toBase64, utf8Decode, utf8Encode } from '../core/bytes'
import { randomBytes, randomHex } from '../core/crypto'
import { MAX_FILE_BYTES, type FileMeta, type Manifest } from '../core/types'
import {
  decodeSpaceId,
  hkdfSha256,
  isBlobId,
  isValidSpaceId,
  SPACE_KEY_BYTES,
  StorageCryptoError,
} from './storage-crypto'

export const MANIFEST_ENVELOPE_VERSION = 1
export const MANIFEST_ALG = 'A256GCM'
export const STORAGE_OBJECT_ROOT = 'bz-sync/v1'
/** manifest 外层信封字节上限（32 MiB）；解密载荷另受 maxPayloadBytes 限制 */
export const MAX_MANIFEST_BYTES = 32 * 1024 * 1024

/** manifest 资源上限：外层字节 / 解密后 JSON 字节 / 总条目（files+data+dataDeleted+blobIds）/ files 条数 */
export interface ManifestLimits {
  maxBytes: number
  maxPayloadBytes: number
  maxEntries: number
  maxFiles: number
}

export const DEFAULT_MANIFEST_LIMITS: ManifestLimits = {
  maxBytes: MAX_MANIFEST_BYTES,
  maxPayloadBytes: 16 * 1024 * 1024,
  maxEntries: 200_000,
  maxFiles: 100_000,
}

/** 只允许把上限调小（测试/更保守的调用方）；非法值回退默认，任何值都不会超过默认上限 */
function resolveManifestLimits(partial?: Partial<ManifestLimits>): ManifestLimits {
  const pick = (value: number | undefined, fallback: number): number => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
    return Math.min(Math.floor(value), fallback)
  }
  return {
    maxBytes: pick(partial?.maxBytes, DEFAULT_MANIFEST_LIMITS.maxBytes),
    maxPayloadBytes: pick(partial?.maxPayloadBytes, DEFAULT_MANIFEST_LIMITS.maxPayloadBytes),
    maxEntries: pick(partial?.maxEntries, DEFAULT_MANIFEST_LIMITS.maxEntries),
    maxFiles: pick(partial?.maxFiles, DEFAULT_MANIFEST_LIMITS.maxFiles),
  }
}

function countManifestEntries(
  files: Record<string, unknown>,
  data: Record<string, unknown>,
  dataDeleted: Record<string, unknown>,
  blobIds: Record<string, unknown> | undefined,
): { total: number; files: number } {
  let total = Object.keys(files).length
  const fileCount = total
  for (const bucket of Object.values(data)) {
    if (isPlainObject(bucket)) total += Object.keys(bucket).length
  }
  for (const bucket of Object.values(dataDeleted)) {
    if (isPlainObject(bucket)) total += Object.keys(bucket).length
  }
  if (blobIds) total += Object.keys(blobIds).length
  return { total, files: fileCount }
}
const MAX_REV = 999_999_999_999
const GCM_TAG_BYTES = 16

export type ManifestErrorCode =
  | 'manifest-format'
  | 'manifest-name-invalid'
  | 'manifest-rev-mismatch'
  | 'manifest-decrypt'
  | 'manifest-invalid'
  | 'manifest-too-large'

export class ManifestError extends Error {
  readonly code: ManifestErrorCode

  constructor(code: ManifestErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'ManifestError'
    this.code = code
  }
}

export interface ManifestEnvelope {
  v: 1
  alg: 'A256GCM'
  rev: number
  prev: string
  n: string
  d: string
}

export interface StorageManifestPayload extends Manifest {
  spaceId: string
  storageDeviceId: string
  prev: string
  publishedAt: number
  /**
   * 明文 SHA-256（Manifest.files[].hash / data 记录哈希）→ 远端对象名（HMAC blobId）。
   * T1 的 blob 地址是带密钥的 HMAC，与引擎哈希不同；发布方把映射放在加密载荷里（AAD/密文保护），
   * 读取方据此把清单哈希翻译成远端对象名。缺省表示没有 blob 引用（空库/只有墓碑）。
   */
  blobIds?: Record<string, string>
}

export type ManifestWarningCode = 'manifest-corrupt' | 'manifest-entry-rejected' | 'manifest-fork' | 'manifest-name-invalid'

export interface ManifestWarning {
  code: ManifestWarningCode
  /** 触发告警的 manifest 文件名（候选级告警） */
  name?: string
  /** 底层原因（如 manifest-decrypt / bad-path） */
  detail?: string
  /** 条目级告警：被拒条目所在字段与 key */
  target?: 'files' | 'data' | 'dataDeleted' | 'blobIds'
  key?: string
}

export interface DecodedManifest {
  name: string
  rev: number
  prev: string
  payload: StorageManifestPayload
  warnings: ManifestWarning[]
}

export interface SealManifestInput {
  spaceKey: Uint8Array
  spaceId: string
  storageDeviceId: string
  /** manifest.rev 就是本代发布计数（不是引擎的 state.rev） */
  manifest: Manifest
  prev: string
  publishedAt?: number
  /** 8 位 hex 后缀；缺省随机（测试用于确定同 rev 多文件） */
  suffix?: string
  /** 可选：清单哈希 → HMAC blobId 映射；键值都必须是 64 位小写 hex，否则 seal 抛 manifest-invalid */
  blobIds?: Record<string, string>
}

export interface OpenManifestInput {
  spaceKey: Uint8Array
  spaceId: string
  storageDeviceId: string
  name: string
  bytes: Uint8Array
}

export interface ManifestCandidate {
  name: string
  bytes: Uint8Array
}

export interface SelectManifestInput {
  spaceKey: Uint8Array
  spaceId: string
  storageDeviceId: string
  candidates: ManifestCandidate[]
}

export interface SelectManifestResult {
  selected: DecodedManifest | null
  warnings: ManifestWarning[]
}

const FILE_HASH_RE = /^[0-9a-f]{64}$/
const DEVICE_ID_RE = /^[0-9a-f]{16}$/
const MANIFEST_NAME_RE = /^m-(\d{12})-([0-9a-f]{8})\.json$/

function invalid(message: string): ManifestError {
  return new ManifestError('manifest-invalid', message)
}

function formatError(message: string): ManifestError {
  return new ManifestError('manifest-format', message)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return copy.buffer
}

function subtleCrypto(): SubtleCrypto {
  const c = typeof window !== 'undefined' && window.crypto ? window.crypto : undefined
  const subtle = c?.subtle
  if (!subtle) throw new StorageCryptoError('crypto-unavailable', 'WebCrypto subtle is unavailable')
  return subtle
}

function decodeBase64Strict(text: unknown): Uint8Array | null {
  if (typeof text !== 'string' || text.length === 0 || text.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null
  const bytes = fromBase64(text)
  return toBase64(bytes) === text ? bytes : null
}

export function isStorageDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID_RE.test(value)
}

/** 合法库相对路径：非空、正斜杠、无首尾斜杠、无空段/./..、无反斜杠、无控制字符、长度 ≤4096 */
export function isValidVaultPath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > 4096) return false
  if (value.startsWith('/') || value.endsWith('/')) return false
  if (value.includes('\\')) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false
  }
  return true
}

export function spaceObjectRoot(spaceId: string): string {
  if (!isValidSpaceId(spaceId)) throw invalid('spaceId is invalid')
  return `${STORAGE_OBJECT_ROOT}/${spaceId}`
}

export function blobObjectKey(spaceId: string, blobId: string): string {
  if (!isValidSpaceId(spaceId)) throw invalid('spaceId is invalid')
  if (!isBlobId(blobId)) throw invalid('blobId is invalid')
  return `${spaceObjectRoot(spaceId)}/blobs/${blobId}`
}

export function manifestDirKey(spaceId: string, storageDeviceId: string): string {
  if (!isValidSpaceId(spaceId)) throw invalid('spaceId is invalid')
  if (!isStorageDeviceId(storageDeviceId)) throw invalid('storageDeviceId is invalid')
  return `${spaceObjectRoot(spaceId)}/devices/${storageDeviceId}/manifests`
}

export function manifestObjectKey(spaceId: string, storageDeviceId: string, name: string): string {
  if (!parseManifestName(name)) throw invalid('manifest name is invalid')
  return `${manifestDirKey(spaceId, storageDeviceId)}/${name}`
}

export function formatManifestName(rev: number, suffix: string): string {
  if (!Number.isSafeInteger(rev) || rev < 1 || rev > MAX_REV) {
    throw new ManifestError('manifest-name-invalid', 'rev must be a positive integer that fits 12 digits')
  }
  if (typeof suffix !== 'string' || !/^[0-9a-f]{8}$/.test(suffix)) {
    throw new ManifestError('manifest-name-invalid', 'suffix must be 8 lowercase hex characters')
  }
  return `m-${String(rev).padStart(12, '0')}-${suffix}.json`
}

export function parseManifestName(name: string): { rev: number; suffix: string } | null {
  if (typeof name !== 'string') return null
  const match = MANIFEST_NAME_RE.exec(name)
  if (!match) return null
  const rev = Number(match[1])
  if (!Number.isSafeInteger(rev) || rev < 1) return null
  return { rev, suffix: match[2]! }
}

export function manifestAad(spaceId: string, storageDeviceId: string, rev: number, prev: string): Uint8Array {
  return utf8Encode(`bz-sync/v1/manifest|${spaceId}|${storageDeviceId}|${rev}|${prev}`)
}

// ───────────────────────────── 条目校验 ─────────────────────────────

interface SanitizedEntries {
  files: Record<string, FileMeta>
  data: Record<string, Record<string, string>>
  dataDeleted: Record<string, Record<string, number>>
  warnings: ManifestWarning[]
}

function fileEntryReason(path: string, raw: unknown): string | null {
  if (!isValidVaultPath(path)) return 'bad-path'
  if (!isPlainObject(raw)) return 'bad-meta'
  if (typeof raw.mtime !== 'number' || !Number.isFinite(raw.mtime)) return 'bad-mtime'
  if (raw.deleted !== undefined && typeof raw.deleted !== 'boolean') return 'bad-deleted'
  if (raw.deleted === true) {
    return raw.hash === '' && raw.size === 0 ? null : 'bad-tombstone'
  }
  if (typeof raw.hash !== 'string' || !FILE_HASH_RE.test(raw.hash)) return 'bad-hash'
  if (typeof raw.size !== 'number' || !Number.isInteger(raw.size) || raw.size < 0 || raw.size > MAX_FILE_BYTES) {
    return 'bad-size'
  }
  return null
}

function sanitizeEntries(
  rawFiles: Record<string, unknown>,
  rawData: Record<string, unknown>,
  rawDeleted: Record<string, unknown>,
): SanitizedEntries {
  const warnings: ManifestWarning[] = []
  const reject = (target: 'files' | 'data' | 'dataDeleted', key: string, detail: string): void => {
    warnings.push({ code: 'manifest-entry-rejected', target, key, detail })
  }

  const files: Record<string, FileMeta> = {}
  for (const [path, raw] of Object.entries(rawFiles)) {
    const reason = fileEntryReason(path, raw)
    if (reason) {
      reject('files', path, reason)
      continue
    }
    const meta = raw as Record<string, unknown>
    if (meta.deleted === true) {
      setOwn(files, path, { hash: '', size: 0, mtime: meta.mtime as number, deleted: true })
    } else {
      setOwn(files, path, { hash: meta.hash as string, size: meta.size as number, mtime: meta.mtime as number })
    }
  }

  const data: Record<string, Record<string, string>> = {}
  for (const [collection, rawBucket] of Object.entries(rawData)) {
    if (collection.length === 0 || !isPlainObject(rawBucket)) {
      reject('data', collection, 'bad-collection')
      continue
    }
    const bucket: Record<string, string> = {}
    let kept = 0
    for (const [id, hash] of Object.entries(rawBucket)) {
      if (id.length === 0) {
        reject('data', `${collection}#${id}`, 'bad-id')
        continue
      }
      if (typeof hash !== 'string' || !FILE_HASH_RE.test(hash)) {
        reject('data', `${collection}#${id}`, 'bad-hash')
        continue
      }
      setOwn(bucket, id, hash)
      kept += 1
    }
    if (kept > 0) setOwn(data, collection, bucket)
  }

  const dataDeleted: Record<string, Record<string, number>> = {}
  for (const [collection, rawBucket] of Object.entries(rawDeleted)) {
    if (collection.length === 0 || !isPlainObject(rawBucket)) {
      reject('dataDeleted', collection, 'bad-collection')
      continue
    }
    const bucket: Record<string, number> = {}
    let kept = 0
    for (const [id, at] of Object.entries(rawBucket)) {
      if (id.length === 0) {
        reject('dataDeleted', `${collection}#${id}`, 'bad-id')
        continue
      }
      if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) {
        reject('dataDeleted', `${collection}#${id}`, 'bad-time')
        continue
      }
      setOwn(bucket, id, at)
      kept += 1
    }
    if (kept > 0) setOwn(dataDeleted, collection, bucket)
  }

  return { files, data, dataDeleted, warnings }
}

function sanitizeBlobIds(raw: Record<string, unknown>): { blobIds: Record<string, string>; warnings: ManifestWarning[] } {
  const blobIds: Record<string, string> = {}
  const warnings: ManifestWarning[] = []
  for (const [hash, blobId] of Object.entries(raw)) {
    if (!FILE_HASH_RE.test(hash) || typeof blobId !== 'string' || !FILE_HASH_RE.test(blobId)) {
      warnings.push({ code: 'manifest-entry-rejected', target: 'blobIds', key: hash, detail: 'bad-blob-id' })
      continue
    }
    setOwn(blobIds, hash, blobId)
  }
  return { blobIds, warnings }
}

// ───────────────────────────── 发布 / 读取 ─────────────────────────────

export async function sealManifest(
  input: SealManifestInput,
  limitsPartial?: Partial<ManifestLimits>,
): Promise<{ name: string; bytes: Uint8Array; rev: number }> {
  const limits = resolveManifestLimits(limitsPartial)
  const { spaceKey, spaceId, storageDeviceId, manifest, prev } = input
  if (!isValidSpaceId(spaceId)) throw invalid('spaceId is invalid')
  if (!isStorageDeviceId(storageDeviceId)) throw invalid('storageDeviceId is invalid')
  if (!(spaceKey instanceof Uint8Array) || spaceKey.length !== SPACE_KEY_BYTES) {
    throw invalid('spaceKey must be 32 bytes')
  }
  if (!isPlainObject(manifest)) throw invalid('manifest must be an object')
  if (manifest.protocol !== 1) throw invalid('manifest.protocol must be 1')
  if (manifest.deviceId !== storageDeviceId) throw invalid('manifest.deviceId must equal storageDeviceId')
  if (!Number.isSafeInteger(manifest.rev) || manifest.rev < 1 || manifest.rev > MAX_REV) {
    throw invalid('manifest.rev must be a positive integer that fits 12 digits')
  }
  if (prev !== '' && parseManifestName(prev) === null) throw invalid('prev must be empty or a manifest file name')
  if (typeof manifest.deviceName !== 'string') throw invalid('deviceName must be a string')
  if (manifest.platform !== 'desktop' && manifest.platform !== 'mobile') throw invalid('platform must be desktop|mobile')
  if (typeof manifest.hasServer !== 'boolean') throw invalid('hasServer must be a boolean')
  const publishedAt = input.publishedAt ?? Date.now()
  if (typeof publishedAt !== 'number' || !Number.isFinite(publishedAt)) throw invalid('publishedAt must be a finite number')
  if (!isPlainObject(manifest.files) || !isPlainObject(manifest.data) || !isPlainObject(manifest.dataDeleted)) {
    throw invalid('files/data/dataDeleted must be plain objects')
  }
  const rawCounts = countManifestEntries(
    manifest.files,
    manifest.data,
    manifest.dataDeleted,
    isPlainObject(input.blobIds) ? input.blobIds : undefined,
  )
  if (rawCounts.files > limits.maxFiles || rawCounts.total > limits.maxEntries) {
    throw new ManifestError('manifest-too-large', `manifest has too many entries (files ${rawCounts.files}, total ${rawCounts.total})`)
  }
  const clean = sanitizeEntries(manifest.files, manifest.data, manifest.dataDeleted)
  if (clean.warnings.length > 0) {
    const first = clean.warnings[0]!
    throw invalid(`invalid entry ${first.target}:${first.key}:${first.detail}`)
  }
  let blobIds: Record<string, string> | undefined
  if (input.blobIds !== undefined) {
    if (!isPlainObject(input.blobIds)) throw invalid('blobIds must be a plain object')
    const checked = sanitizeBlobIds(input.blobIds)
    if (checked.warnings.length > 0) {
      const first = checked.warnings[0]!
      throw invalid(`invalid entry ${first.target}:${first.key}:${first.detail}`)
    }
    if (Object.keys(checked.blobIds).length > 0) blobIds = checked.blobIds
  }
  const suffix = input.suffix ?? randomHex(4)
  const name = formatManifestName(manifest.rev, suffix)
  const payload: StorageManifestPayload = {
    protocol: 1,
    deviceId: storageDeviceId,
    deviceName: manifest.deviceName,
    platform: manifest.platform,
    hasServer: manifest.hasServer,
    rev: manifest.rev,
    files: clean.files,
    data: clean.data,
    dataDeleted: clean.dataDeleted,
    spaceId,
    storageDeviceId,
    prev,
    publishedAt,
    ...(blobIds ? { blobIds } : {}),
  }
  const key = await hkdfSha256(spaceKey, decodeSpaceId(spaceId), utf8Encode('bz-sync/v1/manifest'))
  const payloadJson = JSON.stringify(payload)
  const payloadBytes = utf8Encode(payloadJson)
  if (payloadBytes.length > limits.maxPayloadBytes) {
    throw new ManifestError('manifest-too-large', `manifest payload is ${payloadBytes.length} bytes (limit ${limits.maxPayloadBytes})`)
  }
  const subtle = subtleCrypto()
  const iv = randomBytes(12)
  const imported = await subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['encrypt'])
  const cipher = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(manifestAad(spaceId, storageDeviceId, manifest.rev, prev)),
      tagLength: 128,
    },
    imported,
    toArrayBuffer(payloadBytes),
  )
  const envelope: ManifestEnvelope = {
    v: MANIFEST_ENVELOPE_VERSION,
    alg: MANIFEST_ALG,
    rev: manifest.rev,
    prev,
    n: toBase64(iv),
    d: toBase64(new Uint8Array(cipher)),
  }
  const envelopeBytes = utf8Encode(JSON.stringify(envelope))
  if (envelopeBytes.length > limits.maxBytes) {
    throw new ManifestError('manifest-too-large', `manifest envelope is ${envelopeBytes.length} bytes (limit ${limits.maxBytes})`)
  }
  return { name, bytes: envelopeBytes, rev: manifest.rev }
}

export async function openManifest(
  input: OpenManifestInput,
  limitsPartial?: Partial<ManifestLimits>,
): Promise<DecodedManifest> {
  const limits = resolveManifestLimits(limitsPartial)
  const { spaceKey, spaceId, storageDeviceId, name, bytes } = input
  const parsedName = parseManifestName(name)
  if (!parsedName) throw new ManifestError('manifest-name-invalid', 'manifest file name is invalid')
  if (!isValidSpaceId(spaceId)) throw invalid('spaceId is invalid')
  if (!isStorageDeviceId(storageDeviceId)) throw invalid('storageDeviceId is invalid')
  if (!(spaceKey instanceof Uint8Array) || spaceKey.length !== SPACE_KEY_BYTES) {
    throw invalid('spaceKey must be 32 bytes')
  }
  if (!(bytes instanceof Uint8Array)) throw formatError('manifest bytes must be a Uint8Array')
  if (bytes.length > limits.maxBytes) {
    throw new ManifestError('manifest-too-large', `manifest is ${bytes.length} bytes (limit ${limits.maxBytes})`)
  }
  let envelopeRaw: unknown
  try {
    envelopeRaw = JSON.parse(utf8Decode(bytes))
  } catch {
    throw formatError('manifest is not valid JSON')
  }
  if (!isPlainObject(envelopeRaw)) throw formatError('manifest envelope must be an object')
  if (envelopeRaw.v !== MANIFEST_ENVELOPE_VERSION || envelopeRaw.alg !== MANIFEST_ALG) {
    throw formatError('unsupported manifest envelope version/alg')
  }
  if (typeof envelopeRaw.rev !== 'number' || !Number.isSafeInteger(envelopeRaw.rev)) {
    throw formatError('manifest envelope rev must be an integer')
  }
  if (envelopeRaw.rev !== parsedName.rev) {
    throw new ManifestError('manifest-rev-mismatch', 'envelope rev does not match the file name')
  }
  const envRev = envelopeRaw.rev
  if (typeof envelopeRaw.prev !== 'string' || (envelopeRaw.prev !== '' && parseManifestName(envelopeRaw.prev) === null)) {
    throw formatError('manifest envelope prev is invalid')
  }
  const envPrev = envelopeRaw.prev
  const iv = decodeBase64Strict(envelopeRaw.n)
  if (!iv || iv.length !== 12) throw formatError('manifest envelope n is not a 12-byte base64 IV')
  const cipherBytes = decodeBase64Strict(envelopeRaw.d)
  if (!cipherBytes || cipherBytes.length < GCM_TAG_BYTES) throw formatError('manifest envelope d is not valid ciphertext')

  const key = await hkdfSha256(spaceKey, decodeSpaceId(spaceId), utf8Encode('bz-sync/v1/manifest'))
  const subtle = subtleCrypto()
  const imported = await subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['decrypt'])
  let plainBuffer: ArrayBuffer
  try {
    plainBuffer = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(manifestAad(spaceId, storageDeviceId, envRev, envPrev)),
        tagLength: 128,
      },
      imported,
      toArrayBuffer(cipherBytes),
    )
  } catch {
    // 只吞 AES-GCM 的认证/解密失败（错 key / 错 space / 错 device / 错 rev / 错 prev / 密文被改）。
    throw new ManifestError('manifest-decrypt', 'manifest decryption failed')
  }
  const plainBytes = new Uint8Array(plainBuffer)
  if (plainBytes.length > limits.maxPayloadBytes) {
    throw new ManifestError('manifest-too-large', `manifest payload is ${plainBytes.length} bytes (limit ${limits.maxPayloadBytes})`)
  }
  let payloadRaw: unknown
  try {
    payloadRaw = JSON.parse(utf8Decode(plainBytes))
  } catch {
    throw invalid('manifest payload is not valid JSON')
  }
  if (!isPlainObject(payloadRaw)) throw invalid('manifest payload must be an object')
  const p = payloadRaw
  if (p.protocol !== 1) throw invalid('payload.protocol must be 1')
  if (p.spaceId !== spaceId) throw invalid('payload.spaceId mismatch')
  if (p.storageDeviceId !== storageDeviceId) throw invalid('payload.storageDeviceId mismatch')
  if (p.rev !== envRev) throw invalid('payload.rev mismatch')
  if (p.prev !== envPrev) throw invalid('payload.prev mismatch')
  if (p.deviceId !== storageDeviceId) throw invalid('payload.deviceId must equal storageDeviceId')
  if (typeof p.deviceName !== 'string') throw invalid('payload.deviceName must be a string')
  if (p.platform !== 'desktop' && p.platform !== 'mobile') throw invalid('payload.platform must be desktop|mobile')
  if (typeof p.hasServer !== 'boolean') throw invalid('payload.hasServer must be a boolean')
  if (typeof p.publishedAt !== 'number' || !Number.isFinite(p.publishedAt)) throw invalid('payload.publishedAt is invalid')
  if (!isPlainObject(p.files) || !isPlainObject(p.data) || !isPlainObject(p.dataDeleted)) {
    throw invalid('payload files/data/dataDeleted must be plain objects')
  }
  const rawCounts = countManifestEntries(p.files, p.data, p.dataDeleted, isPlainObject(p.blobIds) ? p.blobIds : undefined)
  if (rawCounts.files > limits.maxFiles || rawCounts.total > limits.maxEntries) {
    throw new ManifestError('manifest-too-large', `manifest has too many entries (files ${rawCounts.files}, total ${rawCounts.total})`)
  }
  const clean = sanitizeEntries(p.files, p.data, p.dataDeleted)
  let blobIds: Record<string, string> | undefined
  const blobWarnings: ManifestWarning[] = []
  if (p.blobIds !== undefined) {
    if (!isPlainObject(p.blobIds)) throw invalid('payload.blobIds must be a plain object')
    const checked = sanitizeBlobIds(p.blobIds)
    blobWarnings.push(...checked.warnings)
    if (Object.keys(checked.blobIds).length > 0) blobIds = checked.blobIds
  }
  const payload: StorageManifestPayload = {
    protocol: 1,
    deviceId: storageDeviceId,
    deviceName: p.deviceName,
    platform: p.platform,
    hasServer: p.hasServer,
    rev: envRev,
    files: clean.files,
    data: clean.data,
    dataDeleted: clean.dataDeleted,
    spaceId,
    storageDeviceId,
    prev: envPrev,
    publishedAt: p.publishedAt,
    ...(blobIds ? { blobIds } : {}),
  }
  return { name, rev: envRev, prev: envPrev, payload, warnings: [...clean.warnings, ...blobWarnings] }
}

/**
 * 选 head：候选按 (rev 降序, 文件名降序) 排；逐个尝试 openManifest，取第一个合法的。
 * 比选中代更新的坏代 → `manifest-corrupt`（detail=底层码）；同一 rev 的其它合法候选载荷不同 → `manifest-fork`；
 * 更老的坏代不检查（历史）。被选中 manifest 的条目拒收告警附在末尾。
 */
export async function selectManifest(
  input: SelectManifestInput,
  limitsPartial?: Partial<ManifestLimits>,
): Promise<SelectManifestResult> {
  const warnings: ManifestWarning[] = []
  const parsed: Array<{ name: string; bytes: Uint8Array; rev: number }> = []
  for (const candidate of input.candidates) {
    const parsedName = parseManifestName(candidate.name)
    if (!parsedName) {
      warnings.push({ code: 'manifest-name-invalid', name: candidate.name, detail: 'bad-name' })
      continue
    }
    parsed.push({ name: candidate.name, bytes: candidate.bytes, rev: parsedName.rev })
  }
  parsed.sort((a, b) => {
    if (b.rev !== a.rev) return b.rev - a.rev
    return a.name < b.name ? 1 : a.name > b.name ? -1 : 0
  })

  let selected: DecodedManifest | null = null
  let selectedIndex = -1
  for (let i = 0; i < parsed.length; i += 1) {
    const candidate = parsed[i]!
    try {
      selected = await openManifest({
        spaceKey: input.spaceKey,
        spaceId: input.spaceId,
        storageDeviceId: input.storageDeviceId,
        name: candidate.name,
        bytes: candidate.bytes,
      }, limitsPartial)
      selectedIndex = i
      break
    } catch (error) {
      if (error instanceof ManifestError) {
        warnings.push({ code: 'manifest-corrupt', name: candidate.name, detail: error.code })
        continue
      }
      throw error
    }
  }
  if (!selected) return { selected: null, warnings }

  const selectedJson = JSON.stringify(selected.payload)
  for (let i = selectedIndex + 1; i < parsed.length; i += 1) {
    const candidate = parsed[i]!
    if (candidate.rev !== selected.rev) break
    try {
      const other = await openManifest({
        spaceKey: input.spaceKey,
        spaceId: input.spaceId,
        storageDeviceId: input.storageDeviceId,
        name: candidate.name,
        bytes: candidate.bytes,
      }, limitsPartial)
      if (JSON.stringify(other.payload) !== selectedJson) {
        warnings.push({ code: 'manifest-fork', name: candidate.name, detail: 'same-rev-different-payload' })
      }
    } catch (error) {
      if (error instanceof ManifestError) {
        warnings.push({ code: 'manifest-corrupt', name: candidate.name, detail: error.code })
        continue
      }
      throw error
    }
  }
  warnings.push(...selected.warnings)
  return { selected, warnings }
}
