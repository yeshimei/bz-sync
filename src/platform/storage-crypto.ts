/**
 * 直连存储的密钥与 blob 格式：空间码、HKDF、HMAC 内容地址、AES-256-GCM blob 信封（`BZSB1`）。
 * 纯客户端、无 IO、不写日志；密钥只存在调用方与内存里。
 *
 * 口径（与 storage-design.md / storage-impl-notes.md 一致）：
 * - 空间码 `BZS1.<b64url(spaceId 16B)>.<b64url(spaceKey 32B)>`
 * - `K_blobid = HKDF(spaceKey, salt=spaceIdBytes, info='bz-sync/v1/blob-id')`；`blobId = hex(HMAC(K_blobid, plaintext))`
 * - `K_blob = HKDF(spaceKey, spaceIdBytes, 'bz-sync/v1/blob-enc|' + blobId)`；AES-256-GCM，12B 随机 IV，
 *   AAD = `bz-sync/v1/blob|spaceId|blobId`；信封 = `BZSB1`(5B) | iv(12B) | 密文+tag(16B)
 */
import { deflateSync, inflateSync } from 'fflate'

import { bytesEqual, concatBytes, fromBase64, toBase64, utf8Encode } from '../core/bytes'
import { randomBytes } from '../core/crypto'
import { MAX_FILE_BYTES } from '../core/types'

export const SPACE_CODE_PREFIX = 'BZS1'
export const SPACE_ID_BYTES = 16
export const SPACE_KEY_BYTES = 32
/** 旧版无压缩信封魔数（明文直接进 AES-GCM）；保持只读以兼容旧 blob */
export const BLOB_MAGIC = 'BZSB1'
/** 版本化信封魔数：`BZSE1 | version(1B) | alg(1B) | iv(12B) | 密文+tag`，alg 标记压缩算法 */
export const ENVELOPE_MAGIC = 'BZSE1'
/** 大 blob 分块索引信封魔数：`BZSI1 | iv(12B) | GCM(索引 JSON)`，AAD 绑定 spaceId/blobId */
export const BLOB_INDEX_MAGIC = 'BZSI1'
/** 大 blob 分块信封魔数：`BZSP1 | version(1B) | alg(1B) | iv(12B) | GCM(块载荷)`，AAD 绑定 spaceId/blobId/part 序号 */
export const BLOB_PART_MAGIC = 'BZSP1'
export const BLOB_IV_BYTES = 12
/** blob 明文上限：与引擎单文件上限一致（64 MiB）；seal/open 都拒绝超限输入 */
export const MAX_BLOB_BYTES = MAX_FILE_BYTES
/** AES-GCM tag 长度（字节）；信封里密文 = 明文 + tag */
const GCM_TAG_BYTES = 16
/** 信封版本号；未知版本按 blob-format 拒绝（向前兼容由上层退回旧格式） */
const ENVELOPE_VERSION = 1
const ALG_NONE = 0
const ALG_DEFLATE = 1

/** 信封压缩算法标记：`none` = 明文直封（旧 BZSB1 兼容）；`deflate` = 先 deflate 再封 */
export type EnvelopeCompression = 'none' | 'deflate'

export type StorageCryptoErrorCode =
  | 'space-code-invalid'
  | 'crypto-unavailable'
  | 'blob-format'
  | 'blob-too-large'
  | 'blob-decrypt'
  | 'blob-hash-mismatch'

export class StorageCryptoError extends Error {
  readonly code: StorageCryptoErrorCode

  constructor(code: StorageCryptoErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'StorageCryptoError'
    this.code = code
  }
}

export interface SpaceCredentials {
  /** 16 字节随机数的 base64url（22 字符）；不进日志、不由库名派生 */
  spaceId: string
  spaceKey: Uint8Array
}

function webCrypto(): Crypto | undefined {
  if (typeof window !== 'undefined' && window.crypto) return window.crypto
  return undefined
}

function requireSubtle(): SubtleCrypto {
  const subtle = webCrypto()?.subtle
  if (!subtle) throw new StorageCryptoError('crypto-unavailable', 'WebCrypto subtle is unavailable')
  return subtle
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return copy.buffer
}

