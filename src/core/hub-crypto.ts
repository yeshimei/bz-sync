/**
 * Hub（`bz-hub/1`）设备端密码学原语：纯 core，无 IO / 无 obsidian / 无 Node-only API。
 * 只用 WebCrypto 的 HMAC-SHA256 与 AES-256-GCM（Obsidian 桌面/移动 WebView 可用），
 * 不依赖 `subtle.deriveKey('HKDF')`——HKDF 用 HMAC 按 RFC 5869 手写。
 *
 * 格式版本与标签（与 hub-design.md §5.1–§5.4 对应）：
 *  - HKDF-SHA256(VK, salt=空, info=<label>, L=32) → K_blob / K_nonce / K_meta / K_key / K_vaultMeta
 *  - blob   = "BZB1" || flags(0) || nonce(12) || AES-256-GCM(K_blob, nonce, P, AAD="bz-sync/hub/v1/blob|"||vaultId)
 *             nonce = HMAC-SHA256(K_nonce, "bz-sync/hub/v1/blob-nonce" || P)[0..12]
 *             blobId = base64url(SHA-256(blob))
 *  - metaC  = base64url("M1" || nonce(12 随机) || AES-256-GCM(K_meta, nonce, JSON(meta),
 *             AAD="bz-sync/hub/v1/meta|"||vaultId||"|"||key||"|"||v))
 *  - key    = base64url(HMAC-SHA256(K_key, "bz-sync/hub/v1/key" || logicalKey)).slice(0, 22)
 *  - vaultmeta 明文 {name, createdAt, format:'bz-hub/1', minClient}：
 *             "BZB1" || 0 || nonce || AES-256-GCM(K_vaultMeta, nonce, P, AAD="bz-sync/hub/v1/vault-meta|"||vaultId)
 *             nonce 与 blob 同一公式；解不开即 VK 不对。
 */
import { bytesEqual, concatBytes, utf8Decode, utf8Encode } from './bytes'
import { randomBytes } from './crypto'
import { sha256 } from './hash'
import {
  canonicalHubVaultMetaJson,
  fromBase64Url,
  HUB_ENTRY_KEY_LENGTH,
  HUB_MAX_ENVELOPE_BYTES,
  HUB_MAX_META_BYTES,
  HUB_MAX_PLAIN_BYTES,
  HUB_SECRET_BYTES,
  HUB_VAULT_META_KEY,
  isHubEntryKey,
  isHubEntryMeta,
  isHubInviteId,
  isHubInviteSecret,
  isHubVaultId,
  isHubVaultMeta,
  toBase64Url,
  type HubEntryMeta,
  type HubVaultMeta,
} from './hub-protocol'

/** design §5.1 的五个 HKDF 标签 */
export const HUB_KEY_LABEL = {
  blob: 'bz-sync/hub/v1/blob',
  blobNonce: 'bz-sync/hub/v1/blob-nonce',
  meta: 'bz-sync/hub/v1/meta',
  key: 'bz-sync/hub/v1/key',
  vaultMeta: 'bz-sync/hub/v1/vault-meta',
} as const

export type HubKeyLabel = (typeof HUB_KEY_LABEL)[keyof typeof HUB_KEY_LABEL]

export const HUB_KEY_BYTES = 32

function webCrypto(): Crypto | undefined {
  if (typeof window !== 'undefined' && window.crypto) return window.crypto
  // Node 22（hub 服务端/测试）有全局 WebCrypto；不用 globalThis，避免 obsidianmd/no-global-this。
  return typeof crypto !== 'undefined' ? crypto : undefined
}

function subtle(): SubtleCrypto {
  const s = webCrypto()?.subtle
  if (!s) throw new Error('webcrypto-unavailable')
  return s
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return copy.buffer
}

async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const imported = await subtle().importKey(
    'raw',
    arrayBufferOf(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return new Uint8Array(await subtle().sign('HMAC', imported, arrayBufferOf(data)))
}

function sha256Bytes(bytes: Uint8Array): Uint8Array {
  const text = sha256(bytes)
  const out = new Uint8Array(text.length / 2)
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16)
  return out
}

