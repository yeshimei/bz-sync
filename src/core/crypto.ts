/** 加密与随机：配对码、令牌、AES-GCM 信封。手机与桌面共用 WebCrypto。 */
import { concatBytes, fromBase64, toBase64, utf8Encode } from './bytes'
import { sha256 } from './hash'

function webCrypto(): Crypto | undefined {
  return typeof window !== 'undefined' ? window.crypto : undefined
}

export function hasWebCrypto(): boolean {
  return Boolean(webCrypto()?.subtle)
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  const c = webCrypto()
  if (!c?.getRandomValues) throw new Error('webcrypto-unavailable')
  c.getRandomValues(out)
  return out
}

export function randomHex(bytes: number): string {
  return [...randomBytes(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function sixDigitCode(): string {
  const n = new DataView(randomBytes(4).buffer).getUint32(0)
  return String(n % 1000000).padStart(6, '0')
}

/** 会话密钥 = SHA-256('bz-sync/v1/' + token)；令牌本身就是 32 字节随机串 */
export function keyFromToken(token: string): Uint8Array {
  return new Uint8Array(sha256(utf8Encode(`bz-sync/v1/${token}`)).match(/.{2}/g)!.map((h) => parseInt(h, 16)))
}

/** 配对阶段的密钥：用六位码派生，只在这个短暂窗口里保护令牌 */
export function keyFromPairCode(code: string): Uint8Array {
  return new Uint8Array(
    sha256(utf8Encode(`bz-sync/pair/${code}`)).match(/.{2}/g)!.map((h) => parseInt(h, 16)),
  )
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return copy.buffer
}

export async function aesGcmEncrypt(key: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  const subtle = webCrypto()?.subtle
  if (!subtle) throw new Error('webcrypto-unavailable')
  const iv = randomBytes(12)
  const imported = await subtle.importKey('raw', arrayBufferOf(key), { name: 'AES-GCM' }, false, ['encrypt'])
  const cipher = await subtle.encrypt({ name: 'AES-GCM', iv: arrayBufferOf(iv) }, imported, arrayBufferOf(plain))
  return concatBytes([iv, new Uint8Array(cipher)])
}

export async function aesGcmDecrypt(key: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  const subtle = webCrypto()?.subtle
  if (!subtle) throw new Error('webcrypto-unavailable')
  if (sealed.length <= 12) throw new Error('cipher-too-short')
  const iv = sealed.subarray(0, 12)
  const cipher = sealed.subarray(12)
  const imported = await subtle.importKey('raw', arrayBufferOf(key), { name: 'AES-GCM' }, false, ['decrypt'])
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: arrayBufferOf(iv) },
    imported,
    arrayBufferOf(cipher),
  )
  return new Uint8Array(plain)
}

/** PBKDF2-SHA256 派生密钥比特（一次性口令加密用）；WebCrypto 不可用时抛 webcrypto-unavailable。 */
export async function pbkdf2Sha256(
  secret: string,
  salt: Uint8Array,
  iterations: number,
  bits = 256,
): Promise<Uint8Array> {
  const subtle = webCrypto()?.subtle
  if (!subtle) throw new Error('webcrypto-unavailable')
  const base = await subtle.importKey('raw', arrayBufferOf(utf8Encode(secret)), 'PBKDF2', false, ['deriveBits'])
  const derived = await subtle.deriveBits(
    { name: 'PBKDF2', salt: arrayBufferOf(salt), iterations, hash: 'SHA-256' },
    base,
    bits,
  )
  return new Uint8Array(derived)
}

/** 常量时间比较（令牌鉴权用；长度不同直接判否） */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** 信封：加密时 `{v:1,e:1,n,d}`；不加密时就是原 JSON 字符串 */
export interface Sealed {
  v: 1
  e: 1
  n: string
  d: string
}

export async function sealValue(value: unknown, key: Uint8Array | null): Promise<string> {
  if (!key) return JSON.stringify(value)
  const plain = utf8Encode(JSON.stringify(value))
  const sealed = await aesGcmEncrypt(key, plain)
  return JSON.stringify({
    v: 1,
    e: 1,
    n: toBase64(sealed.subarray(0, 12)),
    d: toBase64(sealed.subarray(12)),
  })
}

export async function openValue<T>(text: string, key: Uint8Array | null): Promise<T> {
  if (!key) return JSON.parse(text) as T
  const parsed = JSON.parse(text) as Sealed
  if (parsed.v !== 1 || parsed.e !== 1) throw new Error('bad-envelope')
  const iv = fromBase64(parsed.n)
  const cipher = fromBase64(parsed.d)
  const plain = await aesGcmDecrypt(key, concatBytes([iv, cipher]))
  return JSON.parse(new TextDecoder().decode(plain)) as T
}