function hexOf(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function encodeB64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function spaceCodeInvalid(message: string): StorageCryptoError {
  return new StorageCryptoError('space-code-invalid', message)
}

/** 严格解码：字符集、长度、规范尾比特、重新编码逐一核对；不做任何 trim/容错。 */
function decodeB64UrlStrict(text: string, expectedBytes: number, label: string): Uint8Array {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw spaceCodeInvalid(`${label} is not base64url`)
  if (text.length !== Math.ceil((expectedBytes * 4) / 3)) throw spaceCodeInvalid(`${label} has the wrong length`)
  const standard = text.replace(/-/g, '+').replace(/_/g, '/')
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4)
  const bytes = fromBase64(padded)
  if (bytes.length !== expectedBytes) throw spaceCodeInvalid(`${label} decoded to the wrong size`)
  if (encodeB64Url(bytes) !== text) throw spaceCodeInvalid(`${label} is not canonical base64url`)
  return bytes
}

export function isValidSpaceId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    decodeSpaceId(value)
    return true
  } catch {
    return false
  }
}

/** spaceId（22 字符 base64url）→ 16 字节；非法抛 space-code-invalid */
export function decodeSpaceId(spaceId: string): Uint8Array {
  return decodeB64UrlStrict(spaceId, SPACE_ID_BYTES, 'spaceId')
}

export function isBlobId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

export function createSpace(): SpaceCredentials & { spaceCode: string } {
  const spaceId = encodeB64Url(randomBytes(SPACE_ID_BYTES))
  const spaceKey = randomBytes(SPACE_KEY_BYTES)
  return { spaceId, spaceKey, spaceCode: formatSpaceCode(spaceId, spaceKey) }
}

export function formatSpaceCode(spaceId: string, spaceKey: Uint8Array): string {
  decodeSpaceId(spaceId)
  if (!(spaceKey instanceof Uint8Array) || spaceKey.length !== SPACE_KEY_BYTES) {
    throw spaceCodeInvalid('spaceKey must be 32 bytes')
  }
  return `${SPACE_CODE_PREFIX}.${spaceId}.${encodeB64Url(spaceKey)}`
}

export function parseSpaceCode(input: string): SpaceCredentials {
  if (typeof input !== 'string') throw spaceCodeInvalid('space code must be a string')
  const match = /^BZS1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(input)
  if (!match) throw spaceCodeInvalid('space code has the wrong shape')
  const spaceId = match[1]!
  decodeB64UrlStrict(spaceId, SPACE_ID_BYTES, 'spaceId')
  const spaceKey = decodeB64UrlStrict(match[2]!, SPACE_KEY_BYTES, 'spaceKey')
  return { spaceId, spaceKey }
}

function assertSpace(spaceKey: Uint8Array, spaceId: string): Uint8Array {
  if (!(spaceKey instanceof Uint8Array) || spaceKey.length !== SPACE_KEY_BYTES) {
    throw spaceCodeInvalid('spaceKey must be 32 bytes')
  }
  return decodeSpaceId(spaceId)
}