async function aesGcmSeal(
  key: Uint8Array,
  nonce: Uint8Array,
  plain: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const imported = await subtle().importKey('raw', arrayBufferOf(key), { name: 'AES-GCM' }, false, [
    'encrypt',
  ])
  const cipher = await subtle().encrypt(
    {
      name: 'AES-GCM',
      iv: arrayBufferOf(nonce),
      additionalData: arrayBufferOf(aad),
      tagLength: 128,
    },
    imported,
    arrayBufferOf(plain),
  )
  return new Uint8Array(cipher)
}

async function aesGcmOpen(
  sub: SubtleCrypto,
  key: Uint8Array,
  nonce: Uint8Array,
  cipherAndTag: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const imported = await sub.importKey('raw', arrayBufferOf(key), { name: 'AES-GCM' }, false, [
    'decrypt',
  ])
  const plain = await sub.decrypt(
    {
      name: 'AES-GCM',
      iv: arrayBufferOf(nonce),
      additionalData: arrayBufferOf(aad),
      tagLength: 128,
    },
    imported,
    arrayBufferOf(cipherAndTag),
  )
  return new Uint8Array(plain)
}

/** 只把 WebCrypto 的认证失败（OperationError）映射成 decrypt-failed；环境/其它异常原样抛出。 */
function isWebCryptoOperationError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'OperationError'
}

function assertVaultKey(vk: Uint8Array): void {
  if (vk.length !== HUB_SECRET_BYTES) throw new Error('bad-vault-key')
}

function assertVaultId(vaultId: string): void {
  if (!isHubVaultId(vaultId)) throw new Error('bad-vault-id')
}

/** `vkCheck` 的域分离标签（H0 M-4：derived 复用参数绑定来源 VK）。 */
const DERIVED_CHECK_CONTEXT = 'bz-sync/hub/v1/derived-check'

/** 从 VK 派生的五把 32 字节密钥（只在设备端内存里）。 */
export interface HubDerivedKeys {
  readonly blob: Uint8Array
  readonly blobNonce: Uint8Array
  readonly meta: Uint8Array
  readonly key: Uint8Array
  readonly vaultMeta: Uint8Array
  /** `HMAC-SHA256(K_key, "bz-sync/hub/v1/derived-check" || vk)[0..16]`：把缓存对象绑定回来源 VK。 */
  readonly vkCheck: Uint8Array
}

function bytesEqualConstantTime(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

/** 使用预派生 key 前校验它确实来自这个 VK；错配抛 `derived-key-mismatch`（H0 M-4）。 */
async function verifyDerived(vk: Uint8Array, derived: HubDerivedKeys): Promise<HubDerivedKeys> {
  assertVaultKey(vk)
  if (derived.key?.length !== HUB_KEY_BYTES || derived.vkCheck?.length !== 16) {
    throw new Error('derived-key-mismatch')
  }
  const expected = (
    await hmacSha256(
      derived.key,
      concatBytes([utf8Encode(DERIVED_CHECK_CONTEXT), vk]),
    )
  ).slice(0, 16)
  if (!bytesEqualConstantTime(derived.vkCheck, expected)) throw new Error('derived-key-mismatch')
  return derived
}

/**
 * RFC 5869 HKDF-SHA256（HMAC 手写 Extract + Expand）。
 * `salt` 为空（undefined/null/零长）时按 RFC 用 32 字节零盐；`info` 允许字符串（UTF-8）。
 */
export async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array | null | undefined,
  info: string | Uint8Array,
  length = HUB_KEY_BYTES,
): Promise<Uint8Array> {
  if (!Number.isInteger(length) || length < 1 || length > 255 * 32) throw new Error('hkdf-bad-length')
  const saltBytes = salt && salt.length > 0 ? salt : new Uint8Array(32)
  const prk = await hmacSha256(saltBytes, ikm)
  const infoBytes = typeof info === 'string' ? utf8Encode(info) : info
  const blocks = Math.ceil(length / 32)
  const out = new Uint8Array(blocks * 32)
  let prev: Uint8Array = new Uint8Array(0)
  for (let i = 1; i <= blocks; i += 1) {
    prev = await hmacSha256(prk, concatBytes([prev, infoBytes, new Uint8Array([i])]))
    out.set(prev, (i - 1) * 32)
  }
  return out.slice(0, length)
}

