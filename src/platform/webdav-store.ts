/**
 * WebDAV 版 RemoteStore（走注入的 RawHttpFn，不直接依赖 Obsidian requestUrl）：
 * 只做对象原语（PROPFIND Depth 1/0、MKCOL、PUT、GET、HEAD、DELETE）+ Basic 认证 + 有限重试/超时。
 * 不做 Digest、Range、multipart、MOVE/COPY；不发送 Host / Content-Length（交给网络栈）。
 *
 * 口径：key 是相对 DAV 根的路径（正斜杠、无首尾斜杠）；list(prefix) 返回 key.startsWith(prefix) 的对象，
 * 按 key 码点字典序升序。href 的三种形态（完整 URL / 站点绝对路径 / 相对路径）与 percent-encoding、NFC、
 * propstat 数组、collection、弱 ETag 都在 parseMultistatus 里归一；ETag 只做展示，不参与任何决策。
 */
import { bytesEqual, toBase64, utf8Decode, utf8Encode } from '../core/bytes'
import { randomHex } from '../core/crypto'
import type { RawHttpBody, RawHttpFn, RawHttpResponse } from './raw-http'
import {
  classifyTransportError,
  headerValue,
  httpStatusError,
  RemoteError,
  withRetry,
  withTimeout,
  type ConditionalPutOptions,
  type PutConditionalResult,
  type RemoteObject,
  type RemoteObjectMeta,
  type RemoteStore,
  type RetryOptions,
} from './remote-store'
import { STORAGE_OBJECT_ROOT } from './storage-manifest'

export interface WebdavStoreOptions {
  /** DAV 根 URL（http/https；不得内嵌用户名密码或 query/hash）；末尾斜杠可有可无 */
  url: string
  username: string
  password: string
  http: RawHttpFn
  timeoutMs?: number
  retry?: RetryOptions
  /** 列表递归最大深度（层数，从 startDir 起算 0）；默认 16 */
  maxDepth?: number
  /** 单次 list 里处理/返回的条目上限（含目录）；默认 20000 */
  maxObjects?: number
  /** 单次 PROPFIND 响应 XML 的字节/字符上限；默认 4 MiB */
  maxXmlBytes?: number
  /** XML 元素嵌套深度上限（根元素为 1）；默认 64 */
  maxXmlDepth?: number
  /** XML 元素节点总数上限；默认 200000 */
  maxXmlNodes?: number
  /** 单次 PROPFIND 里 <response> 条目数上限；默认 10000 */
  maxResponses?: number
  /** 单次 list 递归访问的目录数上限；默认 2000 */
  maxListDirs?: number
  /** 单次 list 发出的 PROPFIND 请求数上限；默认 4000 */
  maxListRequests?: number
  now?: () => number
}

export interface WebdavEntry {
  /** 相对 DAV 根的 key：正斜杠、无首尾斜杠、已做 percent-decode 与 NFC */
  key: string
  isCollection: boolean
  size: number
  mtime: number
  etag?: string
}

export interface ParseMultistatusOptions {
  /** DAV 根（用于把 href 的 pathname 映射成相对 key） */
  endpointUrl: string
  /** 本次 PROPFIND 的 URL（用于解析相对 href）；缺省 = endpointUrl */
  requestUrl?: string
  /** 资源上限（缺省用默认值，只允许调小、不允许超过默认上限） */
  limits?: Partial<XmlLimits>
}

/** XML / multistatus 解析的资源上限（防超大/超深/海量 response 的 DoS） */
export interface XmlLimits {
  maxXmlBytes: number
  maxXmlDepth: number
  maxXmlNodes: number
  maxResponses: number
}

