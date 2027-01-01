/**
 * S3 兼容对象存储的 RemoteStore 实现（SigV4、单 PUT、ListObjectsV2 分页、错误分类）。
 * - 不依赖 obsidian/Node/npm；HTTP 由注入的 RawHttpFn 发（main 用 requestUrl 适配）。
 * - host 参与签名但不出现在发送头（网络栈生成）；content-length 不签；x-amz-content-sha256 = 真实 body 哈希。
 * - 不做 multipart/断点/自定义 CA；对象单次 PUT（≤64MiB 由引擎限制）。
 * - 错误只带状态/短码/S3 Code，不含 Authorization/secret/响应体原文。
 * - 时钟偏差：S3 返回 RequestTimeTooSkewed/RequestExpired → clock-skew；或 400/401/403 错误响应的 Date 头与
 *   本机时钟相差 >15 分钟 → clock-skew（只提示，不自动改时钟/不重试）。200/404 不因 Date 偏差误报。
 */
import { utf8Decode, utf8Encode } from '../core/bytes'
import { randomHex } from '../core/crypto'
import type { RawHttpFn, RawHttpResponse } from './raw-http'
import {
  RemoteError,
  classifyTransportError,
  headerValue,
  parseRetryAfter,
  withRetry,
  withTimeout,
  type ConditionalPutOptions,
  type PutConditionalResult,
  type RemoteErrorCode,
  type RemoteObject,
  type RemoteObjectMeta,
  type RemoteStore,
  type RetryOptions,
} from './remote-store'
import { rfc3986Encode, signV4, type SigV4Credentials } from './sigv4'
import { normalizeEtag, parseXmlDocument, resolveXmlLimits, type XmlLimits, type XmlNode } from './webdav-store'

export interface S3StoreOptions {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  /** 默认 'path'（MinIO/R2 需要）；'virtual' = bucket.host/key（AWS 常用） */
  urlStyle?: 'path' | 'virtual'
  http: RawHttpFn
  timeoutMs?: number
  retry?: RetryOptions
  now?: () => number
  /** XML 解析上限（缺省 DEFAULT_XML_LIMITS；只可调小） */
  limits?: Partial<XmlLimits>
  /** 单页最大 key 数（默认 1000，最大 1000） */
  maxKeys?: number
  /** 单次 list 累计对象上限（默认 10000） */
  maxListObjects?: number
  /** 单次 list 翻页上限（默认 50） */
  maxListPages?: number
  /** 时钟偏差阈值 ms（默认 15 分钟） */
  clockSkewMs?: number
}

const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_KEYS = 1000
const MAX_KEYS_LIMIT = 1000
const DEFAULT_MAX_LIST_OBJECTS = 10_000
const DEFAULT_MAX_LIST_PAGES = 50
const DEFAULT_CLOCK_SKEW_MS = 15 * 60 * 1000
const MAX_KEY_LENGTH = 4096
const MAX_PREFIX_LENGTH = 2048

function positiveInt(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.floor(value), max)
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

function parseEndpoint(raw: string): URL {
  let url: URL
  try {
    url = new URL(String(raw ?? ''))
  } catch {
    throw new RemoteError('bad-url', 'invalid s3 endpoint')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RemoteError('bad-url', 's3 endpoint must be http(s)')
  if (url.username || url.password || url.search || url.hash) {
    throw new RemoteError('bad-url', 's3 endpoint must not contain credentials, query or hash')
  }
  return url
}

function validateKey(key: unknown): string {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) throw new RemoteError('bad-key', 'invalid s3 object key')
  if (key.startsWith('/') || key.endsWith('/') || key.includes('\\')) throw new RemoteError('bad-key', 'invalid s3 object key')
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) throw new RemoteError('bad-key', 'invalid s3 object key')
  }
  for (const segment of key.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') throw new RemoteError('bad-key', 'invalid s3 object key')
  }
  return key
}