/** HKDF(VK, salt=空, info=label) → 32 字节（`length` 仅供测试/后续分块扩展，默认 32）。 */
export async function deriveHubKey(
  vk: Uint8Array,
  label: HubKeyLabel,
  length = HUB_KEY_BYTES,
): Promise<Uint8Array> {
  assertVaultKey(vk)
  return hkdfSha256(vk, new Uint8Array(0), label, length)
}

/** 一次派生 design §5.1 的全部五把 key（并带上来来源 VK 的 vkCheck）；VK 必须是 32 字节。 */
export async function deriveHubKeys(vk: Uint8Array): Promise<HubDerivedKeys> {
  assertVaultKey(vk)
  const [blob, blobNonce, meta, key, vaultMeta] = await Promise.all([
    deriveHubKey(vk, HUB_KEY_LABEL.blob),
    deriveHubKey(vk, HUB_KEY_LABEL.blobNonce),
    deriveHubKey(vk, HUB_KEY_LABEL.meta),
    deriveHubKey(vk, HUB_KEY_LABEL.key),
    deriveHubKey(vk, HUB_KEY_LABEL.vaultMeta),
  ])
  const vkCheck = (
    await hmacSha256(key, concatBytes([utf8Encode(DERIVED_CHECK_CONTEXT), vk]))
  ).slice(0, 16)
  return { blob, blobNonce, meta, key, vaultMeta, vkCheck }
}

// ---------------------------------------------------------------------------
// 确定性 blob 封包（hub-design §5.2）
// ---------------------------------------------------------------------------

/** 封包结果：`bytes` 是上传给 hub 的完整密文（含头与 tag），`blobId` 按密文寻址。 */
export interface SealedHubBlob {
  blobId: string
  bytes: Uint8Array
}

/** BZB1 头：魔数 4B + flags 1B（v1 只允许 0=none；压缩将来才加）+ 确定性 nonce 12B */
const BLOB_MAGIC = Uint8Array.from([0x42, 0x5a, 0x42, 0x31])
const BLOB_FLAG_NONE = 0
const BLOB_NONCE_LEN = 12
const GCM_TAG_LEN = 16
const BLOB_HEADER_LEN = 4 + 1 + BLOB_NONCE_LEN

function blobAad(vaultId: string): Uint8Array {
  return utf8Encode(`bz-sync/hub/v1/blob|${vaultId}`)
}

/** BZB1 容器的公共头解析：`"BZB1" || flags(0) || nonce(12) || cipher||tag`。 */
function bzb1Parts(envelope: Uint8Array): { nonce: Uint8Array; cipher: Uint8Array } {
  if (envelope.length > HUB_MAX_ENVELOPE_BYTES) throw new Error('blob-too-large')
  if (envelope.length < BLOB_HEADER_LEN + GCM_TAG_LEN) throw new Error('bad-blob-envelope')
  if (!bytesEqual(envelope.subarray(0, 4), BLOB_MAGIC)) throw new Error('bad-blob-envelope')
  if (envelope[4] !== BLOB_FLAG_NONE) throw new Error('bad-blob-flags')
  return {
    nonce: envelope.subarray(5, BLOB_HEADER_LEN),
    cipher: envelope.subarray(BLOB_HEADER_LEN),
  }
}

/** `base64url(SHA-256(envelope))`（32 字节 → 43 字符，无填充）。 */
export function hubBlobId(envelope: Uint8Array): string {
  return toBase64Url(sha256Bytes(envelope))
}