export const DEFAULT_XML_LIMITS: XmlLimits = {
  maxXmlBytes: 4 * 1024 * 1024,
  maxXmlDepth: 64,
  maxXmlNodes: 200_000,
  maxResponses: 10_000,
}

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getetag/><d:getlastmodified/></d:prop></d:propfind>'
const XML_CONTENT_TYPE = 'application/xml; charset=utf-8'
/** 写探针所在目录：与正式同步的第一层目录同名（`bz-sync`），不能在 DAV 根直接写文件（坚果云 404 ObjectNotFound） */
const PROBE_DIR = STORAGE_OBJECT_ROOT.split('/')[0] || 'bz-sync'
const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_DEPTH = 16
const DEFAULT_MAX_OBJECTS = 20_000
const DEFAULT_MAX_LIST_DIRS = 2_000
const DEFAULT_MAX_LIST_REQUESTS = 4_000
const MAX_KEY_LENGTH = 4096

function clampLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.floor(value), fallback)
}

export function resolveXmlLimits(partial?: Partial<XmlLimits>): XmlLimits {
  return {
    maxXmlBytes: clampLimit(partial?.maxXmlBytes, DEFAULT_XML_LIMITS.maxXmlBytes),
    maxXmlDepth: clampLimit(partial?.maxXmlDepth, DEFAULT_XML_LIMITS.maxXmlDepth),
    maxXmlNodes: clampLimit(partial?.maxXmlNodes, DEFAULT_XML_LIMITS.maxXmlNodes),
    maxResponses: clampLimit(partial?.maxResponses, DEFAULT_XML_LIMITS.maxResponses),
  }
}

/** 计算 UTF-8 字节数（不分配编码缓冲；孤立代理项按 3 字节替换字符计） */
function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else bytes += 3
  }
  return bytes
}

/** list/解析的有效上限（所有值只能调小；非法/非有限/<=0 回退默认，绝不放大） */
export interface WebdavListLimits {
  maxDepth: number
  maxObjects: number
  maxListDirs: number
  maxListRequests: number
  xml: XmlLimits
}

export function resolveWebdavLimits(
  options: Pick<
    WebdavStoreOptions,
    'maxDepth' | 'maxObjects' | 'maxListDirs' | 'maxListRequests' | 'maxXmlBytes' | 'maxXmlDepth' | 'maxXmlNodes' | 'maxResponses'
  > = {},
): WebdavListLimits {
  return {
    maxDepth: clampLimit(options.maxDepth, DEFAULT_MAX_DEPTH),
    maxObjects: clampLimit(options.maxObjects, DEFAULT_MAX_OBJECTS),
    maxListDirs: clampLimit(options.maxListDirs, DEFAULT_MAX_LIST_DIRS),
    maxListRequests: clampLimit(options.maxListRequests, DEFAULT_MAX_LIST_REQUESTS),
    xml: resolveXmlLimits(options),
  }
}

export function normalizeEtag(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined
  let value = raw.trim()
  if (/^W\//i.test(value)) value = value.slice(2).trim()
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1)
  value = value.trim()
  return value.length > 0 ? value : undefined
}

// ───────────────────────────── 极简 XML（无 DOMParser，只服务 PROPFIND） ─────────────────────────────

export interface XmlNode {
  name: string
  children: XmlNode[]
  text: string
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    switch (body) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default:
        return whole
    }
  })
}

