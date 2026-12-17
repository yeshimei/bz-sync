/**
 * 配对阶段的密码学：ECDH P-256 负责保密，六位码/二维码秘密只负责证明「你手里有码」。
 * 不再把六位码直接当 AES 密钥，避免抓到一次配对响应就能离线枚举。
 */
import { concatBytes, fromBase64, toBase64, utf8Encode } from './bytes'
import { randomBytes, timingSafeEqual } from './crypto'

function subtle(): SubtleCrypto {
  const c =
    typeof window !== 'undefined'
      ? window.crypto
      : (globalThis as unknown as { crypto?: Crypto }).crypto
  if (!c?.subtle) throw new Error('webcrypto-unavailable')
  return c.subtle
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return copy.buffer
}

export interface PairKeyPair {
  publicKey: string
  privateKey: CryptoKey
}

export async function createPairKeyPair(): Promise<PairKeyPair> {
  const pair = await subtle().generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  )
  const raw = await subtle().exportKey('raw', pair.publicKey)
  return { publicKey: toBase64(new Uint8Array(raw)), privateKey: pair.privateKey }
}

export async function derivePairSecret(privateKey: CryptoKey, peerPublicKey: string): Promise<Uint8Array> {
  const peer = await subtle().importKey(
    'raw',
    arrayBufferOf(fromBase64(peerPublicKey)),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  )
  const bits = await subtle().deriveBits({ name: 'ECDH', public: peer }, privateKey, 256)
  return new Uint8Array(bits)
}

export async function sha256Bytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest('SHA-256', arrayBufferOf(bytes)))
}

export async function hmacBase64(key: Uint8Array, text: string): Promise<string> {
  const imported = await subtle().importKey(
    'raw',
    arrayBufferOf(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await subtle().sign('HMAC', imported, arrayBufferOf(utf8Encode(text)))
  return toBase64(new Uint8Array(signature))
}

export function newPairSecret(): string {
  return toBase64(randomBytes(32))
}

export async function pairAuthKeyForCode(code: string): Promise<Uint8Array> {
  return sha256Bytes(utf8Encode(`bz-sync/pair-code/v2/${code}`))
}

/** 新 pair-lan 协议（12 位 Crockford Base32，约 60 bit 熵）：旧 pairAuthKeyForCode 的 6 位标签/语义保持不变。 */
export const PAIR_LAN_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const PAIR_LAN_CODE_LENGTH = 12
const PAIR_LAN_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{12}$/

/** 归一化用户输入：去空格/连字符、大写；必须为 12 位 Crockford Base32（无 I/L/O/U），否则返回 null。 */
export function normalizePairLanCode(input: string): string | null {
  const normalized = input.replace(/[-\s]/g, '').toUpperCase()
  return PAIR_LAN_CODE_RE.test(normalized) ? normalized : null
}

/** 目标弹层/输入提示显示用分组（XXXX-XXXX-XXXX）；协议传输始终用无连字符的规范 12 位码。 */
export function formatPairLanCode(code: string): string {
  const normalized = normalizePairLanCode(code) ?? code.toUpperCase().replace(/[^0-9A-HJKMNP-TV-Z]/g, '').slice(0, 12)
  return normalized.replace(/(.{4})(?=.)/g, '$1-')
}

/** 新协议独立 KDF 标签（域分离）：sha256('bz-sync/pair-lan-code/v1/' + 规范 12 位码)。 */
export async function pairLanAuthKeyForCode(code: string): Promise<Uint8Array> {
  const normalized = normalizePairLanCode(code)
  if (!normalized) throw new Error('bad-pair-lan-code')
  return sha256Bytes(utf8Encode(`bz-sync/pair-lan-code/v1/${normalized}`))
}

export async function pairAuthKeyForSecret(secret: string): Promise<Uint8Array> {
  const key = fromBase64(secret)
  if (key.length !== 32) throw new Error('bad-pair-secret')
  return key
}

export function pairTranscript(opts: {
  pairId: string
  salt: string
  serverPublicKey: string
  clientPublicKey: string
  authMode: 'code' | 'qr'
}): string {
  return `v2|${opts.pairId}|${opts.salt}|${opts.serverPublicKey}|${opts.clientPublicKey}|${opts.authMode}`
}

export async function makePairProof(key: Uint8Array, transcript: string): Promise<string> {
  return hmacBase64(key, `bz-sync/pair-proof/v2/${transcript}`)
}

export function verifyPairProof(expected: string, actual: string): boolean {
  return timingSafeEqual(expected, actual)
}

/** 新协议专用：目标/应答方用确认码派生的 authKey 对完整 transcript 做域分离 HMAC，证明其校验过确认码。旧 pair 不使用。 */
export async function makePairServerProof(authKey: Uint8Array, transcript: string): Promise<string> {
  return hmacBase64(authKey, `bz-sync/pair-lan-server-proof/v1/${transcript}`)
}

export function verifyPairServerProof(expected: string, actual: string): boolean {
  return timingSafeEqual(expected, actual)
}

export async function pairSessionKey(shared: Uint8Array, transcript: string): Promise<Uint8Array> {
  return sha256Bytes(concatBytes([shared, utf8Encode(`bz-sync/pair-key/v2/${transcript}`)]))
}