/** HMAC-SHA256；多段按顺序拼接。WebCrypto 不可用抛 crypto-unavailable，不吞其它错误 */
export async function hmacSha256(key: Uint8Array, ...parts: Uint8Array[]): Promise<Uint8Array> {
  const subtle = requireSubtle()
  const imported = await subtle.importKey('raw', toArrayBuffer(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await subtle.sign('HMAC', imported, toArrayBuffer(concatBytes(parts)))
  return new Uint8Array(signature)
}

/**
 * 手写 HKDF-SHA256（RFC 5869）：`PRK = HMAC(salt, ikm)`；`T(i) = HMAC(PRK, T(i-1) || info || i)`。
 * 空 salt 按 RFC 5869 视为 HashLen(32) 个零字节（不是"不传 key"，WebCrypto 不接受零长 HMAC key）。
 * 不用 `subtle.deriveKey('HKDF')`，避开各 WebView 支持差异。length 默认 32（本设计只用 32）。
 */
export async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length = 32,
): Promise<Uint8Array> {
  if (!Number.isInteger(length) || length <= 0 || length > 255 * 32) {
    throw new RangeError('hkdf length must be an integer in (0, 8160]')
  }
  const effectiveSalt = salt.length === 0 ? new Uint8Array(32) : salt
  const prk = await hmacSha256(effectiveSalt, ikm)
  const blocks: Uint8Array[] = []
  let previous: Uint8Array = new Uint8Array(0)
  let total = 0
  for (let counter = 1; total < length; counter += 1) {
    previous = await hmacSha256(prk, previous, info, new Uint8Array([counter]))
    blocks.push(previous)
    total += previous.length
  }
  return concatBytes(blocks).subarray(0, length)
}

/** 内容地址：hex(HMAC(K_blobid, plaintext))；带密钥，存储方不能做已知明文探测 */
export async function blobIdFor(spaceKey: Uint8Array, spaceId: string, plaintext: Uint8Array): Promise<string> {
  const salt = assertSpace(spaceKey, spaceId)
  const key = await hkdfSha256(spaceKey, salt, utf8Encode('bz-sync/v1/blob-id'))
  return hexOf(await hmacSha256(key, plaintext))
}

export interface BlobSizeOptions {
  /** 明文上限（字节）；缺省/超过设计上限时按 MAX_FILE_BYTES（64MiB）。测试与按配置限流时可传更小的值 */
  limitBytes?: number
  /** 信封压缩算法；缺省 'none'（旧 BZSB1 格式）。`deflate` 产出版本化 BZSE1 信封 */
  alg?: EnvelopeCompression
  /** 解压后明文上限（字节）；缺省 = limitBytes。防 zip bomb：解压产物超过即拒绝 */
  maxPlaintextBytes?: number
}

function normalizeLimit(limitBytes: number | undefined): number {
  if (typeof limitBytes !== 'number' || !Number.isFinite(limitBytes)) return MAX_BLOB_BYTES
  return Math.max(0, Math.min(MAX_BLOB_BYTES, Math.floor(limitBytes)))
}

function algByte(alg: EnvelopeCompression): number {
  return alg === 'deflate' ? ALG_DEFLATE : ALG_NONE
}

function decompressPayload(payload: Uint8Array, alg: EnvelopeCompression, maxPlaintext: number): Uint8Array {
  if (alg === 'none') return payload
  // 防 zip bomb：预先按上限+1 分配输出缓冲，填到缓冲长度即视为被截断/超限，拒绝解压结果。
  const out = new Uint8Array(maxPlaintext + 1)
  let inflated: Uint8Array
  try {
    inflated = inflateSync(payload, { out }) as Uint8Array
  } catch {
    throw new StorageCryptoError('blob-format', 'deflate payload is invalid')
  }
  if (inflated.length > maxPlaintext) {
    throw new StorageCryptoError('blob-too-large', `decompressed plaintext exceeds ${maxPlaintext} bytes`)
  }
  return inflated
}

function blobIdKey(spaceKey: Uint8Array, spaceId: string, blobId: string): Promise<Uint8Array> {
  return hkdfSha256(spaceKey, decodeSpaceId(spaceId), utf8Encode(`bz-sync/v1/blob-enc|${blobId}`))
}

function blobAad(spaceId: string, blobId: string): Uint8Array {
  return utf8Encode(`bz-sync/v1/blob|${spaceId}|${blobId}`)
}

/**
 * 生成信封与对应 blobId。blobId 始终由原始明文派生（内容寻址，压缩与否不影响去重/寻址）。
 * - alg='none'（缺省）：旧版 `BZSB1 | iv | GCM(明文)`，兼容旧存储。
 * - alg='deflate'：版本化 `BZSE1 | version | alg | iv | GCM(deflate(明文))`。
 * 不吞加密过程中的非预期错误。
 */
export async function sealBlob(
  spaceKey: Uint8Array,
  spaceId: string,
  plaintext: Uint8Array,
  opts: BlobSizeOptions = {},
): Promise<{ blobId: string; bytes: Uint8Array }> {
  assertSpace(spaceKey, spaceId)
  const limit = normalizeLimit(opts.limitBytes)
  if (plaintext.length > limit) {
    throw new StorageCryptoError('blob-too-large', `plaintext is ${plaintext.length} bytes (limit ${limit})`)
  }
  const alg: EnvelopeCompression = opts.alg === 'deflate' ? 'deflate' : 'none'
  const payload: Uint8Array = alg === 'deflate' ? (deflateSync(plaintext, { level: 6 }) as Uint8Array) : plaintext
  const blobId = await blobIdFor(spaceKey, spaceId, plaintext)
  const key = await blobIdKey(spaceKey, spaceId, blobId)
  const subtle = requireSubtle()
  const iv = randomBytes(BLOB_IV_BYTES)
  const imported = await subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['encrypt'])
  const cipher = await subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(blobAad(spaceId, blobId)), tagLength: 128 },
    imported,
    toArrayBuffer(payload),
  )
  const ct = new Uint8Array(cipher)
  const bytes =
    alg === 'none'
      ? concatBytes([utf8Encode(BLOB_MAGIC), iv, ct])
      : concatBytes([
          utf8Encode(ENVELOPE_MAGIC),
          new Uint8Array([ENVELOPE_VERSION, algByte(alg)]),
          iv,
          ct,
        ])
  return { blobId, bytes }
}