function localName(name: string): string {
  const idx = name.lastIndexOf(':')
  return (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase()
}

function parseXmlTree(xml: string, limits: XmlLimits): XmlNode {
  if (typeof xml !== 'string' || !xml.trim()) throw new RemoteError('xml-parse', 'empty XML')
  // 按 UTF-8 字节数（不是 UTF-16 字符数）预检，与 response.bytes.length 的 store 侧预检同口径
  if (utf8ByteLength(xml) > limits.maxXmlBytes) throw new RemoteError('remote-too-large', 'XML exceeds maxXmlBytes')
  const fail = (message: string): never => {
    throw new RemoteError('xml-parse', message)
  }
  const root: XmlNode = { name: '#root', children: [], text: '' }
  const stack: XmlNode[] = [root]
  let nodeCount = 0
  let i = 0
  const len = xml.length
  while (i < len) {
    const lt = xml.indexOf('<', i)
    if (lt < 0) {
      stack[stack.length - 1]!.text += decodeXmlEntities(xml.slice(i))
      break
    }
    if (lt > i) stack[stack.length - 1]!.text += decodeXmlEntities(xml.slice(i, lt))
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4)
      if (end < 0) fail('unterminated comment')
      i = end + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9)
      if (end < 0) fail('unterminated CDATA')
      stack[stack.length - 1]!.text += xml.slice(lt + 9, end)
      i = end + 3
      continue
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2)
      if (end < 0) fail('unterminated processing instruction')
      i = end + 2
      continue
    }
    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2)
      if (end < 0) fail('unterminated declaration')
      i = end + 1
      continue
    }
    let j = lt + 1
    let quote = ''
    for (; j < len; j += 1) {
      const ch = xml[j]!
      if (quote) {
        if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
    }
    if (j >= len) fail('unterminated tag')
    let tag = xml.slice(lt + 1, j)
    i = j + 1
    if (tag.startsWith('/')) {
      const name = localName(tag.slice(1).trim())
      const top = stack[stack.length - 1]!
      if (stack.length <= 1 || top.name !== name) fail(`mismatched closing tag </${tag.slice(1).trim()}>`)
      stack.pop()
      continue
    }
    const selfClosing = tag.endsWith('/')
    if (selfClosing) tag = tag.slice(0, -1)
    const nameMatch = /^([A-Za-z_][\w.:-]*)/.exec(tag)
    if (!nameMatch) fail('bad tag name')
    nodeCount += 1
    if (nodeCount > limits.maxXmlNodes) throw new RemoteError('remote-too-large', 'XML exceeds maxXmlNodes')
    if (stack.length > limits.maxXmlDepth) throw new RemoteError('remote-too-large', 'XML exceeds maxXmlDepth')
    const node: XmlNode = { name: localName(nameMatch![1]!), children: [], text: '' }
    stack[stack.length - 1]!.children.push(node)
    if (!selfClosing) stack.push(node)
  }
  if (stack.length !== 1) fail('unclosed XML element')
  if (root.children.length !== 1) fail('XML must have a single root element')
  return root.children[0]!
}

/** 通用安全 XML 解析入口（S3Store 复用；不展开 DTD/外部实体，受 XmlLimits 上限约束；只允许调小上限） */
export function parseXmlDocument(xml: string, limits?: Partial<XmlLimits>): XmlNode {
  return parseXmlTree(xml, resolveXmlLimits(limits))
}

function parseHttpUrl(raw: string): URL {
  let parsed: URL
  try {
    parsed = new URL(String(raw ?? '').trim())
  } catch {
    throw new RemoteError('bad-url', 'url is not valid')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new RemoteError('bad-url', 'url must be http(s)')
  }
  if (parsed.username || parsed.password) {
    throw new RemoteError('bad-url', 'credentials must not be embedded in the url')
  }
  if (parsed.search || parsed.hash) throw new RemoteError('bad-url', 'url must not carry query or hash')
  return parsed
}

function normalizeEndpointUrl(raw: string): URL {
  const parsed = parseHttpUrl(raw)
  if (!parsed.pathname.endsWith('/')) parsed.pathname = `${parsed.pathname}/`
  return parsed
}

function isSuccessStatus(status: string | undefined): boolean {
  if (status === undefined || status.trim() === '') return true
  const match = /(\d{3})(?:\s|$)/.exec(status.trim())
  if (!match) return false
  const code = Number(match[1])
  return code >= 200 && code < 300
}

function hrefToKey(href: string, endpoint: URL, requestUrl: URL): string | null {
  let resolved: URL
  try {
    resolved = new URL(href, requestUrl)
  } catch {
    return null
  }
  const basePath = endpoint.pathname.endsWith('/') ? endpoint.pathname : `${endpoint.pathname}/`
  if (!resolved.pathname.startsWith(basePath)) return null
  let rel = resolved.pathname.slice(basePath.length)
  try {
    rel = rel
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join('/')
  } catch {
    return null
  }
  rel = rel.replace(/\/+$/, '')
  if (rel === '') return ''
  const segments = rel.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null
    if (segment.includes('\\')) return null
    for (let k = 0; k < segment.length; k += 1) {
      const code = segment.charCodeAt(k)
      if (code < 0x20 || code === 0x7f) return null
    }
  }
  return segments.join('/').normalize('NFC')
}