/**
 * 封包一段明文：同一 VK、同一 vault、同一明文 → 同一密文与 blobId（确定性 nonce）。
 * AAD 只绑 vaultId（不绑路径），同内容可去重；防调包靠 meta 里的明文哈希。
 */
export async function sealHubBlob(
  vk: Uint8Array,
  vaultId: string,
  plain: Uint8Array,
  derived?: HubDerivedKeys,
): Promise<SealedHubBlob> {
  assertVaultKey(vk)
  assertVaultId(vaultId)
  if (plain.length > HUB_MAX_PLAIN_BYTES) throw new Error('blob-too-large')
  const keys = derived ? await verifyDerived(vk, derived) : await deriveHubKeys(vk)
  const nonce = (
    await hmacSha256(
      keys.blobNonce,
      concatBytes([utf8Encode(HUB_KEY_LABEL.blobNonce), plain]),
    )
  ).slice(0, BLOB_NONCE_LEN)
  const cipher = await aesGcmSeal(keys.blob, nonce, plain, blobAad(vaultId))
  const bytes = concatBytes([BLOB_MAGIC, Uint8Array.of(BLOB_FLAG_NONE), nonce, cipher])
  return { blobId: hubBlobId(bytes), bytes }
}

/** 解包并认证；头/flags/尾部任一字节被改、换 VK 或换 vaultId 都会失败。 */
export async function openHubBlob(
  vk: Uint8Array,
  vaultId: string,
  envelope: Uint8Array,
  derived?: HubDerivedKeys,
): Promise<Uint8Array> {
  assertVaultKey(vk)
  assertVaultId(vaultId)
  const { nonce, cipher } = bzb1Parts(envelope)
  const keys = derived ? await verifyDerived(vk, derived) : await deriveHubKeys(vk)
  const sub = subtle()
  try {
    return await aesGcmOpen(sub, keys.blob, nonce, cipher, blobAad(vaultId))
  } catch (err) {
    if (isWebCryptoOperationError(err)) throw new Error('blob-decrypt-failed')
    throw err
  }
}

// ---------------------------------------------------------------------------
// 条目伪名与 meta AEAD（hub-design §4.2 / §5.3）
// ---------------------------------------------------------------------------

/**
 * 条目伪名：`base64url(HMAC-SHA256(K_key, "bz-sync/hub/v1/key" || logicalKey)).slice(0, 22)`。
 * logicalKey 见 `hubFileLogicalKey` / `hubRecordLogicalKey`；hub 只把它当不透明主键。
 */
export async function hubEntryKey(
  vk: Uint8Array,
  logicalKey: string,
  derived?: HubDerivedKeys,
): Promise<string> {
  assertVaultKey(vk)
  const kKey = derived ? (await verifyDerived(vk, derived)).key : await deriveHubKey(vk, HUB_KEY_LABEL.key)
  const mac = await hmacSha256(
    kKey,
    concatBytes([utf8Encode(HUB_KEY_LABEL.key), utf8Encode(logicalKey)]),
  )
  // design §4.2：base64url(HMAC) 取前 22 个字符（约 128 bit）作为不透明主键。
  return toBase64Url(mac).slice(0, HUB_ENTRY_KEY_LENGTH)
}

export interface HubSealMetaInput {
  vaultId: string
  /** 条目伪名（base64url 22 字符或 `_vaultmeta`） */
  key: string
  /** 条目版本 = expectRev + 1，绑定进 AAD */
  v: number
  meta: HubEntryMeta
}

export interface HubOpenMetaInput {
  vaultId: string
  key: string
  v: number
  metaC: string
}

/** M1 容器：2B 魔数 + 12B 随机 nonce + cipher||tag（16B） */
const META_MAGIC = utf8Encode('M1')
const META_NONCE_LEN = 12
const META_HEADER_LEN = 2 + META_NONCE_LEN

function metaAad(vaultId: string, key: string, v: number): Uint8Array {
  return utf8Encode(`bz-sync/hub/v1/meta|${vaultId}|${key}|${v}`)
}