/**
 * 解析并校验 blob：结构错 → blob-format；超限 → blob-too-large；AES-GCM 失败 → blob-decrypt；
 * 解密成功但重算地址 ≠ 给定 blobId → blob-hash-mismatch。只把 decrypt 调用归为 blob-decrypt。
 */
export async function openBlob(
  spaceKey: Uint8Array,
  spaceId: string,
  blobId: string,
  bytes: Uint8Array,
  opts: BlobSizeOptions = {},
): Promise<Uint8Array> {
  const salt = assertSpace(spaceKey, spaceId)
  if (!isBlobId(blobId)) throw new StorageCryptoError('blob-format', 'blobId is not 64 lowercase hex')
  if (!(bytes instanceof Uint8Array)) throw new StorageCryptoError('blob-format', 'blob is not a byte array')

  const legacyMagic = utf8Encode(BLOB_MAGIC)
  const envelopeMagic = utf8Encode(ENVELOPE_MAGIC)
  let alg: EnvelopeCompression = 'none'
  let headerBytes: number
  if (bytes.length >= legacyMagic.length && bytesEqual(bytes.subarray(0, legacyMagic.length), legacyMagic)) {
    headerBytes = legacyMagic.length + BLOB_IV_BYTES
  } else if (bytes.length >= envelopeMagic.length + 2 && bytesEqual(bytes.subarray(0, envelopeMagic.length), envelopeMagic)) {
    const version = bytes[envelopeMagic.length]!
    const algTag = bytes[envelopeMagic.length + 1]!
    if (version !== ENVELOPE_VERSION) throw new StorageCryptoError('blob-format', `unsupported envelope version ${version}`)
    if (algTag === ALG_DEFLATE) alg = 'deflate'
    else if (algTag !== ALG_NONE) throw new StorageCryptoError('blob-format', `unsupported compression alg ${algTag}`)
    headerBytes = envelopeMagic.length + 2 + BLOB_IV_BYTES
  } else {
    throw new StorageCryptoError('blob-format', 'blob has a bad magic')
  }

  const limit = normalizeLimit(opts.limitBytes)
  const maxPlaintext = normalizeLimit(opts.maxPlaintextBytes ?? limit)
  const minBytes = headerBytes + GCM_TAG_BYTES
  if (bytes.length < minBytes) throw new StorageCryptoError('blob-format', 'blob is shorter than header + tag')
  if (alg === 'none' && bytes.length - minBytes > limit) {
    throw new StorageCryptoError('blob-too-large', `ciphertext is ${bytes.length - minBytes} bytes of plaintext (limit ${limit})`)
  }
  const iv = bytes.subarray(headerBytes - BLOB_IV_BYTES, headerBytes)
  const cipher = bytes.subarray(headerBytes)
  const key = await blobIdKey(spaceKey, spaceId, blobId)
  const subtle = requireSubtle()
  const imported = await subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['decrypt'])
  let decrypted: ArrayBuffer
  try {
    decrypted = await subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(blobAad(spaceId, blobId)), tagLength: 128 },
      imported,
      toArrayBuffer(cipher),
    )
  } catch {
    // 只吞 AES-GCM 的认证/解密失败（错 key、错 AAD、密文被改）；前面的格式与密钥派生错误不在此列。
    throw new StorageCryptoError('blob-decrypt', 'blob decryption failed')
  }
  const payload = new Uint8Array(decrypted)
  const plaintext = decompressPayload(payload, alg, maxPlaintext)
  if (plaintext.length > limit) {
    throw new StorageCryptoError('blob-too-large', `plaintext is ${plaintext.length} bytes (limit ${limit})`)
  }
  const keyId = await hkdfSha256(spaceKey, salt, utf8Encode('bz-sync/v1/blob-id'))
  const actual = hexOf(await hmacSha256(keyId, plaintext))
  if (actual !== blobId) throw new StorageCryptoError('blob-hash-mismatch', 'decrypted content does not match its blobId')
  return plaintext
}