/** 解析 PROPFIND 207 的 multistatus：返回相对 endpointUrl 的条目（含查询目录自身，key 可为 ''）。 */
export function parseMultistatus(xml: string, options: ParseMultistatusOptions): WebdavEntry[] {
  const limits = resolveXmlLimits(options.limits)
  const endpoint = normalizeEndpointUrl(options.endpointUrl)
  let requestUrl: URL = endpoint
  if (options.requestUrl !== undefined) {
    try {
      requestUrl = new URL(options.requestUrl)
    } catch {
      throw new RemoteError('bad-url', 'requestUrl is not valid')
    }
  }
  const root = parseXmlTree(xml, limits)
  if (root.name !== 'multistatus') throw new RemoteError('xml-parse', 'root element is not multistatus')
  const entries: WebdavEntry[] = []
  let responseCount = 0
  for (const response of root.children) {
    if (response.name !== 'response') continue
    responseCount += 1
    if (responseCount > limits.maxResponses) throw new RemoteError('remote-too-large', 'XML exceeds maxResponses')
    const hrefNode = response.children.find((child) => child.name === 'href')
    if (!hrefNode) continue
    const href = hrefNode.text.trim()
    if (!href) continue
    const key = hrefToKey(href, endpoint, requestUrl)
    if (key === null) continue
    let prop: XmlNode | undefined
    for (const propstat of response.children) {
      if (propstat.name !== 'propstat') continue
      const status = propstat.children.find((child) => child.name === 'status')?.text
      if (!isSuccessStatus(status)) continue
      prop = propstat.children.find((child) => child.name === 'prop')
      if (prop) break
    }
    if (!prop) continue
    const chosenProp: XmlNode = prop
    const field = (name: string): XmlNode | undefined => chosenProp.children.find((child) => child.name === name)
    const isCollection = Boolean(field('resourcetype')?.children.some((child) => child.name === 'collection'))
    const lengthText = field('getcontentlength')?.text.trim() ?? ''
    const parsedLength = /^\d+$/.test(lengthText) ? Number(lengthText) : 0
    const lastModified = field('getlastmodified')?.text.trim() ?? ''
    const parsedDate = lastModified ? Date.parse(lastModified) : Number.NaN
    const etag = normalizeEtag(field('getetag')?.text)
    const entry: WebdavEntry = {
      key,
      isCollection,
      size: isCollection ? 0 : parsedLength,
      mtime: Number.isFinite(parsedDate) ? parsedDate : 0,
    }
    if (etag !== undefined) entry.etag = etag
    entries.push(entry)
  }
  return entries
}

// ───────────────────────────── key 校验 ─────────────────────────────

function badKey(message: string): RemoteError {
  return new RemoteError('bad-key', message)
}

function checkSegments(text: string): void {
  for (const segment of text.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') throw badKey('key has an empty or dot segment')
  }
}

function validateObjectKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) throw badKey('object key is invalid')
  if (key.startsWith('/') || key.endsWith('/') || key.includes('\\')) throw badKey('object key is invalid')
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) throw badKey('object key has control characters')
  }
  checkSegments(key)
  return key
}

/** 合法 prefix 归一成"至多一个尾斜杠"；非法抛 bad-key */
function validateListPrefix(prefix: string): string {
  if (prefix === '') return ''
  if (typeof prefix !== 'string' || prefix.length > MAX_KEY_LENGTH || prefix.startsWith('/') || prefix.includes('\\')) {
    throw badKey('prefix is invalid')
  }
  for (let i = 0; i < prefix.length; i += 1) {
    const code = prefix.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) throw badKey('prefix has control characters')
  }
  const body = prefix.replace(/\/+$/, '')
  if (body !== '') checkSegments(body)
  return prefix.endsWith('/') && body !== '' ? `${body}/` : body
}

