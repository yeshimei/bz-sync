/**
 * AWS SigV4（service=s3）纯函数实现：不依赖 obsidian / Node / npm；HMAC 用 WebCrypto（storage-crypto.hmacSha256），
 * SHA-256 用 core/hash（纯 TS）。只签 S3 需要的头：host（签但不发送）、x-amz-date、x-amz-content-sha256、
 * 可选 x-amz-security-token 与调用方传入的 content-type/range 等；content-length/authorization 从不参与签名。
 * 不把 secret/派生 key 写日志或错误；派生签名 key 仅按 (ak,date,region,service,sha256(secret)) 缓存在内存。
 */
import { utf8Encode } from '../core/bytes'
import { sha256 } from '../core/hash'
import { hmacSha256 } from './storage-crypto'

export interface SigV4Credentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  region: string
  /** 默认 's3' */
  service?: string
}

export interface SigV4Input {
  method: string
  url: string
  headers?: Record<string, string>
  body?: Uint8Array | string
  /** 指定签名时间（测试/时钟注入）；缺省 new Date() */
  now?: Date
}

export interface SigV4Result {
  /** 需要真正发送的头（不含 host / content-length；含 authorization、x-amz-date、x-amz-content-sha256、可选 session token 与调用方传入的头） */
  headers: Record<string, string>
  authorization: string
  signedHeaders: string
  canonicalRequest: string
  stringToSign: string
  signature: string
  amzDate: string
  payloadHash: string
}

const ALGORITHM = 'AWS4-HMAC-SHA256'
const MAX_CACHE_ENTRIES = 128
const derivedKeyCache = new Map<string, Promise<Uint8Array>>()

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i]!.toString(16).padStart(2, '0')
  return out
}

/** 字节/字符串的 SHA-256 hex（空 = e3b0c442…） */
export function sha256Hex(data: Uint8Array | string): string {
  return sha256(typeof data === 'string' ? utf8Encode(data) : data)
}

/** AWS URI-encode（RFC 3986  unreserved 以外全部百分号编码，大写 hex）；比 encodeURIComponent 多编码 ! ' ( ) * */
export function rfc3986Encode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

function decodePart(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** Canonical query：按原始 & 拆，key/value 解码后再 RFC3986 编码，按 (key,value) 编码后字符串排序；空值也带 = */
export function canonicalQueryString(search: string): string {
  const raw = search.startsWith('?') ? search.slice(1) : search
  if (!raw) return ''
  const pairs: Array<{ key: string; value: string }> = []
  for (const part of raw.split('&')) {
    if (part === '') continue
    const index = part.indexOf('=')
    const rawKey = index < 0 ? part : part.slice(0, index)
    const rawValue = index < 0 ? '' : part.slice(index + 1)
    pairs.push({ key: rfc3986Encode(decodePart(rawKey)), value: rfc3986Encode(decodePart(rawValue)) })
  }
  pairs.sort((a, b) => (a.key === b.key ? (a.value < b.value ? -1 : a.value > b.value ? 1 : 0) : a.key < b.key ? -1 : 1))
  return pairs.map((pair) => `${pair.key}=${pair.value}`).join('&')
}

/** Canonical URI：pathname 每段解码后再 AWS URI-encode，保留 '/' 与原样的空段 */
export function canonicalUri(pathname: string): string {
  if (!pathname) return '/'
  return pathname
    .split('/')
    .map((segment) => rfc3986Encode(decodePart(segment)))
    .join('/')
}

/** Canonical headers：小写、trim、内部空白折叠、按名排序；content-length / authorization 永不参与；host 参与 */
export function canonicalHeaders(headers: Record<string, string>): { canonical: string; signedHeaders: string } {
  const entries = new Map<string, string>()
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim().toLowerCase()
    if (!name || name === 'content-length' || name === 'authorization') continue
    entries.set(name, String(rawValue).trim().replace(/\s+/g, ' '))
  }
  const names = [...entries.keys()].sort()
  return {
    canonical: names.map((name) => `${name}:${entries.get(name)}\n`).join(''),
    signedHeaders: names.join(';'),
  }
}

/** x-amz-date：UTC `YYYYMMDDTHHMMSSZ` */
export function amzDateOf(date: Date): string {
  const pad = (value: number, size = 2): string => String(value).padStart(size, '0')
  return `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
}

export function clearSigV4Cache(): void {
  derivedKeyCache.clear()
}

async function signingKey(creds: SigV4Credentials, date: string, service: string): Promise<Uint8Array> {
  // 缓存 key 里用 sha256(secret) 而不是明文 secret；不同 secret 即使同 ak/date/region 也不会串用派生 key
  const cacheKey = `${creds.accessKeyId}\n${date}\n${creds.region}\n${service}\n${sha256Hex(creds.secretAccessKey)}`
  const cached = derivedKeyCache.get(cacheKey)
  if (cached) return cached
  const promise = (async (): Promise<Uint8Array> => {
    const kDate = await hmacSha256(utf8Encode(`AWS4${creds.secretAccessKey}`), utf8Encode(date))
    const kRegion = await hmacSha256(kDate, utf8Encode(creds.region))
    const kService = await hmacSha256(kRegion, utf8Encode(service))
    return hmacSha256(kService, utf8Encode('aws4_request'))
  })()
  if (derivedKeyCache.size >= MAX_CACHE_ENTRIES) derivedKeyCache.clear()
  derivedKeyCache.set(cacheKey, promise)
  // 失败不留在缓存里（下次重试）
  promise.catch(() => {
    derivedKeyCache.delete(cacheKey)
  })
  return promise
}

export async function signV4(input: SigV4Input, creds: SigV4Credentials): Promise<SigV4Result> {
  const url = new URL(input.url)
  const amzDate = amzDateOf(input.now ?? new Date())
  const date = amzDate.slice(0, 8)
  const service = creds.service ?? 's3'
  const payloadHash = input.body === undefined ? sha256Hex(new Uint8Array(0)) : sha256Hex(input.body)

  const sendHeaders: Record<string, string> = {}
  for (const [rawName, rawValue] of Object.entries(input.headers ?? {})) {
    const name = rawName.trim().toLowerCase()
    if (!name || name === 'host' || name === 'content-length' || name === 'authorization') continue
    sendHeaders[name] = rawValue
  }
  sendHeaders['x-amz-date'] = amzDate
  sendHeaders['x-amz-content-sha256'] = payloadHash
  if (creds.sessionToken) sendHeaders['x-amz-security-token'] = creds.sessionToken

  // host 必须进签名（用 URL 的 host，含非默认端口），但不放进实际发送头
  const { canonical, signedHeaders } = canonicalHeaders({ ...sendHeaders, host: url.host })
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQueryString(url.search),
    canonical,
    signedHeaders,
    payloadHash,
  ].join('\n')
  const scope = `${date}/${creds.region}/${service}/aws4_request`
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const key = await signingKey(creds, date, service)
  const signature = toHex(await hmacSha256(key, utf8Encode(stringToSign)))
  // 与 AWS 官方示例的 Authorization 头格式一致（逗号后无空格）
  const authorization = `${ALGORITHM} Credential=${creds.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`
  return {
    headers: { ...sendHeaders, authorization },
    authorization,
    signedHeaders,
    canonicalRequest,
    stringToSign,
    signature,
    amzDate,
    payloadHash,
  }
}