// ───────────────────────── 大 blob 分块布局（条目 10） ─────────────────────────

const PART_ENVELOPE_VERSION = 1

function partKey(spaceKey: Uint8Array, spaceId: string, blobId: string, partIndex: number): Promise<Uint8Array> {
  return hkdfSha256(
    spaceKey,
    decodeSpaceId(spaceId),
    utf8Encode(`bz-sync/v1/blob-part|${blobId}|${partIndex}`),
  )
}

function partAad(spaceId: string, blobId: string, partIndex: number): Uint8Array {
  return utf8Encode(`bz-sync/v1/blob-part|${spaceId}|${blobId}|${partIndex}`)
}

function indexKey(spaceKey: Uint8Array, spaceId: string, blobId: string): Promise<Uint8Array> {
  return hkdfSha256(spaceKey, decodeSpaceId(spaceId), utf8Encode(`bz-sync/v1/blob-index|${blobId}`))
}

function indexAad(spaceId: string, blobId: string): Uint8Array {
  return utf8Encode(`bz-sync/v1/blob-index|${spaceId}|${blobId}`)
}

/**
 * 密封单个分块：AAD 绑定 blobId 与 part 序号，防换块/重放。
 * 信封 `BZSP1 | version(1B) | alg(1B) | iv(12B) | 密文+tag`；alg 复用 BZSE1 的压缩标记（0 none / 1 deflate）。
 */
export async function sealBlobPart(
  spaceKey: Uint8Array,
  spaceId: string,
  blobId: string,
  partIndex: number,
  plaintext: Uint8Array,
  opts: BlobSizeOptions = {},
): Promise<{ bytes: Uint8Array }> {
  assertSpace(spaceKey, spaceId)
  if (!isBlobId(blobId)) throw new StorageCryptoError('blob-format', 'blobId is not 64 lowercase hex')
  if (!Number.isInteger(partIndex) || partIndex < 0) throw new StorageCryptoError('blob-format', 'part index is invalid')
  const limit = normalizeLimit(opts.limitBytes)
  if (plaintext.length > limit) throw new StorageCryptoError('blob-too-large', `part ${partIndex} is ${plaintext.length} bytes (limit ${limit})`)
  const alg: EnvelopeCompression = opts.alg === 'deflate' ? 'deflate' : 'none'
  const payload: Uint8Array = alg === 'deflate' ? (deflateSync(plaintext, { level: 6 }) as Uint8Array) : plaintext
  const key = await partKey(spaceKey, spaceId, blobId, partIndex)
  const subtle = requireSubtle()
  const iv = randomBytes(BLOB_IV_BYTES)
  const imported = await subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['encrypt'])
  const cipher = await subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(partAad(spaceId, blobId, partIndex)), tagLength: 128 },
    imported,
    toArrayBuffer(payload),
  )
  const ct = new Uint8Array(cipher)
  const bytes = concatBytes([
    utf8Encode(BLOB_PART_MAGIC),
    new Uint8Array([PART_ENVELOPE_VERSION, algByte(alg)]),
    iv,
    ct,
  ])
  return { bytes }
}

/**
 * 打开单个分块：校验信封/版本/算法 → GCM 解密（AAD 绑定 part 序号）→ 解压（上限防 zip bomb）。
 * 块长度/摘要由上层按索引描述校验；这里只负责密码学与格式。
 */