function metaFromHeaders(key: string, headers: Record<string, string>, sizeOverride?: number): RemoteObjectMeta {
  const lengthText = headerValue(headers, 'content-length')?.trim()
  const parsedLength = lengthText !== undefined && /^\d+$/.test(lengthText) ? Number(lengthText) : 0
  const lastModified = headerValue(headers, 'last-modified')
  const parsedDate = lastModified ? Date.parse(lastModified) : Number.NaN
  const etag = normalizeEtag(headerValue(headers, 'etag'))
  const meta: RemoteObjectMeta = {
    key,
    size: sizeOverride ?? parsedLength,
    mtime: Number.isFinite(parsedDate) ? parsedDate : 0,
  }
  if (etag !== undefined) meta.etag = etag
  return meta
}

interface StoreRequestOptions {
  body?: RawHttpBody
  headers?: Record<string, string>
  write?: boolean
  allow404?: boolean
  okStatuses?: number[]
}

export class WebdavStore implements RemoteStore {
  readonly kind = 'webdav' as const
  private readonly endpoint: URL
  private readonly auth: string
  private readonly http: RawHttpFn
  private readonly timeoutMs: number
  private readonly retryOptions: RetryOptions
  private readonly maxDepth: number
  private readonly maxObjects: number
  private readonly xmlLimits: XmlLimits
  private readonly maxListDirs: number
  private readonly maxListRequests: number
  private readonly now: () => number

  constructor(options: WebdavStoreOptions) {
    this.endpoint = normalizeEndpointUrl(options.url)
    this.http = options.http
    this.auth = `Basic ${toBase64(utf8Encode(`${options.username}:${options.password}`))}`
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_TIMEOUT_MS
    this.retryOptions = { ...(options.retry ?? {}) }
    const limits = resolveWebdavLimits(options)
    this.maxDepth = limits.maxDepth
    this.maxObjects = limits.maxObjects
    this.xmlLimits = limits.xml
    this.maxListDirs = limits.maxListDirs
    this.maxListRequests = limits.maxListRequests
    this.now = options.now ?? (() => Date.now())
  }

  private objectUrl(key: string): string {
    return `${this.endpoint.href}${key.split('/').map(encodeURIComponent).join('/')}`
  }

  private collectionUrl(dirKey: string): string {
    return dirKey === '' ? this.endpoint.href : `${this.objectUrl(dirKey)}/`
  }

  private async request(method: string, url: string, options: StoreRequestOptions = {}): Promise<RawHttpResponse | null> {
    const headers: Record<string, string> = { Authorization: this.auth, ...(options.headers ?? {}) }
    const operation = async (): Promise<RawHttpResponse | null> => {
      let response: RawHttpResponse
      try {
        response = await withTimeout(this.http({ url, method, headers, body: options.body }), this.timeoutMs)
      } catch (error) {
        throw classifyTransportError(error)
      }
      const responseHeaders = response.headers ?? {}
      const bytes = response.bytes ?? new Uint8Array(0)
      if (response.status >= 200 && response.status < 300) return { status: response.status, headers: responseHeaders, bytes }
      if (options.okStatuses?.includes(response.status)) return { status: response.status, headers: responseHeaders, bytes }
      if (response.status === 404 && options.allow404) return null
      const error = httpStatusError(response.status, responseHeaders, { write: options.write, now: this.now() })
      if (error) throw error
      return { status: response.status, headers: responseHeaders, bytes }
    }
    return withRetry(operation, this.retryOptions)
  }