function assertMetaInput(vaultId: string, key: string, v: number): void {
  assertVaultId(vaultId)
  if (!isHubEntryKey(key)) throw new Error('bad-entry-key')
  if (!Number.isSafeInteger(v) || v < 1) throw new Error('bad-entry-v')
}

/** `_vaultmeta` 是保留键：它只能用 k:'v' 的 meta；k:'v' 也只能挂在 `_vaultmeta` 上（H0 M-2）。 */
function assertEntryMetaForKey(key: string, meta: HubEntryMeta): void {
  if ((key === HUB_VAULT_META_KEY) !== (meta.k === 'v')) throw new Error('bad-meta')
}

/**
 * `metaC = base64url("M1" || nonce(12 随机) || AES-256-GCM(K_meta, nonce, JSON(meta),
 *          AAD="bz-sync/hub/v1/meta|"||vaultId||"|"||key||"|"||v))`。
 */
export async function sealHubMeta(
  vk: Uint8Array,
  input: HubSealMetaInput,
  derived?: HubDerivedKeys,
): Promise<string> {
  assertVaultKey(vk)
  assertMetaInput(input.vaultId, input.key, input.v)
  if (!isHubEntryMeta(input.meta)) throw new Error('bad-meta')
  assertEntryMetaForKey(input.key, input.meta)
  const plain = utf8Encode(JSON.stringify(input.meta))
  // 加密前按容器长度精确预检（base64url 无填充长度 = ceil(bytes*4/3)）：超限的 meta 不进入随机数/派生/加密。
  const encodedLength = Math.ceil(
    ((META_HEADER_LEN + GCM_TAG_LEN + plain.length) * 4) / 3,
  )
  if (encodedLength > HUB_MAX_META_BYTES) throw new Error('meta-too-large')
  const nonce = randomBytes(META_NONCE_LEN)
  const keys = derived ? await verifyDerived(vk, derived) : await deriveHubKeys(vk)
  const cipher = await aesGcmSeal(
    keys.meta,
    nonce,
    plain,
    metaAad(input.vaultId, input.key, input.v),
  )
  return toBase64Url(concatBytes([META_MAGIC, nonce, cipher]))
}

/** 解开并校验 meta 形状；换 VK / vaultId / key / v 或改一个字节都会被 AEAD 拒绝。 */
export async function openHubMeta(
  vk: Uint8Array,
  input: HubOpenMetaInput,
  derived?: HubDerivedKeys,
): Promise<HubEntryMeta> {
  assertVaultKey(vk)
  assertMetaInput(input.vaultId, input.key, input.v)
  if (input.metaC.length > HUB_MAX_META_BYTES) throw new Error('meta-too-large')
  const raw = fromBase64Url(input.metaC)
  if (!raw || raw.length < META_HEADER_LEN + GCM_TAG_LEN) throw new Error('bad-meta-envelope')
  if (!bytesEqual(raw.subarray(0, 2), META_MAGIC)) throw new Error('bad-meta-envelope')
  const nonce = raw.subarray(2, META_HEADER_LEN)
  const cipher = raw.subarray(META_HEADER_LEN)
  const keys = derived ? await verifyDerived(vk, derived) : await deriveHubKeys(vk)
  const sub = subtle()
  let plain: Uint8Array
  try {
    plain = await aesGcmOpen(sub, keys.meta, nonce, cipher, metaAad(input.vaultId, input.key, input.v))
  } catch (err) {
    if (isWebCryptoOperationError(err)) throw new Error('meta-decrypt-failed')
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(utf8Decode(plain))
  } catch {
    throw new Error('bad-meta')
  }
  if (!isHubEntryMeta(parsed)) throw new Error('bad-meta')
  assertEntryMetaForKey(input.key, parsed)
  return parsed
}

// ---------------------------------------------------------------------------
// `_vaultmeta` 库信息（hub-design §5.4）与入网证明（§5.5）
// ---------------------------------------------------------------------------