function validatePrefix(prefix: unknown): string {
  if (typeof prefix !== 'string' || prefix.length > MAX_PREFIX_LENGTH) throw new RemoteError('bad-key', 'invalid s3 list prefix')
  if (prefix.startsWith('/') || prefix.includes('\\')) throw new RemoteError('bad-key', 'invalid s3 list prefix')
  for (let i = 0; i < prefix.length; i += 1) {
    const code = prefix.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) throw new RemoteError('bad-key', 'invalid s3 list prefix')
  }
  for (const segment of prefix.split('/')) {
    if (segment === '.' || segment === '..') throw new RemoteError('bad-key', 'invalid s3 list prefix')
  }
  return prefix
}

function childOf(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((child) => child.name === name)
}

function childText(node: XmlNode, name: string): string | undefined {
  const child = childOf(node, name)
  return child === undefined ? undefined : child.text
}

function buildQuery(params: Array<[string, string]>): string {
  const encoded = params.map(([key, value]) => [rfc3986Encode(key), rfc3986Encode(value)] as const)
  encoded.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
  return encoded.map(([key, value]) => `${key}=${value}`).join('&')
}

interface MappedError {
  code: RemoteErrorCode
}

/** S3 错误 XML Code + HTTP 状态 → 内部安全短码 */
function mapS3Error(status: number, code: string): MappedError {
  switch (code) {
    case 'SignatureDoesNotMatch':
    case 'InvalidAccessKeyId':
    case 'AuthorizationHeaderMalformed':
    case 'InvalidSignatureException':
      return { code: 'signature-mismatch' }
    case 'AccessDenied':
    case 'AllAccessDisabled':
      return { code: 'access-denied' }
    case 'RequestTimeTooSkewed':
    case 'RequestExpired':
      return { code: 'clock-skew' }
    case 'SlowDown':
      return { code: 'slow-down' }
    case 'Throttling':
    case 'TooManyRequests':
      return { code: 'rate-limited' }
    case 'InvalidBucketName':
    case 'InvalidArgument':
    case 'InvalidRequest':
      return { code: 'bad-request' }
    case 'NoSuchBucket':
    case 'NoSuchKey':
      return { code: status === 404 ? 'not-found' : 'bad-request' }
    default:
      break
  }
  if (status === 401) return { code: 'unauthorized' }
  if (status === 403) return { code: 'forbidden' }
  if (status === 404) return { code: 'not-found' }
  if (status === 429) return { code: 'rate-limited' }
  if (status === 503) return { code: 'slow-down' }
  if (status >= 500) return { code: 'server-error' }
  if (status === 400) return { code: 'bad-request' }
  return { code: `http-${status}` }
}

export class S3Store implements RemoteStore {
  readonly kind = 's3' as const
  private readonly http: RawHttpFn
  private readonly region: string
  private readonly bucket: string
  private readonly accessKeyId: string
  private readonly secretAccessKey: string
  private readonly sessionToken: string | undefined
  private readonly urlStyle: 'path' | 'virtual'
  private readonly endpointBase: string
  private readonly virtualBase: string
  private readonly timeoutMs: number
  private readonly retry: RetryOptions
  private readonly now: () => number
  private readonly xmlLimits: XmlLimits
  private readonly maxKeys: number
  private readonly maxListObjects: number
  private readonly maxListPages: number
  private readonly clockSkewMs: number

