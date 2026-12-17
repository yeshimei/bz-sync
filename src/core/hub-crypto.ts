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
import { concatBytes, utf8Encode } from './bytes'
import { HUB_SECRET_BYTES } from './hub-protocol'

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
  return (globalThis as unknown as { crypto?: Crypto }).crypto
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

function assertVaultKey(vk: Uint8Array): void {
  if (vk.length !== HUB_SECRET_BYTES) throw new Error('bad-vault-key')
}

/** 从 VK 派生的五把 32 字节密钥（只在设备端内存里） */
export interface HubDerivedKeys {
  blob: Uint8Array
  blobNonce: Uint8Array
  meta: Uint8Array
  key: Uint8Array
  vaultMeta: Uint8Array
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

/** 一次派生 design §5.1 的全部五把 key；VK 必须是 32 字节。 */
export async function deriveHubKeys(vk: Uint8Array): Promise<HubDerivedKeys> {
  assertVaultKey(vk)
  const [blob, blobNonce, meta, key, vaultMeta] = await Promise.all([
    deriveHubKey(vk, HUB_KEY_LABEL.blob),
    deriveHubKey(vk, HUB_KEY_LABEL.blobNonce),
    deriveHubKey(vk, HUB_KEY_LABEL.meta),
    deriveHubKey(vk, HUB_KEY_LABEL.key),
    deriveHubKey(vk, HUB_KEY_LABEL.vaultMeta),
  ])
  return { blob, blobNonce, meta, key, vaultMeta }
}
