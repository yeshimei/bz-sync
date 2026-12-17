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
