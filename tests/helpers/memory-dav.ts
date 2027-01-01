/**
 * 测试用内存 WebDAV：只实现本设计用到的最小方法集
 * （PROPFIND Depth 0/1、MKCOL、PUT、GET、HEAD、DELETE），用假 RawHttpFn 注入 WebdavStore。
 * 不是生产实现，也不模拟完整 RFC 4918（无锁、无 COPY/MOVE、无分页）。
 */
import type { RawHttpFn, RawHttpRequest, RawHttpResponse } from '../../src/platform/raw-http'

export const DAV_BASE_MTIME = 'Mon, 15 Dec 2025 08:00:00 GMT'

export interface MemoryDavFault {
  method: string
  /** 匹配 URL pathname 的后缀（含前导斜杠） */
  urlEndsWith: string
  status: number
  headers?: Record<string, string>
  body?: string
  remaining: number
}

export interface MemoryDavCall {
  method: string
  url: string
  headers: Record<string, string>
  body: Uint8Array | string | undefined
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === wanted) return value
  return undefined
}

function parentOf(key: string): string {
  const idx = key.lastIndexOf('/')
  return idx < 0 ? '' : key.slice(0, idx)
}

export class MemoryDav {
  readonly endpoint: string
  /** 目录 key（无首尾斜杠；'' = 根） */
  readonly dirs = new Set<string>([''])
  /** 对象 key → 内容 */
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string }>()
  readonly calls: MemoryDavCall[] = []
  readonly faults: MemoryDavFault[] = []
  rejectPut = false
  /** 模拟坚果云：DAV 根下不允许直接 PUT 文件（404 ObjectNotFound），只能写进目录里 */
  rejectRootPut = false
  corruptProbeGet = false
  readonly baseMtime = DAV_BASE_MTIME
  private readonly basePath: string

  constructor(endpoint = 'https://dav.example.com/dav/') {
    this.endpoint = endpoint
    this.basePath = new URL(endpoint).pathname
  }

  seedDir(key: string): void {
    const parts = key.split('/').filter(Boolean)
    let prefix = ''
    this.dirs.add('')
    for (const part of parts) {
      prefix = prefix === '' ? part : `${prefix}/${part}`
      this.dirs.add(prefix)
    }
  }

  seedFile(key: string, content: string | Uint8Array, contentType = 'application/octet-stream'): void {
    const parent = parentOf(key)
    if (parent !== '') this.seedDir(parent)
    this.objects.set(key, { bytes: typeof content === 'string' ? utf8(content) : new Uint8Array(content), contentType })
  }

  readonly http: RawHttpFn = async (request) => this.handle(request)

  private relative(pathname: string): string {
    if (!pathname.startsWith(this.basePath)) return ''
    const rest = pathname.slice(this.basePath.length)
    return rest
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => decodeURIComponent(segment))
      .join('/')
  }

  private entryXml(key: string, isDir: boolean): string {
    const encoded = key.split('/').filter(Boolean).map(encodeURIComponent).join('/')
    const hrefPath = `${this.basePath}${encoded}${isDir && encoded !== '' ? '/' : ''}`
    const obj = this.objects.get(key)
    const props: string[] = []
    if (isDir) {
      props.push('<d:resourcetype><d:collection/></d:resourcetype>')
      props.push(`<d:getlastmodified>${this.baseMtime}</d:getlastmodified>`)
    } else {
      props.push('<d:resourcetype/>')
      props.push(`<d:getcontentlength>${obj?.bytes.length ?? 0}</d:getcontentlength>`)
      props.push('<d:getetag>"mem-etag"</d:getetag>')
      props.push(`<d:getlastmodified>${this.baseMtime}</d:getlastmodified>`)
    }
    return `<d:response><d:href>${escapeXml(hrefPath)}</d:href><d:propstat><d:prop>${props.join('')}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
  }

  private handle(request: RawHttpRequest): RawHttpResponse {
    const url = new URL(request.url)
    const body: Uint8Array | string | undefined =
      request.body instanceof Uint8Array
        ? new Uint8Array(request.body)
        : request.body instanceof ArrayBuffer
          ? new Uint8Array(request.body.slice(0))
          : request.body
    this.calls.push({ method: request.method, url: request.url, headers: { ...(request.headers ?? {}) }, body })

    const fault = this.faults.find(
      (item) => item.remaining > 0 && item.method === request.method && url.pathname.endsWith(item.urlEndsWith),
    )
    if (fault) {
      fault.remaining -= 1
      return {
        status: fault.status,
        headers: fault.headers ?? {},
        bytes: fault.body !== undefined ? utf8(fault.body) : new Uint8Array(0),
      }
    }

    const key = this.relative(url.pathname)
    const empty = new Uint8Array(0)

    if (request.method === 'PROPFIND') {
      const depth = headerOf(request.headers, 'depth') ?? '1'
      const isDir = this.dirs.has(key)
      const isObject = this.objects.has(key)
      if (!isDir && !(isObject && depth === '0')) return { status: 404, headers: {}, bytes: empty }
      const entries: string[] = []
      if (isDir) {
        entries.push(this.entryXml(key, true))
        if (depth !== '0') {
          const children: Array<{ key: string; isDir: boolean }> = []
          for (const dir of this.dirs) if (dir !== key && parentOf(dir) === key) children.push({ key: dir, isDir: true })
          for (const objectKey of this.objects.keys()) if (parentOf(objectKey) === key) children.push({ key: objectKey, isDir: false })
          children.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
          for (const child of children) entries.push(this.entryXml(child.key, child.isDir))
        }
      } else {
        entries.push(this.entryXml(key, false))
      }
      const xml = `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`
      return { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, bytes: utf8(xml) }
    }

    if (request.method === 'MKCOL') {
      if (key === '' || this.dirs.has(key) || this.objects.has(key)) return { status: 405, headers: {}, bytes: empty }
      if (!this.dirs.has(parentOf(key))) return { status: 409, headers: {}, bytes: empty }
      this.dirs.add(key)
      return { status: 201, headers: {}, bytes: empty }
    }

    if (request.method === 'PUT') {
      if (key === '' || this.dirs.has(key)) return { status: 405, headers: {}, bytes: empty }
      if (this.rejectPut) return { status: 403, headers: {}, bytes: empty }
      if (this.rejectRootPut && !key.includes('/')) {
        return {
          status: 404,
          headers: { 'Content-Type': 'application/xml; charset=utf-8' },
          bytes: utf8('<d:error xmlns:d="DAV:"><s:exception>ObjectNotFound</s:exception></d:error>'),
        }
      }
      if (!this.dirs.has(parentOf(key))) return { status: 409, headers: {}, bytes: empty }
      const existed = this.objects.has(key)
      const contentType = headerOf(request.headers, 'content-type') ?? 'application/octet-stream'
      const data = body instanceof Uint8Array ? body : body !== undefined ? utf8(String(body)) : new Uint8Array(0)
      this.objects.set(key, { bytes: new Uint8Array(data), contentType })
      return { status: existed ? 204 : 201, headers: {}, bytes: empty }
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      const obj = this.objects.get(key)
      if (!obj) return { status: 404, headers: {}, bytes: empty }
      let bytes = obj.bytes
      if (request.method === 'GET' && this.corruptProbeGet && key.includes('.bz-sync-write-probe')) {
        bytes = new Uint8Array(obj.bytes)
        if (bytes.length > 0) bytes[0] = bytes[0]! ^ 0x01
        else bytes = utf8('x')
      }
      const headers: Record<string, string> = {
        'Content-Type': obj.contentType,
        'Content-Length': String(obj.bytes.length),
        ETag: '"mem-etag"',
        'Last-Modified': this.baseMtime,
      }
      return { status: 200, headers, bytes: request.method === 'HEAD' ? empty : bytes }
    }

    if (request.method === 'DELETE') {
      if (this.objects.delete(key)) return { status: 204, headers: {}, bytes: empty }
      return { status: 404, headers: {}, bytes: empty }
    }

    return { status: 405, headers: {}, bytes: empty }
  }
}