  constructor(options: S3StoreOptions) {
    const endpoint = parseEndpoint(options.endpoint)
    const bucket = String(options.bucket ?? '').trim()
    let bucketHasControl = false
    for (let i = 0; i < bucket.length; i += 1) {
      const code = bucket.charCodeAt(i)
      if (code < 0x20 || code === 0x7f) bucketHasControl = true
    }
    if (!bucket || bucket.length > 255 || /[\s/\\]/.test(bucket) || bucketHasControl) {
      throw new RemoteError('bad-url', 'invalid s3 bucket')
    }
    this.http = options.http
    this.region = String(options.region ?? '').trim() || 'us-east-1'
    this.bucket = bucket
    this.accessKeyId = String(options.accessKeyId ?? '')
    this.secretAccessKey = String(options.secretAccessKey ?? '')
    this.sessionToken = options.sessionToken ? options.sessionToken : undefined
    this.urlStyle = options.urlStyle === 'virtual' ? 'virtual' : 'path'
    const path = endpoint.pathname.replace(/\/+$/, '')
    this.endpointBase = `${endpoint.protocol}//${endpoint.host}${path}`
    this.virtualBase = `${endpoint.protocol}//${bucket}.${endpoint.host}${path}`
    this.timeoutMs = positiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 600_000)
    this.retry = options.retry ?? {}
    this.now = options.now ?? (() => Date.now())
    this.xmlLimits = resolveXmlLimits(options.limits)
    this.maxKeys = positiveInt(options.maxKeys, DEFAULT_MAX_KEYS, MAX_KEYS_LIMIT)
    this.maxListObjects = positiveInt(options.maxListObjects, DEFAULT_MAX_LIST_OBJECTS, 1_000_000)
    this.maxListPages = positiveInt(options.maxListPages, DEFAULT_MAX_LIST_PAGES, 10_000)
    this.clockSkewMs = positiveInt(options.clockSkewMs, DEFAULT_CLOCK_SKEW_MS, 24 * 60 * 60 * 1000)
  }

  private encodeKey(key: string): string {
    return key.split('/').map((segment) => rfc3986Encode(segment)).join('/')
  }

  private objectUrl(key: string): string {
    const encoded = this.encodeKey(key)
    if (this.urlStyle === 'virtual') return `${this.virtualBase}/${encoded}`
    return `${this.endpointBase}/${rfc3986Encode(this.bucket)}/${encoded}`
  }

  private bucketUrl(query: string): string {
    const base = this.urlStyle === 'virtual' ? `${this.virtualBase}/` : `${this.endpointBase}/${rfc3986Encode(this.bucket)}`
    return query === '' ? base : `${base}?${query}`
  }

  private credentials(): SigV4Credentials {
    return {
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      ...(this.sessionToken ? { sessionToken: this.sessionToken } : {}),
    }
  }

  private async send(
    method: string,
    url: string,
    options: {
      body?: Uint8Array
      headers?: Record<string, string>
      /** 视为成功的 HTTP 状态 */
      ok: number[]
      /** 404 的处理：'null' = 由调用方转成 null；'ok' = 视为成功（delete） */
      notFound?: 'null' | 'ok'
    },
  ): Promise<RawHttpResponse> {
    const creds = this.credentials()
    return withRetry(async () => {
      let response: RawHttpResponse
      try {
        const signed = await signV4(
          { method, url, ...(options.headers ? { headers: options.headers } : {}), ...(options.body !== undefined ? { body: options.body } : {}), now: new Date(this.now()) },
          creds,
        )
        response = await withTimeout(
          this.http({ url, method, headers: signed.headers, ...(options.body !== undefined ? { body: options.body } : {}) }),
          this.timeoutMs,
        )
      } catch (error) {
        if (error instanceof RemoteError) throw error
        throw classifyTransportError(error)
      }
      if (response.status === 404 && options.notFound) return response
      if (!options.ok.includes(response.status)) throw await this.errorFor(response)
      return response
    }, this.retry)
  }

  private errorCodeOf(bytes: Uint8Array): string {
    if (!bytes || bytes.length === 0 || bytes.length > this.xmlLimits.maxXmlBytes) return ''
    try {
      const root = parseXmlDocument(utf8Decode(bytes), this.xmlLimits)
      if (root.name !== 'error') return ''
      const code = (childText(root, 'code') ?? '').trim()
      return /^[A-Za-z0-9._-]{1,64}$/.test(code) ? code : ''
    } catch {
      return ''
    }
  }

  private async errorFor(response: RawHttpResponse): Promise<RemoteError> {
    const status = response.status
    const s3Code = this.errorCodeOf(response.bytes)
    const mapped = mapS3Error(status, s3Code)
    const dateHeader = headerValue(response.headers, 'date')
    if (mapped.code !== 'clock-skew' && (status === 400 || status === 401 || status === 403) && dateHeader) {
      const serverNow = Date.parse(dateHeader)
      if (Number.isFinite(serverNow) && Math.abs(serverNow - this.now()) > this.clockSkewMs) {
        return new RemoteError('clock-skew', 'server clock differs from local clock by more than 15 minutes', { status })
      }
    }
    const retryAfterMs =
      status === 429 || mapped.code === 'slow-down' || mapped.code === 'rate-limited'
        ? parseRetryAfter(headerValue(response.headers, 'retry-after'), this.now())
        : undefined
    return new RemoteError(mapped.code, `s3 ${status}${s3Code ? ` (${s3Code})` : ''}`, {
      status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    })
  }

  async list(prefix: string): Promise<RemoteObjectMeta[]> {
    const cleanPrefix = validatePrefix(prefix)
    const out = new Map<string, RemoteObjectMeta>()
    let token: string | undefined
    let pages = 0
    for (;;) {
      pages += 1
      if (pages > this.maxListPages) throw new RemoteError('remote-too-large', 's3 list exceeded maxListPages')
      const params: Array<[string, string]> = [
        ['list-type', '2'],
        ['max-keys', String(this.maxKeys)],
      ]
      if (cleanPrefix !== '') params.push(['prefix', cleanPrefix])
      if (token !== undefined) params.push(['continuation-token', token])
      const response = await this.send('GET', this.bucketUrl(buildQuery(params)), { ok: [200] })
      const root = parseXmlDocument(utf8Decode(response.bytes), this.xmlLimits)
      if (root.name !== 'listbucketresult') throw new RemoteError('xml-parse', 'unexpected s3 list response root')
      for (const contents of root.children) {
        if (contents.name !== 'contents') continue
        const key = childText(contents, 'key')
        if (key === undefined || key === '') continue
        // 半开前缀契约：即使服务端多返回，也只接受 startsWith(prefix) 的 key
        if (!key.startsWith(cleanPrefix)) continue
        if (!out.has(key) && out.size >= this.maxListObjects) {
          throw new RemoteError('remote-too-large', 's3 list exceeded maxListObjects')
        }
        const size = Number(childText(contents, 'size') ?? '0')
        const modified = Date.parse(childText(contents, 'lastmodified') ?? '')
        const etag = normalizeEtag(childText(contents, 'etag'))
        out.set(key, {
          key,
          size: Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0,
          mtime: Number.isFinite(modified) ? modified : 0,
          ...(etag ? { etag } : {}),
        })
      }
      const truncated = (childText(root, 'istruncated') ?? '').trim().toLowerCase() === 'true'
      if (!truncated) break
      const next = childText(root, 'nextcontinuationtoken')
      if (next === undefined || next === '') {
        throw new RemoteError('s3-list-truncated', 's3 list is truncated but has no NextContinuationToken')
      }
      token = next
    }
    return [...out.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  }

  async head(key: string): Promise<RemoteObjectMeta | null> {
    const clean = validateKey(key)
    const response = await this.send('HEAD', this.objectUrl(clean), { ok: [200], notFound: 'null' })
    if (response.status === 404) return null
    const size = Number(headerValue(response.headers, 'content-length') ?? '0')
    const modified = Date.parse(headerValue(response.headers, 'last-modified') ?? '')
    const etag = normalizeEtag(headerValue(response.headers, 'etag'))
    return {
      key: clean,
      size: Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0,
      mtime: Number.isFinite(modified) ? modified : 0,
      ...(etag ? { etag } : {}),
    }
  }

  async get(key: string): Promise<RemoteObject | null> {
    const clean = validateKey(key)
    const response = await this.send('GET', this.objectUrl(clean), { ok: [200], notFound: 'null' })
    if (response.status === 404) return null
    const modified = Date.parse(headerValue(response.headers, 'last-modified') ?? '')
    const etag = normalizeEtag(headerValue(response.headers, 'etag'))
    return {
      meta: {
        key: clean,
        size: response.bytes.length,
        mtime: Number.isFinite(modified) ? modified : 0,
        ...(etag ? { etag } : {}),
      },
      bytes: response.bytes,
    }
  }

  async put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void> {
    const clean = validateKey(key)
    await this.send('PUT', this.objectUrl(clean), {
      body: bytes,
      headers: { 'content-type': opts?.contentType ?? 'application/octet-stream' },
      ok: [200, 201, 204],
    })
  }

  async delete(key: string): Promise<void> {
    const clean = validateKey(key)
    await this.send('DELETE', this.objectUrl(clean), { ok: [200, 204], notFound: 'ok' })
  }

  /** 条件写：If-Match / If-None-Match（随 SigV4 签名）；412 → conflict，404 → missing。 */
  async putConditional(
    key: string,
    bytes: Uint8Array,
    opts: ConditionalPutOptions = {},
  ): Promise<PutConditionalResult> {
    const clean = validateKey(key)
    const headers: Record<string, string> = {
      'content-type': opts.contentType?.trim() || 'application/octet-stream',
    }
    if (opts.ifMatch) headers['If-Match'] = opts.ifMatch
    else if (opts.ifNoneMatch) headers['If-None-Match'] = opts.ifNoneMatch
    const response = await this.send('PUT', this.objectUrl(clean), {
      body: bytes,
      headers,
      ok: [200, 201, 204, 412, 404],
      notFound: 'null',
    })
    if (response.status === 412) return { status: 'conflict' }
    if (response.status === 404) return { status: 'missing' }
    return { status: 'written', etag: normalizeEtag(headerValue(response.headers, 'etag')) }
  }

  /** 半开区间 [start, end) 读取（S3 Range）；对象不存在 → null。 */
  async getRange(key: string, start: number, end: number): Promise<RemoteObject | null> {
    const clean = validateKey(key)
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      throw new RemoteError('bad-key', 'range is invalid')
    }
    const response = await this.send('GET', this.objectUrl(clean), {
      ok: [200, 206],
      notFound: 'null',
      headers: { Range: `bytes=${start}-${end - 1}` },
    })
    if (response.status === 404) return null
    const modified = Date.parse(headerValue(response.headers, 'last-modified') ?? '')
    const etag = normalizeEtag(headerValue(response.headers, 'etag'))
    return {
      meta: {
        key: clean,
        size: response.bytes.length,
        mtime: Number.isFinite(modified) ? modified : 0,
        ...(etag ? { etag } : {}),
      },
      bytes: response.bytes,
    }
  }

  /** 写探针：PUT → GET 读回校验 → DELETE 清理（S3 无目录，不建目录）；读回不一致 → not-writable */
  async testConnection(prefix = ''): Promise<void> {
    const base = validatePrefix(prefix).replace(/\/+$/, '')
    const probeKey = base === '' ? `.bz-sync-write-probe-${randomHex(6)}` : `${base}/.bz-sync-write-probe-${randomHex(6)}`
    const probe = utf8Encode(`bz-sync-write-probe:${this.now()}`)
    let fetched: Uint8Array | null = null
    try {
      await this.put(probeKey, probe)
      const got = await this.get(probeKey)
      fetched = got?.bytes ?? null
    } finally {
      try {
        await this.delete(probeKey)
      } catch {
        /* 清理失败不掩盖原错误 */
      }
    }
    if (!fetched || !bytesEqual(fetched, probe)) {
      throw new RemoteError('not-writable', 's3 write probe read-back mismatch')
    }
  }
}
