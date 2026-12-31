import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import type { RawHttpFn, RawHttpResponse } from '../src/platform/raw-http'
import { isRetryableRemoteError, RemoteError } from '../src/platform/remote-store'
import { S3Store, type S3StoreOptions } from '../src/platform/s3-store'
import { signV4, type SigV4Credentials } from '../src/platform/sigv4'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5)
const CREDS: SigV4Credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', region: 'us-east-1' }

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  body?: string | Uint8Array | ArrayBuffer
}
type Responder = (req: Captured) => RawHttpResponse | Promise<RawHttpResponse>

function resp(status: number, body = '', headers: Record<string, string> = {}): RawHttpResponse {
  return { status, headers, bytes: utf8(body) }
}

function scripted(responses: Array<RawHttpResponse | Responder> | Responder): { http: RawHttpFn; calls: Captured[] } {
  const calls: Captured[] = []
  const http: RawHttpFn = async (req) => {
    const captured: Captured = { method: req.method, url: req.url, headers: req.headers ?? {}, body: req.body }
    calls.push(captured)
    if (typeof responses === 'function') return responses(captured)
    const item = responses[Math.min(calls.length - 1, responses.length - 1)] ?? resp(500)
    return typeof item === 'function' ? item(captured) : item
  }
  return { http, calls }
}