export async function openBlobPart(
  spaceKey: Uint8Array,
  spaceId: string,
  blobId: string,
  partIndex: number,
  bytes: Uint8Array,
  opts: BlobSizeOptions = {},
): Promise<Uint8Array> {
  assertSpace(spaceKey, spaceId)
  if (!isBlobId(blobId)) throw new StorageCryptoError('blob-format', 'blobId is not 64 lowercase hex')
  if (!Number.isInteger(partIndex) || partIndex < 0) throw new StorageCryptoError('blob-format', 'part index is invalid')
  if (!(bytes instanceof Uint8Array)) throw new StorageCryptoError('blob-format', 'part is not a byte array')

  const magic = utf8Encode(BLOB_PART_MAGIC)
  let alg: EnvelopeCompression = 'none'
  if (bytes.length >= magic.length + 2 && bytesEqual(bytes.subarray(0, magic.length), magic)) {
    const version = bytes[magic.length]!
    const algTag = bytes[magic.length + 1]!
    if (version !== PART_ENVELOPE_VERSION) throw new StorageCryptoError('blob-format', `unsupported part envelope version ${version}`)
    if (algTag === ALG_DEFLATE) alg = 'deflate'
    else if (algTag !== ALG_NONE) throw new StorageCryptoError('blob-format', `unsupported part compression alg ${algTag}`)
  } else {
    throw new StorageCryptoError('blob-format', 'part has a bad magic')
  }

  const headerBytes = magic.length + 2 + BLOB_IV_BYTES
  const limit = normalizeLimit(opts.limitBytes)
  const maxPlaintext = normalizeLimit(opts.maxPlaintextBytes ?? limit)
  if (bytes.length < headerBytes + GCM_TAG_BYTES) throw new StorageCryptoError('blob-format', 'part is shorter than header + tag')
  const iv = bytes.subarray(headerBytes - BLOB_IV_BYTES, headerBytes)
  const cipher = bytes.subarray(headerBytes)
  const key = await partKey(spaceKey, spaceId, blobId, partIndex)
  const subtle = requireSubtle()
  const imported = await subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['decrypt'])
  let decrypted: ArrayBuffer
  try {
    decrypted = await subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(partAad(spaceId, blobId, partIndex)), tagLength: 128 },
      imported,
      toArrayBuffer(cipher),
    )
  } catch {
    throw new StorageCryptoError('blob-decrypt', 'part decryption failed')
  }
  const payload = new Uint8Array(decrypted)
  const plaintext = decompressPayload(payload, alg, maxPlaintext)
  if (plaintext.length > limit) {
    throw new StorageCryptoError('blob-too-large', `part ${partIndex} plaintext is ${plaintext.length} bytes (limit ${limit})`)
  }
  return plaintext
}

/** 密封分块索引：索引 JSON 用 GCM 密封，AAD 绑定 spaceId/blobId；防止索引被篡改重定向分块。 */
export async function sealBlobIndex(
  spaceKey: Uint8Array,
  spaceId: string,
  blobId: string,
  jsonBytes: Uint8Array,
): Promise<{ bytes: Uint8Array }> {
  assertSpace(spaceKey, spaceId)
  if (!isBlobId(blobId)) throw new StorageCryptoError('blob-format', 'blobId is not 64 lowercase hex')
  const key = await indexKey(spaceKey, spaceId, blobId)
  const subtle = requireSubtle()
  const iv = randomBytes(BLOB_IV_BYTES)
  const imported = await subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['encrypt'])
  const cipher = await subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(indexAad(spaceId, blobId)), tagLength: 128 },
    imported,
    toArrayBuffer(jsonBytes),
  )
  return {
    bytes: concatBytes([utf8Encode(BLOB_INDEX_MAGIC), iv, new Uint8Array(cipher)]),
  }
}

/** 打开分块索引：GCM 校验 + 解密；返回索引 JSON 明文（解析与字段校验由上层完成）。 */
export async function openBlobIndex(
  spaceKey: Uint8Array,
  spaceId: string,
  blobId: string,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  assertSpace(spaceKey, spaceId)
  if (!isBlobId(blobId)) throw new StorageCryptoError('blob-format', 'blobId is not 64 lowercase hex')
  if (!(bytes instanceof Uint8Array)) throw new StorageCryptoError('blob-format', 'index is not a byte array')
  const magic = utf8Encode(BLOB_INDEX_MAGIC)
  if (bytes.length < magic.length + BLOB_IV_BYTES + GCM_TAG_BYTES) {
    throw new StorageCryptoError('blob-format', 'index is shorter than header + tag')
  }
  if (!bytesEqual(bytes.subarray(0, magic.length), magic)) throw new StorageCryptoError('blob-format', 'index has a bad magic')
  const iv = bytes.subarray(magic.length, magic.length + BLOB_IV_BYTES)
  const cipher = bytes.subarray(magic.length + BLOB_IV_BYTES)
  const key = await indexKey(spaceKey, spaceId, blobId)
  const subtle = requireSubtle()
  const imported = await subtle.importKey('raw', toArrayBuffer(key), { name: 'AES-GCM' }, false, ['decrypt'])
  try {
    const decrypted = await subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(indexAad(spaceId, blobId)), tagLength: 128 },
      imported,
      toArrayBuffer(cipher),
    )
    return new Uint8Array(decrypted)
  } catch {
    throw new StorageCryptoError('blob-decrypt', 'index decryption failed')
  }
}