  async list(prefix: string): Promise<RemoteObjectMeta[]> {
    const cleanPrefix = validateListPrefix(prefix)
    const startDir = cleanPrefix.slice(0, cleanPrefix.lastIndexOf('/') + 1).replace(/\/+$/, '')
    const out = new Map<string, RemoteObjectMeta>()
    let requests = 0
    let visitedDirs = 0
    let seenEntries = 0
    const walk = async (dirKey: string, depth: number): Promise<void> => {
      if (depth > this.maxDepth) throw new RemoteError('remote-too-large', 'webdav listing exceeded maxDepth')
      requests += 1
      if (requests > this.maxListRequests) throw new RemoteError('remote-too-large', 'webdav listing exceeded maxListRequests')
      visitedDirs += 1
      if (visitedDirs > this.maxListDirs) throw new RemoteError('remote-too-large', 'webdav listing exceeded maxListDirs')
      const url = this.collectionUrl(dirKey)
      const response = await this.request('PROPFIND', url, {
        allow404: true,
        headers: { Depth: '1', 'Content-Type': XML_CONTENT_TYPE },
        body: PROPFIND_BODY,
      })
      if (!response) return
      if (response.bytes.length > this.xmlLimits.maxXmlBytes) {
        throw new RemoteError('remote-too-large', 'PROPFIND response exceeds maxXmlBytes')
      }
      const entries = parseMultistatus(utf8Decode(response.bytes), {
        endpointUrl: this.endpoint.href,
        requestUrl: url,
        limits: this.xmlLimits,
      })
      for (const entry of entries) {
        if (entry.isCollection) {
          if (entry.key === dirKey) continue
          seenEntries += 1
          if (seenEntries > this.maxObjects) throw new RemoteError('remote-too-large', 'webdav listing exceeded maxObjects')
          const withSlash = `${entry.key}/`
          if (withSlash.startsWith(cleanPrefix) || cleanPrefix.startsWith(withSlash)) await walk(entry.key, depth + 1)
        } else if (entry.key.startsWith(cleanPrefix)) {
          seenEntries += 1
          if (seenEntries > this.maxObjects) throw new RemoteError('remote-too-large', 'webdav listing exceeded maxObjects')
          const meta: RemoteObjectMeta = { key: entry.key, size: entry.size, mtime: entry.mtime }
          if (entry.etag !== undefined) meta.etag = entry.etag
          out.set(entry.key, meta)
        }
      }
    }
    await walk(startDir, 0)
    return [...out.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  }

  private async statViaPropfind(key: string, url: string): Promise<RemoteObjectMeta | null> {
    const response = await this.request('PROPFIND', url, {
      allow404: true,
      headers: { Depth: '0', 'Content-Type': XML_CONTENT_TYPE },
      body: PROPFIND_BODY,
    })
    if (!response) return null
    if (response.bytes.length > this.xmlLimits.maxXmlBytes) {
      throw new RemoteError('remote-too-large', 'PROPFIND response exceeds maxXmlBytes')
    }
    const entries = parseMultistatus(utf8Decode(response.bytes), {
      endpointUrl: this.endpoint.href,
      requestUrl: url,
      limits: this.xmlLimits,
    })
    const entry = entries.find((item) => item.key === key && !item.isCollection)
    if (!entry) return null
    const meta: RemoteObjectMeta = { key, size: entry.size, mtime: entry.mtime }
    if (entry.etag !== undefined) meta.etag = entry.etag
    return meta
  }

  async head(key: string): Promise<RemoteObjectMeta | null> {
    const clean = validateObjectKey(key)
    const url = this.objectUrl(clean)
    try {
      const response = await this.request('HEAD', url, { allow404: true })
      if (!response) return null
      return metaFromHeaders(clean, response.headers)
    } catch (error) {
      // 少数服务器不支持 HEAD：退回 PROPFIND Depth 0
      if (error instanceof RemoteError && (error.code === 'http-405' || error.code === 'http-501')) {
        return this.statViaPropfind(clean, url)
      }
      throw error
    }
  }

  async get(key: string): Promise<RemoteObject | null> {
    const clean = validateObjectKey(key)
    const response = await this.request('GET', this.objectUrl(clean), { allow404: true })
    if (!response) return null
    return { bytes: response.bytes, meta: metaFromHeaders(clean, response.headers, response.bytes.length) }
  }

  async put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void> {
    const clean = validateObjectKey(key)
    const contentType = opts?.contentType?.trim() || 'application/octet-stream'
    await this.request('PUT', this.objectUrl(clean), {
      body: bytes,
      headers: { 'Content-Type': contentType },
      write: true,
    })
  }

  /** 条件写：If-Match / If-None-Match；412 → conflict，404 → missing，2xx → written（带 ETag）。 */
  async putConditional(
    key: string,
    bytes: Uint8Array,
    opts: ConditionalPutOptions = {},
  ): Promise<PutConditionalResult> {
    const clean = validateObjectKey(key)
    const contentType = opts.contentType?.trim() || 'application/octet-stream'
    const headers: Record<string, string> = { Authorization: this.auth, 'Content-Type': contentType }
    if (opts.ifMatch) headers['If-Match'] = opts.ifMatch
    else if (opts.ifNoneMatch) headers['If-None-Match'] = opts.ifNoneMatch
    const url = this.objectUrl(clean)
    const operation = async (): Promise<PutConditionalResult> => {
      let response: RawHttpResponse
      try {
        response = await withTimeout(this.http({ url, method: 'PUT', headers, body: bytes }), this.timeoutMs)
      } catch (error) {
        throw classifyTransportError(error)
      }
      if (response.status === 412) return { status: 'conflict' }
      if (response.status === 404) return { status: 'missing' }
      if (response.status >= 200 && response.status < 300) {
        return { status: 'written', etag: normalizeEtag(headerValue(response.headers, 'etag')) }
      }
      const error = httpStatusError(response.status, response.headers, { write: true, now: this.now() })
      throw error ?? new RemoteError(`http-${response.status}`, `http-${response.status}`)
    }
    return withRetry(operation, this.retryOptions)
  }

  /** 半开区间 [start, end) 读取（HTTP Range）；对象不存在 → null。服务器忽略 Range 时返回整对象，由上层按摘要校验。 */
  async getRange(key: string, start: number, end: number): Promise<RemoteObject | null> {
    const clean = validateObjectKey(key)
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      throw new RemoteError('bad-key', 'range is invalid')
    }
    const response = await this.request('GET', this.objectUrl(clean), {
      allow404: true,
      headers: { Range: `bytes=${start}-${end - 1}` },
    })
    if (!response) return null
    return { bytes: response.bytes, meta: metaFromHeaders(clean, response.headers, response.bytes.length) }
  }