function makeStore(http: RawHttpFn, extra: Partial<S3StoreOptions> = {}): { store: S3Store; sleeps: number[] } {
  const sleeps: number[] = []
  const store = new S3Store({
    endpoint: 'https://s3.example.com',
    bucket: 'mybucket',
    region: CREDS.region,
    accessKeyId: CREDS.accessKeyId,
    secretAccessKey: CREDS.secretAccessKey,
    http,
    now: () => NOW,
    retry: { jitter: () => 0.5, sleep: async (ms) => { sleeps.push(ms) } },
    ...extra,
  })
  return { store, sleeps }
}

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function listXml(
  contents: Array<{ key: string; size?: number; mtime?: string; etag?: string }>,
  extra: { truncated?: boolean; next?: string } = {},
): string {
  const parts = contents
    .map(
      (item) =>
        `<Contents><Key>${esc(item.key)}</Key><LastModified>${item.mtime ?? '2026-01-01T00:00:00.000Z'}</LastModified><ETag>${esc(item.etag ?? '"etag"')}</ETag><Size>${item.size ?? 1}</Size></Contents>`,
    )
    .join('')
  const next = extra.next === undefined ? '' : `<NextContinuationToken>${esc(extra.next)}</NextContinuationToken>`
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts}<IsTruncated>${extra.truncated ? 'true' : 'false'}</IsTruncated>${next}</ListBucketResult>`
}

const errorXml = (code: string): string => `<?xml version="1.0"?><Error><Code>${code}</Code><Message>detail</Message></Error>`

async function expectRejectsCode(promise: Promise<unknown>, code: string): Promise<RemoteError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteError)
    expect((error as RemoteError).code).toBe(code)
    return error as RemoteError
  }
  throw new Error(`expected rejection with ${code}`)
}

describe('S3Store：URL / 请求 / 签名接线', () => {
  it('put：path-style URL、key 逐段 RFC3986 编码、body/真实 SHA-256、content-type、无 host 发送头；Authorization 与 signV4 对同一请求一致', async () => {
    const { http, calls } = scripted([resp(200)])
    const { store } = makeStore(http)
    const key = 'dir/hello world/$x+中文.bin'
    const bytes = utf8('payload')
    await store.put(key, bytes, { contentType: 'application/octet-stream' })
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.method).toBe('PUT')
    expect(call.url).toBe('https://s3.example.com/mybucket/dir/hello%20world/%24x%2B%E4%B8%AD%E6%96%87.bin')
    expect(call.body).toBe(bytes)
    expect(call.headers['host']).toBeUndefined()
    expect(call.headers['Host']).toBeUndefined()
    expect(call.headers['content-length']).toBeUndefined()
    expect(call.headers['x-amz-date']).toBe('20260102T030405Z')
    expect(call.headers['x-amz-content-sha256']).toBe(sha(bytes))
    expect(call.headers['content-type']).toBe('application/octet-stream')
    const expected = await signV4(
      { method: 'PUT', url: call.url, headers: { 'content-type': 'application/octet-stream' }, body: bytes, now: new Date(NOW) },
      CREDS,
    )
    expect(call.headers['authorization']).toBe(expected.authorization)
    expect(call.headers['authorization']).toContain('Credential=AKIDEXAMPLE/20260102/us-east-1/s3/aws4_request,')
    expect(call.headers['authorization']).toContain('SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date,')
  })

  it('virtual style：bucket.host/key；list URL 为 bucket.host/?…；签名 host 是 bucket.host；path/virtual 的 Authorization 不同', async () => {
    const key = 'bz-sync/v1/sp/blobs/abc'
    const v = scripted([resp(200), resp(200, listXml([]))])
    const { store: virtual } = makeStore(v.http, { urlStyle: 'virtual' })
    await virtual.put(key, utf8('x'))
    await virtual.list('bz-sync/v1/sp/devices/')
    expect(v.calls[0]!.url).toBe('https://mybucket.s3.example.com/bz-sync/v1/sp/blobs/abc')
    expect(v.calls[1]!.url.startsWith('https://mybucket.s3.example.com/?')).toBe(true)
    const expectedList = await signV4({ method: 'GET', url: v.calls[1]!.url, now: new Date(NOW) }, CREDS)
    expect(v.calls[1]!.headers['authorization']).toBe(expectedList.authorization)
    expect(expectedList.canonicalRequest).toContain('host:mybucket.s3.example.com')

    const p = scripted([resp(200)])
    const { store: pathStyle } = makeStore(p.http)
    await pathStyle.put(key, utf8('x'))
    expect(p.calls[0]!.url).toBe('https://s3.example.com/mybucket/bz-sync/v1/sp/blobs/abc')
    expect(p.calls[0]!.headers['authorization']).not.toBe(v.calls[0]!.headers['authorization'])
  })

  it('sessionToken：x-amz-security-token 进发送头与签名（Authorization 与 signV4 一致）', async () => {
    const { http, calls } = scripted([resp(200)])
    const creds = { ...CREDS, sessionToken: 'TOKEN+/=' }
    const { store } = makeStore(http, { sessionToken: 'TOKEN+/=' })
    await store.delete('a/b')
    expect(calls[0]!.headers['x-amz-security-token']).toBe('TOKEN+/=')
    const expected = await signV4({ method: 'DELETE', url: calls[0]!.url, now: new Date(NOW) }, creds)
    expect(calls[0]!.headers['authorization']).toBe(expected.authorization)
    expect(expected.signedHeaders).toBe('host;x-amz-content-sha256;x-amz-date;x-amz-security-token')
  })

  it('key 校验：空/前导斜线/../反斜杠/控制字符/尾斜杠 → bad-key，不发请求；非法 endpoint → 构造抛 bad-url', async () => {
    const { http, calls } = scripted([resp(200)])
    const { store } = makeStore(http)
    for (const key of ['', '/abs', 'a/../b', 'a\\b', 'a\u0001b', 'trail/', 'a/./b']) {
      await expectRejectsCode(store.get(key), 'bad-key')
      await expectRejectsCode(store.put(key, utf8('x')), 'bad-key')
    }
    expect(calls).toHaveLength(0)
    for (const endpoint of ['ftp://x', 'https://u:p@host', 'https://host/?x=1', 'not a url']) {
      expect(() => makeStore(http, { endpoint })).toThrow(RemoteError)
    }
    try {
      makeStore(http, { endpoint: 'https://u:p@host' })
    } catch (error) {
      expect((error as RemoteError).code).toBe('bad-url')
    }
  })
})

describe('S3Store：ListObjectsV2 分页与解析', () => {
  it('单页：Contents 数组/单对象/空结果；ETag 归一；LastModified→mtime；Size；按 key 升序；半开 prefix 过滤；query 编码', async () => {
    const two = scripted([
      resp(
        200,
        listXml([
          { key: 'b/2', size: 2, etag: '"e2"' },
          { key: 'a/1', size: 1, etag: 'W/"e1"' },
          { key: 'other/9', size: 9 },
        ]),
      ),
    ])
    const { store } = makeStore(two.http)
    const list = await store.list('pre/')
    expect(list.map((meta) => meta.key)).toEqual([]) // 响应里的 key 都不以 pre/ 开头 → 半开 prefix 过滤
    const all = scripted([resp(200, listXml([{ key: 'b/2', size: 2, etag: '"e2"' }, { key: 'a/1', size: 1, etag: 'W/"e1"' }]))])
    const { store: store2 } = makeStore(all.http)
    const metas = await store2.list('')
    expect(metas.map((meta) => meta.key)).toEqual(['a/1', 'b/2'])
    expect(metas[0]).toMatchObject({ key: 'a/1', size: 1, etag: 'e1', mtime: Date.parse('2026-01-01T00:00:00.000Z') })
    expect(metas[1]).toMatchObject({ key: 'b/2', size: 2, etag: 'e2' })
    const rawUrl = all.calls[0]!.url
    expect(rawUrl.startsWith('https://s3.example.com/mybucket?')).toBe(true)
    expect(rawUrl).toContain('list-type=2')
    expect(rawUrl).toContain('max-keys=1000')
    expect(new URL(rawUrl).searchParams.get('list-type')).toBe('2')

    const single = scripted([resp(200, listXml([{ key: 'only' }]))])
    expect((await makeStore(single.http).store.list('')).map((meta) => meta.key)).toEqual(['only'])
    const empty = scripted([resp(200, '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>')])
    expect(await makeStore(empty.http).store.list('')).toEqual([])
  })

  it('多页：IsTruncated + NextContinuationToken 回传（+ / = 空格按 RFC3986 编码）、合并去重、稳定升序', async () => {
    const page1 = listXml(
      [
        { key: 'b', size: 2 },
        { key: 'a', size: 1 },
      ],
      { truncated: true, next: 'tok+/= next' },
    )
    const page2 = listXml(
      [
        { key: 'b', size: 2 },
        { key: 'c', size: 3 },
      ],
      { truncated: false },
    )
    const { http, calls } = scripted([resp(200, page1), resp(200, page2)])
    const { store } = makeStore(http)
    const metas = await store.list('')
    expect(calls).toHaveLength(2)
    expect(metas.map((meta) => meta.key)).toEqual(['a', 'b', 'c'])
    expect(metas.find((meta) => meta.key === 'b')!.size).toBe(2)
    const second = calls[1]!.url
    expect(second).toContain('continuation-token=tok%2B%2F%3D%20next')
    expect(second).not.toContain('tok+/=')
    expect(new URL(second).searchParams.get('continuation-token')).toBe('tok+/= next')
    expect(second).toContain('list-type=2')
  })

  it('IsTruncated=true 但缺/空 NextContinuationToken → s3-list-truncated（不静默截断、不重试）', async () => {
    for (const xml of [
      listXml([{ key: 'a' }], { truncated: true }),
      listXml([{ key: 'a' }], { truncated: true, next: '' }),
    ]) {
      const { http, calls } = scripted([resp(200, xml)])
      const { store } = makeStore(http)
      await expectRejectsCode(store.list(''), 's3-list-truncated')
      expect(calls).toHaveLength(1)
      expect(isRetryableRemoteError(new RemoteError('s3-list-truncated'))).toBe(false)
    }
  })

  it('数量/页数保护：超过 maxListObjects 或 maxListPages → remote-too-large（不无限翻页）', async () => {
    const twoPerPage = (req: Captured): RawHttpResponse => {
      const token = new URL(req.url).searchParams.get('continuation-token') ?? '0'
      const n = Number(token)
      return resp(200, listXml([{ key: `k${n}a` }, { key: `k${n}b` }], { truncated: true, next: String(n + 1) }))
    }
    const a = scripted(twoPerPage)
    const { store: s1 } = makeStore(a.http, { maxListObjects: 3, maxKeys: 2 })
    await expectRejectsCode(s1.list(''), 'remote-too-large')
    expect(a.calls.length).toBeLessThanOrEqual(2)

    const onePerPage = (req: Captured): RawHttpResponse => {
      const token = new URL(req.url).searchParams.get('continuation-token') ?? '0'
      const n = Number(token)
      return resp(200, listXml([{ key: `k${n}` }], { truncated: true, next: String(n + 1) }))
    }
    const b = scripted(onePerPage)
    const { store: s2 } = makeStore(b.http, { maxListPages: 3, maxListObjects: 1000, maxKeys: 1 })
    await expectRejectsCode(s2.list(''), 'remote-too-large')
    expect(b.calls.length).toBeLessThanOrEqual(3)
  })
})

describe('S3Store：get / head / delete 与错误映射', () => {
  it('get 200 返回 bytes；404（含 NoSuchKey）→ null；head 200 meta（size/mtime/etag）；head 404 → null；delete 204/200/404 成功；403 不吞', async () => {
    const bytes = utf8('hello s3')
    const handler = (req: Captured): RawHttpResponse => {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path.endsWith('/exists.txt')) return resp(200, '', {})
      if (req.method === 'GET' && path.endsWith('/missing.txt')) return resp(404, errorXml('NoSuchKey'))
      if (req.method === 'HEAD' && path.endsWith('/exists.txt')) {
        return { status: 200, headers: { 'content-length': '8', 'last-modified': 'Wed, 01 Jan 2026 00:00:00 GMT', etag: '"abc"' }, bytes: new Uint8Array(0) }
      }
      if (req.method === 'HEAD') return { status: 404, headers: {}, bytes: new Uint8Array(0) }
      if (req.method === 'DELETE' && path.endsWith('/gone.txt')) return resp(204)
      if (req.method === 'DELETE' && path.endsWith('/forbidden.txt')) return resp(403, errorXml('AccessDenied'))
      if (req.method === 'DELETE') return resp(404, errorXml('NoSuchKey'))
      if (req.method === 'GET') return resp(403, errorXml('AccessDenied'))
      return resp(500)
    }
    const { http } = scripted(handler)
    const { store } = makeStore(http)
    const got = await store.get('exists.txt')
    expect(got?.bytes).toEqual(new Uint8Array(0))
    expect(got?.meta.key).toBe('exists.txt')
    expect(await store.get('missing.txt')).toBeNull()
    const meta = await store.head('exists.txt')
    expect(meta).toMatchObject({ key: 'exists.txt', size: 8, etag: 'abc', mtime: Date.parse('Wed, 01 Jan 2026 00:00:00 GMT') })
    expect(await store.head('missing.txt')).toBeNull()
    await expect(store.delete('gone.txt')).resolves.toBeUndefined()
    await expect(store.delete('missing.txt')).resolves.toBeUndefined()
    await expectRejectsCode(store.delete('forbidden.txt'), 'access-denied')
    await expectRejectsCode(store.get('denied.txt'), 'access-denied')
  })

  it('错误 XML Code 映射（不重试）：SignatureDoesNotMatch/InvalidAccessKeyId/AuthorizationHeaderMalformed→signature-mismatch；AccessDenied→access-denied；RequestTimeTooSkewed/RequestExpired→clock-skew；InvalidBucketName→bad-request；403 无 Code→forbidden；401→unauthorized', async () => {
    const cases: Array<[number, string, string, boolean]> = [
      [403, errorXml('SignatureDoesNotMatch'), 'signature-mismatch', false],
      [403, errorXml('InvalidAccessKeyId'), 'signature-mismatch', false],
      [400, errorXml('AuthorizationHeaderMalformed'), 'signature-mismatch', false],
      [403, errorXml('AccessDenied'), 'access-denied', false],
      [400, errorXml('RequestTimeTooSkewed'), 'clock-skew', false],
      [403, errorXml('RequestExpired'), 'clock-skew', false],
      [400, errorXml('InvalidBucketName'), 'bad-request', false],
      [403, 'no body at all', 'forbidden', false],
      [401, '', 'unauthorized', false],
    ]
    for (const [status, body, expected, retryable] of cases) {
      const { http, calls } = scripted([resp(status, body)])
      const { store } = makeStore(http)
      const error = await expectRejectsCode(store.get('a.txt'), expected)
      expect(calls, expected).toHaveLength(1)
      expect(isRetryableRemoteError(error), expected).toBe(retryable)
      expect(error.message).not.toContain('secret-example')
      expect(error.message).not.toContain('AWS4-HMAC-SHA256')
      expect(error.message).not.toContain('Credential=')
    }
  })

  it('list 404 NoSuchBucket → not-found；list 坏 XML → xml-parse；list XML 超限 → remote-too-large（都不重试）', async () => {
    const a = scripted([resp(404, errorXml('NoSuchBucket'))])
    await expectRejectsCode(makeStore(a.http).store.list(''), 'not-found')
    expect(a.calls).toHaveLength(1)
    const b = scripted([resp(200, 'this is <<< not xml')])
    await expectRejectsCode(makeStore(b.http).store.list(''), 'xml-parse')
    expect(b.calls).toHaveLength(1)
    const big = `<ListBucketResult><IsTruncated>false</IsTruncated><Padding>${'x'.repeat(2000)}</Padding></ListBucketResult>`
    const c = scripted([resp(200, big)])
    await expectRejectsCode(makeStore(c.http, { limits: { maxXmlBytes: 500 } }).store.list(''), 'remote-too-large')
    expect(c.calls).toHaveLength(1)
  })

  it('SlowDown / 503 / 429 可重试：SlowDown→slow-down、429→rate-limited（Retry-After 生效）、503 无 Code→slow-down；5xx 重试次数上限', async () => {
    const a = scripted([resp(503, errorXml('SlowDown')), resp(200, '')])
    const sa = makeStore(a.http)
    await expect(sa.store.get('k')).resolves.toBeDefined()
    expect(a.calls).toHaveLength(2)
    expect(sa.sleeps).toEqual([500])

    const b = scripted([resp(429, errorXml('SlowDown'), { 'retry-after': '7' }), resp(200, '')])
    const sb = makeStore(b.http)
    await expect(sb.store.get('k')).resolves.toBeDefined()
    expect(b.calls).toHaveLength(2)
    expect(sb.sleeps).toEqual([7000])

    const c = scripted([resp(503, ''), resp(200, '')])
    const sc = makeStore(c.http)
    await expect(sc.store.get('k')).resolves.toBeDefined()
    expect(c.calls).toHaveLength(2)
    expect(sc.sleeps).toEqual([500])

    const d = scripted([resp(500, ''), resp(500, ''), resp(500, '')])
    const sd = makeStore(d.http, { retry: { retries: 2, jitter: () => 0.5, sleep: async (ms) => { sd.sleeps.push(ms) } } })
    await expectRejectsCode(sd.store.get('k'), 'server-error')
    expect(d.calls).toHaveLength(3)
    expect(sd.sleeps).toEqual([500, 1000])
  })

  it('clock-skew：Date 头偏差 >15min 且 400/401/403 → clock-skew（不自动校正、不重试）；15min 内/404/200 不误报', async () => {
    const future = new Date(NOW + 20 * 60 * 1000).toUTCString()
    const near = new Date(NOW + 10 * 60 * 1000).toUTCString()
    const a = scripted([resp(403, errorXml('SignatureDoesNotMatch'), { date: future })])
    const ea = await expectRejectsCode(makeStore(a.http).store.get('k'), 'clock-skew')
    expect(a.calls).toHaveLength(1)
    expect(isRetryableRemoteError(ea)).toBe(false)
    // 同一响应但服务器时间在 15 分钟内 → 原错误
    const b = scripted([resp(403, errorXml('SignatureDoesNotMatch'), { date: near })])
    await expectRejectsCode(makeStore(b.http).store.get('k'), 'signature-mismatch')
    // 403 AccessDenied + 偏差 → clock-skew（按 Date 优先提示时钟）
    const c = scripted([resp(403, errorXml('AccessDenied'), { date: future })])
    await expectRejectsCode(makeStore(c.http).store.get('k'), 'clock-skew')
    // 404 不因 Date 偏差变成 clock-skew；200 成功不被 Date 偏差影响
    const d = scripted([resp(404, errorXml('NoSuchKey'), { date: future }), resp(200, '', { date: future })])
    const sd = makeStore(d.http)
    expect(await sd.store.get('k')).toBeNull()
    await expect(sd.store.put('k', utf8('x'))).resolves.toBeUndefined()
  })

  it('XML 安全：错误体里的 XXE/实体炸弹不展开（按状态码分类）；坏 XML 错误体不崩；错误 message 不含原始 XML/凭据', async () => {
    const xxe = `<!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Error><Code>&xxe;</Code><Message>&xxe;</Message></Error>`
    const a = scripted([resp(403, xxe)])
    const err = await expectRejectsCode(makeStore(a.http).store.get('k'), 'forbidden')
    expect(err.message).not.toContain('/etc/passwd')
    expect(err.message).not.toContain('secret-example')
    const b = scripted([resp(403, '<Error><Code>AccessDenied')])
    await expectRejectsCode(makeStore(b.http).store.get('k'), 'forbidden')
    // 实体展开后也不是已知 Code → 403 仍映射 forbidden，不会因 &xxe; 误判为 signature-mismatch
    const c = scripted([resp(403, errorXml('&xxe;'))])
    await expectRejectsCode(makeStore(c.http).store.get('k'), 'forbidden')
  })
})

describe('S3Store：testConnection 与契约', () => {
  it('testConnection：PUT 探针 → GET 校验 → DELETE 清理（含 prefix）；读回不一致 → not-writable 且仍清理；403 分类且仍清理', async () => {
    let stored: Uint8Array | undefined
    const okHandler = (req: Captured): RawHttpResponse => {
      if (req.method === 'PUT') {
        stored = req.body instanceof Uint8Array ? req.body : utf8(String(req.body ?? ''))
        return resp(200)
      }
      if (req.method === 'GET') return { status: 200, headers: {}, bytes: stored ? stored.slice() : new Uint8Array(0) }
      if (req.method === 'DELETE') {
        stored = undefined
        return resp(204)
      }
      return resp(500)
    }
    const a = scripted(okHandler)
    const { store } = makeStore(a.http)
    await store.testConnection('team/vault')
    expect(a.calls.map((call) => call.method)).toEqual(['PUT', 'GET', 'DELETE'])
    for (const call of a.calls) {
      expect(new URL(call.url).pathname.startsWith('/mybucket/team/vault/.bz-sync-write-probe-')).toBe(true)
    }
    expect(stored).toBeUndefined()

    let puts = 0
    const mismatch = (req: Captured): RawHttpResponse => {
      if (req.method === 'PUT') {
        puts += 1
        return resp(200)
      }
      if (req.method === 'GET') return resp(200, 'different-bytes')
      if (req.method === 'DELETE') return resp(204)
      return resp(500)
    }
    const b = scripted(mismatch)
    await expectRejectsCode(makeStore(b.http).store.testConnection(), 'not-writable')
    expect(puts).toBe(1)
    expect(b.calls.map((call) => call.method)).toEqual(['PUT', 'GET', 'DELETE'])
    // 无 prefix 时探针在桶根
    expect(new URL(b.calls[0]!.url).pathname.startsWith('/mybucket/.bz-sync-write-probe-')).toBe(true)

    const denied = (req: Captured): RawHttpResponse => (req.method === 'PUT' ? resp(403, errorXml('AccessDenied')) : resp(204))
    const c = scripted(denied)
    await expectRejectsCode(makeStore(c.http).store.testConnection(), 'access-denied')
    expect(c.calls.map((call) => call.method)).toEqual(['PUT', 'DELETE'])
  })

  it('契约：重复 put 同 key 幂等成功；delete 404 幂等；get/head 不存在为 null；list 结果稳定升序', async () => {
    const objects = new Map<string, Uint8Array>()
    const handler = (req: Captured): RawHttpResponse => {
      const path = new URL(req.url).pathname.replace('/mybucket/', '')
      if (req.method === 'PUT') {
        objects.set(path, req.body instanceof Uint8Array ? req.body : utf8(String(req.body ?? '')))
        return resp(200)
      }
      if (req.method === 'GET') {
        const found = objects.get(path)
        return found ? { status: 200, headers: {}, bytes: found.slice() } : resp(404, errorXml('NoSuchKey'))
      }
      if (req.method === 'HEAD') {
        const found = objects.get(path)
        return found ? { status: 200, headers: { 'content-length': String(found.length) }, bytes: new Uint8Array(0) } : { status: 404, headers: {}, bytes: new Uint8Array(0) }
      }
      if (req.method === 'DELETE') {
        objects.delete(path)
        return resp(204)
      }
      return resp(500)
    }
    const { http, calls } = scripted(handler)
    const { store } = makeStore(http)
    await store.put('a/b.bin', utf8('one'))
    await store.put('a/b.bin', utf8('one'))
    expect(objects.size).toBe(1)
    expect(await store.get('a/b.bin')).toMatchObject({ meta: { key: 'a/b.bin', size: 3 } })
    expect(new TextDecoder().decode((await store.get('a/b.bin'))!.bytes)).toBe('one')
    expect(await store.head('a/b.bin')).toMatchObject({ key: 'a/b.bin', size: 3 })
    await expect(store.delete('a/b.bin')).resolves.toBeUndefined()
    await expect(store.delete('a/b.bin')).resolves.toBeUndefined()
    expect(await store.get('a/b.bin')).toBeNull()
    expect(await store.head('a/b.bin')).toBeNull()
    expect(calls.every((call) => call.headers['authorization']?.startsWith('AWS4-HMAC-SHA256 '))).toBe(true)
  })
})
