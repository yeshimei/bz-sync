/**
 * 测试用内存 S3（最小：PUT/GET/HEAD/DELETE + ListObjectsV2 分页），用假 RawHttpFn 注入 S3Store。
 * 不是生产实现，也不验证 SigV4 签名本身（只粗查 Authorization 的 accessKey 前缀）。
 */
import type { RawHttpFn, RawHttpRequest, RawHttpResponse } from '../../src/platform/raw-http'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const header = (headers: Record<string, string> | undefined, name: string): string | undefined => {
  if (!headers) return undefined
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === wanted) return value
  return undefined
}

export class MemoryS3 {
  readonly endpoint: string
  readonly bucket = 'bz-bucket'
  readonly region = 'us-east-1'
  readonly accessKeyId = 'AKIDEXAMPLE'
  readonly secretAccessKey = 'secret-example'
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string; mtime: number }>()
  readonly calls: Array<{ method: string; url: string; headers: Record<string, string> }> = []
  private clock = 1_760_000_000_000

  constructor(endpoint = 'https://s3.example.com') {
    this.endpoint = endpoint
  }

  seedFile(key: string, content: string | Uint8Array): void {
    const bytes = typeof content === 'string' ? utf8(content) : content.slice()
    this.clock += 1000
    this.objects.set(key, { bytes, contentType: 'application/octet-stream', mtime: this.clock })
  }

  readonly http: RawHttpFn = async (request) => this.handle(request)

  private handle(req: RawHttpRequest): RawHttpResponse {
    const url = new URL(req.url)
    const headers = req.headers ?? {}
    this.calls.push({ method: req.method, url: req.url, headers })
    const auth = header(headers, 'authorization') ?? ''
    if (!auth.startsWith(`AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/`)) {
      return { status: 403, headers: {}, bytes: utf8('<Error><Code>InvalidAccessKeyId</Code></Error>') }
    }
    const path = url.pathname
    const base = `/${this.bucket}`
    if (path !== base && !path.startsWith(`${base}/`)) {
      return { status: 404, headers: {}, bytes: utf8('<Error><Code>NoSuchBucket</Code></Error>') }
    }
    const key = path.startsWith(`${base}/`) ? decodeURIComponent(path.slice(base.length + 1)) : ''
    const list = url.searchParams.get('list-type') === '2'
    if (req.method === 'GET' && list && key === '') return this.list(url)
    if (!key) return { status: 400, headers: {}, bytes: utf8('<Error><Code>InvalidRequest</Code></Error>') }
    if (req.method === 'PUT') {
      const body = req.body
      const bytes =
        body instanceof Uint8Array
          ? body.slice()
          : typeof body === 'string'
            ? utf8(body)
            : body
              ? new Uint8Array(body)
              : new Uint8Array(0)
      this.clock += 1000
      this.objects.set(key, {
        bytes,
        contentType: header(headers, 'content-type') ?? 'application/octet-stream',
        mtime: this.clock,
      })
      return { status: 200, headers: {}, bytes: new Uint8Array(0) }
    }
    if (req.method === 'GET') {
      const found = this.objects.get(key)
      if (!found) return { status: 404, headers: {}, bytes: utf8('<Error><Code>NoSuchKey</Code></Error>') }
      return {
        status: 200,
        headers: {
          'content-type': found.contentType,
          'last-modified': new Date(found.mtime).toUTCString(),
          etag: '"etag"',
        },
        bytes: found.bytes.slice(),
      }
    }
    if (req.method === 'HEAD') {
      const found = this.objects.get(key)
      if (!found) return { status: 404, headers: {}, bytes: new Uint8Array(0) }
      return {
        status: 200,
        headers: {
          'content-length': String(found.bytes.length),
          'last-modified': new Date(found.mtime).toUTCString(),
          etag: '"etag"',
        },
        bytes: new Uint8Array(0),
      }
    }
    if (req.method === 'DELETE') {
      if (!this.objects.has(key)) return { status: 404, headers: {}, bytes: utf8('<Error><Code>NoSuchKey</Code></Error>') }
      this.objects.delete(key)
      return { status: 204, headers: {}, bytes: new Uint8Array(0) }
    }
    return { status: 400, headers: {}, bytes: utf8('<Error><Code>InvalidRequest</Code></Error>') }
  }

  private list(url: URL): RawHttpResponse {
    const prefix = url.searchParams.get('prefix') ?? ''
    const maxKeys = Math.max(1, Math.min(1000, Number(url.searchParams.get('max-keys') ?? '1000') || 1000))
    const start = Number(url.searchParams.get('continuation-token') ?? '0') || 0
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort()
    const slice = keys.slice(start, start + maxKeys)
    const truncated = start + maxKeys < keys.length
    const contents = slice
      .map((key) => {
        const object = this.objects.get(key)!
        return `<Contents><Key>${esc(key)}</Key><LastModified>${new Date(object.mtime).toISOString()}</LastModified><ETag>"etag"</ETag><Size>${object.bytes.length}</Size></Contents>`
      })
      .join('')
    const next = truncated ? `<NextContinuationToken>${start + maxKeys}</NextContinuationToken>` : ''
    const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${contents}<IsTruncated>${truncated}</IsTruncated>${next}</ListBucketResult>`
    return { status: 200, headers: { 'content-type': 'application/xml' }, bytes: utf8(xml) }
  }
}