  async delete(key: string): Promise<void> {
    const clean = validateObjectKey(key)
    await this.request('DELETE', this.objectUrl(clean), { allow404: true, write: true })
  }

  /** 逐级 MKCOL；405（已存在）视作成功；409（父目录缺失）整条链重试一次，仍失败则抛 not-writable */
  async ensureCollection(key: string): Promise<void> {
    const clean = validateListPrefix(key)
    const body = clean.replace(/\/+$/, '')
    if (body === '') return
    const parts = body.split('/')
    const prefixes: string[] = []
    for (let i = 0; i < parts.length; i += 1) prefixes.push(parts.slice(0, i + 1).join('/'))
    for (let pass = 0; pass < 2; pass += 1) {
      let restart = false
      for (const prefix of prefixes) {
        try {
          await this.request('MKCOL', this.collectionUrl(prefix), { write: true, okStatuses: [405] })
        } catch (error) {
          if (error instanceof RemoteError && error.status === 409 && pass === 0) {
            restart = true
            break
          }
          throw error
        }
      }
      if (!restart) return
    }
  }

  /**
   * 写探针：建目录（`<baseKey>/bz-sync`，即正式同步的首层目录）→ PUT → GET 校验 → DELETE。
   * 探针必须落在目录里：部分网盘（如坚果云）拒绝在 DAV 根直接 PUT 文件（404 ObjectNotFound）。失败按分类抛 RemoteError（写权限问题=not-writable）
   */
  async testConnection(baseKey = ''): Promise<void> {
    const base = validateListPrefix(baseKey).replace(/\/+$/, '')
    const probeDir = base === '' ? PROBE_DIR : `${base}/${PROBE_DIR}`
    await this.ensureCollection(probeDir)
    const probeKey = `${probeDir}/.bz-sync-write-probe-${randomHex(6)}`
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
      throw new RemoteError('not-writable', 'webdav write probe read-back mismatch')
    }
  }
}