/**
 * 封 `_vaultmeta` 的 blob：与内容 blob 同一 BZB1 容器/确定性 nonce，但用 K_vaultMeta + 独立 AAD。
 * 明文 `{name, createdAt, format:'bz-hub/1', minClient}`；blobId 照常按整个 envelope 取 SHA-256。
 */
export async function sealHubVaultMeta(
  vk: Uint8Array,
  vaultId: string,
  meta: HubVaultMeta,
  derived?: HubDerivedKeys,
): Promise<SealedHubBlob> {
  assertVaultKey(vk)
  assertVaultId(vaultId)
  if (!isHubVaultMeta(meta)) throw new Error('bad-vault-meta')
  const keys = derived ? await verifyDerived(vk, derived) : await deriveHubKeys(vk)
  const plain = utf8Encode(canonicalHubVaultMetaJson(meta))
  if (plain.length > HUB_MAX_PLAIN_BYTES) throw new Error('blob-too-large')
  const nonce = (
    await hmacSha256(
      keys.blobNonce,
      concatBytes([utf8Encode(HUB_KEY_LABEL.blobNonce), plain]),
    )
  ).slice(0, BLOB_NONCE_LEN)
  const aad = utf8Encode(`bz-sync/hub/v1/vault-meta|${vaultId}`)
  const cipher = await aesGcmSeal(keys.vaultMeta, nonce, plain, aad)
  const bytes = concatBytes([BLOB_MAGIC, Uint8Array.of(BLOB_FLAG_NONE), nonce, cipher])
  return { blobId: hubBlobId(bytes), bytes }
}

/** 解不开（wrong VK / wrong vaultId / 篡改）→ `vault-meta-decrypt-failed`；这是新设备校验 VK 的方式。 */
export async function openHubVaultMeta(
  vk: Uint8Array,
  vaultId: string,
  envelope: Uint8Array,
  derived?: HubDerivedKeys,
): Promise<HubVaultMeta> {
  assertVaultKey(vk)
  assertVaultId(vaultId)
  const { nonce, cipher } = bzb1Parts(envelope)
  const keys = derived ? await verifyDerived(vk, derived) : await deriveHubKeys(vk)
  const sub = subtle()
  let plain: Uint8Array
  try {
    plain = await aesGcmOpen(
      sub,
      keys.vaultMeta,
      nonce,
      cipher,
      utf8Encode(`bz-sync/hub/v1/vault-meta|${vaultId}`),
    )
  } catch (err) {
    if (isWebCryptoOperationError(err)) throw new Error('vault-meta-decrypt-failed')
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(utf8Decode(plain))
  } catch {
    throw new Error('bad-vault-meta')
  }
  if (!isHubVaultMeta(parsed)) throw new Error('bad-vault-meta')
  return parsed
}

/**
 * 入网证明：`base64url(HMAC-SHA256(inviteSecret, "bz-sync/hub/enroll/v1|"||vaultId||"|"||inviteId||"|"||deviceId))`。
 * `inviteSecret` 是深链/响应里的 32B base64url 字符串。
 */
export async function hubEnrollProof(
  inviteSecret: string,
  vaultId: string,
  inviteId: string,
  deviceId: string,
): Promise<string> {
  if (!isHubInviteSecret(inviteSecret)) throw new Error('bad-invite-secret')
  assertVaultId(vaultId)
  if (!isHubInviteId(inviteId)) throw new Error('bad-invite-id')
  // 证明原文用 "|" 拼接：deviceId 不允许含分隔符（inviteId 已被限制为 base64url 字符）。
  if (!deviceId || deviceId.length > 256 || deviceId.includes('|')) throw new Error('bad-device-id')
  const secret = fromBase64Url(inviteSecret)
  if (!secret) throw new Error('bad-invite-secret')
  const mac = await hmacSha256(
    secret,
    utf8Encode(`bz-sync/hub/enroll/v1|${vaultId}|${inviteId}|${deviceId}`),
  )
  return toBase64Url(mac)
}
