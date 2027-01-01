import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { RawHttpFn } from '../src/platform/raw-http'
import { RemoteError } from '../src/platform/remote-store'
import {
  normalizeEtag,
  parseMultistatus,
  resolveWebdavLimits,
  WebdavStore,
  type XmlLimits,
  type WebdavStoreOptions,
} from '../src/platform/webdav-store'
import { DAV_BASE_MTIME, MemoryDav } from './helpers/memory-dav'

const fixture = (name: string): string => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8')
const AUTH = `Basic ${Buffer.from('alice:app-password').toString('base64')}`
const BASE_MTIME_MS = Date.parse(DAV_BASE_MTIME)

function makeStore(dav: MemoryDav, extra: Partial<WebdavStoreOptions> = {}): WebdavStore {
  return new WebdavStore({
    url: dav.endpoint,
    username: 'alice',
    password: 'app-password',
    http: dav.http,
    retry: { retries: 0 },
    ...extra,
  })
}

function headerOf(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === wanted) return value
  return undefined
}

function parseFailure(xml: string): RemoteError {
  try {
    parseMultistatus(xml, { endpointUrl: 'https://h.example/dav/' })
  } catch (error) {
    return error as RemoteError
  }
  throw new Error('expected parseMultistatus to throw')
}

describe('parseMultistatus fixtures（无 DOMParser，纯函数）', () => {
  it('Nextcloud：完整 URL href、propstat 数组（404 在前 200 在后）、弱 ETag', () => {
    const entries = parseMultistatus(fixture('webdav-nextcloud.xml'), {
      endpointUrl: 'https://cloud.example.com/remote.php/dav/files/alice/',
    })
    expect(entries).toEqual([
      { key: 'bz-sync/v1', isCollection: true, size: 0, mtime: Date.parse('Mon, 15 Dec 2025 07:00:00 GMT') },
      {
        key: `bz-sync/v1/blobs/${'a'.repeat(64)}`,
        isCollection: false,
        size: 12,
        mtime: Date.parse('Mon, 15 Dec 2025 08:00:00 GMT'),
        etag: 'etag-1',
      },
      { key: 'bz-sync/v1/devices/0123456789abcdef', isCollection: true, size: 0, mtime: Date.parse('Tue, 16 Dec 2025 09:00:00 GMT') },
      {
        key: 'bz-sync/v1/devices/0123456789abcdef/manifests/m-000000000007-abcdef01.json',
        isCollection: false,
        size: 345,
        mtime: Date.parse('Tue, 16 Dec 2025 09:30:00 GMT'),
        etag: 'etag-2',
      },
    ])
  })

  it('坚果云：站点绝对路径 href、percent-encoded 中文/空格/&/组合字符（NFC）、大写 D 前缀', () => {
    const entries = parseMultistatus(fixture('webdav-jianguoyun.xml'), { endpointUrl: 'https://dav.jianguoyun.com/dav/' })
    expect(entries).toEqual([
      { key: 'bz-sync', isCollection: true, size: 0, mtime: 0 },
      {
        key: 'bz-sync/笔记 目录/a.md',
        isCollection: false,
        size: 3,
        mtime: Date.parse('Wed, 17 Dec 2025 01:02:03 GMT'),
        etag: 'jy-1',
      },
      { key: 'bz-sync/a&b.md', isCollection: false, size: 5, mtime: Date.parse('Wed, 17 Dec 2025 01:02:04 GMT'), etag: 'jy-2' },
      { key: 'bz-sync/sub', isCollection: true, size: 0, mtime: 0 },
      { key: 'bz-sync/café.md', isCollection: false, size: 1, mtime: Date.parse('Wed, 17 Dec 2025 01:02:05 GMT'), etag: 'jy-3' },
    ])
    expect(entries.some((entry) => entry.key === 'bz-sync/cafe\u0301.md')).toBe(false)
  })

  it('Apache mod_dav：默认命名空间（无前缀）、propstat 数组（200 在前 404 在后）、零字节文件', () => {
    const entries = parseMultistatus(fixture('webdav-apache.xml'), { endpointUrl: 'https://files.example.com/webdav/' })
    expect(entries).toEqual([
      { key: 'bz-sync', isCollection: true, size: 0, mtime: 0 },
      { key: 'bz-sync/notes', isCollection: true, size: 0, mtime: Date.parse('Thu, 18 Dec 2025 10:00:00 GMT') },
      {
        key: 'bz-sync/notes/plan.md',
        isCollection: false,
        size: 128,
        mtime: Date.parse('Thu, 18 Dec 2025 10:01:00 GMT'),
        etag: 'apache-1',
      },
      { key: 'bz-sync/zero.md', isCollection: false, size: 0, mtime: Date.parse('Thu, 18 Dec 2025 10:02:00 GMT'), etag: 'apache-2' },
    ])
  })

  it('nginx dav：相对 href（. / file.md / sub/ / sub/nested.md）按 requestUrl 解析', () => {
    const entries = parseMultistatus(fixture('webdav-nginx.xml'), {
      endpointUrl: 'https://nginx.example.com/dav/',
      requestUrl: 'https://nginx.example.com/dav/bz-sync/',
    })
    expect(entries).toEqual([
      { key: 'bz-sync', isCollection: true, size: 0, mtime: 0 },
      { key: 'bz-sync/file.md', isCollection: false, size: 42, mtime: Date.parse('Fri, 19 Dec 2025 11:11:11 GMT'), etag: 'nginx-1' },
      { key: 'bz-sync/sub', isCollection: true, size: 0, mtime: 0 },
      {
        key: 'bz-sync/sub/nested.md',
        isCollection: false,
        size: 7,
        mtime: Date.parse('Fri, 19 Dec 2025 11:12:00 GMT'),
        etag: 'nginx-2',
      },
    ])
  })

  it('跳过 endpoint 之外的 href、404 propstat、缺 status 按成功；缺 href 的 response 忽略', () => {
    const xml = `<d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/dav/ok.md</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>5</d:getcontentlength></d:prop></d:propstat></d:response>
      <d:response><d:href>/other/nope.md</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>9</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
      <d:response><d:href>/dav/bad.md</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>
      <d:response><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
      <d:response><d:href>/dav/self.md</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>abc</d:getcontentlength><d:getlastmodified>not a date</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
    </d:multistatus>`
    const entries = parseMultistatus(xml, { endpointUrl: 'https://h.example/dav/' })
    expect(entries).toEqual([
      { key: 'ok.md', isCollection: false, size: 5, mtime: 0 },
      { key: 'self.md', isCollection: false, size: 0, mtime: 0 },
    ])
  })

  it('CDATA / 注释 / XML 实体（含数字实体）不破坏解析', () => {
    const xml = `<?xml version="1.0"?>
    <!-- a comment with <tags> inside -->
    <d:multistatus xmlns:d="DAV:">
      <d:response>
        <d:href>/dav/a&amp;b<![CDATA[&c]]>.md</d:href>
        <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>2</d:getcontentlength><d:getetag>&quot;q-1&quot;</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
      </d:response>
    </d:multistatus>`
    expect(parseMultistatus(xml, { endpointUrl: 'https://h.example/dav/' })).toEqual([
      { key: 'a&b&c.md', isCollection: false, size: 2, mtime: 0, etag: 'q-1' },
    ])
  })

  it.each([
    ['空串', ''],
    ['非 XML', 'not xml'],
    ['未闭合', '<d:multistatus xmlns:d="DAV:">'],
    ['标签不匹配', '<d:multistatus xmlns:d="DAV:"><d:response></d:multistatus>'],
    ['根不是 multistatus', '<d:foo xmlns:d="DAV:"/>'],
    ['截断标签', '<d:multistatus xmlns:d="DAV:"'],
    ['未闭合注释', '<d:multistatus><!-- oops'],
    ['两个根', '<d:multistatus/><d:multistatus/>'],
  ])('畸形 XML → RemoteError xml-parse：%s', (_label, xml) => {
    const error = parseFailure(xml)
    expect(error).toBeInstanceOf(RemoteError)
    expect(error.code).toBe('xml-parse')
  })

  it('endpointUrl 非法 → bad-url', () => {
    expect(parseMultistatus('<d:multistatus xmlns:d="DAV:"/>', { endpointUrl: 'https://h.example/dav/' })).toEqual([])
    let caught: unknown
    try {
      parseMultistatus('<d:multistatus xmlns:d="DAV:"/>', { endpointUrl: 'not a url' })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(RemoteError)
    expect((caught as RemoteError).code).toBe('bad-url')
  })
})

describe('normalizeEtag', () => {
  it('去 W/ 前缀与引号，空串 → undefined', () => {
    expect(normalizeEtag('W/"abc"')).toBe('abc')
    expect(normalizeEtag('w/"abc"')).toBe('abc')
    expect(normalizeEtag('"abc"')).toBe('abc')
    expect(normalizeEtag('abc')).toBe('abc')
    expect(normalizeEtag('  "abc"  ')).toBe('abc')
    expect(normalizeEtag('')).toBeUndefined()
    expect(normalizeEtag('W/""')).toBeUndefined()
    expect(normalizeEtag(undefined)).toBeUndefined()
    expect(normalizeEtag(null)).toBeUndefined()
  })
})

describe('WebdavStore 构造与 URL', () => {
  const http: RawHttpFn = async () => ({ status: 200, headers: {}, bytes: new Uint8Array(0) })

  it('非法 URL / 内嵌凭据 / query/hash → RemoteError bad-url', () => {
    for (const bad of [
      'not a url',
      'ftp://host/dav/',
      'https://user:pass@host/dav/',
      'https://host/dav/?x=1',
      'https://host/dav/#x',
      '',
    ]) {
      let caught: unknown
      try {
        new WebdavStore({ url: bad, username: 'u', password: 'p', http })
      } catch (error) {
        caught = error
      }
      expect(caught, bad).toBeInstanceOf(RemoteError)
      expect((caught as RemoteError).code, bad).toBe('bad-url')
    }
  })

  it('末尾斜杠自动补齐：url 不带 / 时请求仍落在 /dav/<key>', async () => {
    const dav = new MemoryDav()
    const store = new WebdavStore({
      url: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'app-password',
      http: dav.http,
      retry: { retries: 0 },
    })
    await store.put('k.txt', new Uint8Array([1, 2]))
    expect(dav.calls[0]!.url).toBe('https://dav.example.com/dav/k.txt')
  })
})

describe('WebdavStore 对象原语', () => {
  it('ensureCollection：逐级 MKCOL、已存在 405 视作成功、409 重试一次父级链', async () => {
    const dav = new MemoryDav()
    const store = makeStore(dav)
    await store.ensureCollection('a/b')
    expect(dav.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'MKCOL /dav/a/',
      'MKCOL /dav/a/b/',
    ])
    expect(dav.dirs.has('a')).toBe(true)
    expect(dav.dirs.has('a/b')).toBe(true)
    // 已存在：405 不抛错
    await store.ensureCollection('a/b')
    expect(dav.calls).toHaveLength(4)

    const dav2 = new MemoryDav()
    dav2.faults.push({ method: 'MKCOL', urlEndsWith: '/a/b/', status: 409, remaining: 1 })
    const store2 = makeStore(dav2)
    await store2.ensureCollection('a/b')
    expect(dav2.dirs.has('a/b')).toBe(true)
    expect(dav2.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'MKCOL /dav/a/',
      'MKCOL /dav/a/b/',
      'MKCOL /dav/a/',
      'MKCOL /dav/a/b/',
    ])
    // 空 key 是根：不发请求
    const dav3 = new MemoryDav()
    await makeStore(dav3).ensureCollection('')
    expect(dav3.calls).toHaveLength(0)
  })

  it('put 发二进制 body / Content-Type / Basic 认证，不带 Host 与 Content-Length', async () => {
    const dav = new MemoryDav()
    dav.seedDir('space')
    const store = makeStore(dav)
    const bytes = new Uint8Array([0, 1, 2, 250])
    await store.put('space/blob.bin', bytes)
    expect(dav.calls).toHaveLength(1)
    const call = dav.calls[0]!
    expect(call.method).toBe('PUT')
    expect(call.url).toBe('https://dav.example.com/dav/space/blob.bin')
    expect(call.headers.Authorization).toBe(AUTH)
    expect(headerOf(call.headers, 'content-type')).toBe('application/octet-stream')
    const names = Object.keys(call.headers).map((key) => key.toLowerCase())
    expect(names).not.toContain('host')
    expect(names).not.toContain('content-length')
    expect(call.body).toEqual(bytes)
    expect(dav.objects.get('space/blob.bin')!.bytes).toEqual(bytes)

    await store.put('note.md', new TextEncoder().encode('hi'), { contentType: 'text/markdown' })
    expect(headerOf(dav.calls[1]!.headers, 'content-type')).toBe('text/markdown')
  })

  it('get / head / delete：缺失返回 null（delete 幂等），meta 取响应头（ETag 归一化）', async () => {
    const dav = new MemoryDav()
    dav.seedFile('a/file.txt', 'hello')
    const store = makeStore(dav)
    const got = await store.get('a/file.txt')
    expect(got?.bytes).toEqual(new TextEncoder().encode('hello'))
    expect(got?.meta).toEqual({ key: 'a/file.txt', size: 5, mtime: BASE_MTIME_MS, etag: 'mem-etag' })
    const meta = await store.head('a/file.txt')
    expect(meta).toEqual({ key: 'a/file.txt', size: 5, mtime: BASE_MTIME_MS, etag: 'mem-etag' })
    expect(await store.get('missing.txt')).toBeNull()
    expect(await store.head('missing.txt')).toBeNull()
    await store.delete('a/file.txt')
    expect(dav.objects.has('a/file.txt')).toBe(false)
    await store.delete('a/file.txt')
    await store.delete('never.txt')
  })

  it('HEAD 405 → 退回 PROPFIND Depth 0 取元信息', async () => {
    const dav = new MemoryDav()
    dav.seedFile('obj.txt', '12345')
    dav.faults.push({ method: 'HEAD', urlEndsWith: '/obj.txt', status: 405, remaining: 1 })
    const store = makeStore(dav)
    const meta = await store.head('obj.txt')
    expect(meta).toEqual({ key: 'obj.txt', size: 5, mtime: BASE_MTIME_MS, etag: 'mem-etag' })
    expect(dav.calls.map((call) => call.method)).toEqual(['HEAD', 'PROPFIND'])
    expect(headerOf(dav.calls[1]!.headers, 'depth')).toBe('0')
  })

  it('HEAD 501 同样退回 PROPFIND Depth 0，且不把 501 当 5xx 重试', async () => {
    const dav = new MemoryDav()
    dav.seedFile('obj.txt', '12345')
    dav.faults.push({ method: 'HEAD', urlEndsWith: '/obj.txt', status: 501, remaining: 1 })
    const sleeps: number[] = []
    const store = makeStore(dav, { retry: { retries: 2, jitter: () => 0.5, sleep: async (ms) => { sleeps.push(ms) } } })
    const meta = await store.head('obj.txt')
    expect(meta?.size).toBe(5)
    expect(dav.calls.map((call) => call.method)).toEqual(['HEAD', 'PROPFIND'])
    expect(sleeps).toEqual([])
  })
})

describe('WebdavStore.list（递归、前缀、排序与剪枝）', () => {
  function seeded(): { dav: MemoryDav; store: WebdavStore } {
    const dav = new MemoryDav()
    dav.seedDir('a/b')
    dav.seedDir('a/c')
    dav.seedDir('x/y')
    dav.seedFile('root.txt', 'r')
    dav.seedFile('a/one.txt', '1')
    dav.seedFile('a/b/two.txt', '22')
    dav.seedFile('a/c/three.txt', '333')
    dav.seedFile('x/y/four.txt', '4444')
    return { dav, store: makeStore(dav) }
  }

  const propfinds = (dav: MemoryDav): string[] =>
    dav.calls.filter((call) => call.method === 'PROPFIND').map((call) => new URL(call.url).pathname)

  it('list("a/")：只递归相关目录，返回对象按 key 升序，不把目录当对象', async () => {
    const { dav, store } = seeded()
    const result = await store.list('a/')
    expect(result.map((meta) => meta.key)).toEqual(['a/b/two.txt', 'a/c/three.txt', 'a/one.txt'])
    expect(result[0]).toEqual({ key: 'a/b/two.txt', size: 2, mtime: BASE_MTIME_MS, etag: 'mem-etag' })
    expect(propfinds(dav)).toEqual(['/dav/a/', '/dav/a/b/', '/dav/a/c/'])
    for (const call of dav.calls) {
      expect(call.headers.Authorization).toBe(AUTH)
      expect(headerOf(call.headers, 'depth')).toBe('1')
      expect(headerOf(call.headers, 'content-type')).toBe('application/xml; charset=utf-8')
    }
  })

  it('前缀可以是半个文件名 / 目录名；空 prefix = 全量；不存在的前缀 → []', async () => {
    const { dav, store } = seeded()
    expect((await store.list('a/b')).map((meta) => meta.key)).toEqual(['a/b/two.txt'])
    expect(propfinds(dav)).toEqual(['/dav/a/', '/dav/a/b/'])
    expect((await store.list('a/one')).map((meta) => meta.key)).toEqual(['a/one.txt'])

    const { dav: dav2, store: store2 } = seeded()
    expect((await store2.list('')).map((meta) => meta.key)).toEqual([
      'a/b/two.txt',
      'a/c/three.txt',
      'a/one.txt',
      'root.txt',
      'x/y/four.txt',
    ])
    expect(propfinds(dav2)).toEqual(['/dav/', '/dav/a/', '/dav/a/b/', '/dav/a/c/', '/dav/x/', '/dav/x/y/'])

    const { store: store3 } = seeded()
    expect(await store3.list('nope/')).toEqual([])
  })

  it('非法 key / prefix → RemoteError bad-key，且不发任何请求', async () => {
    const { dav, store } = seeded()
    for (const action of [
      () => store.get('/abs'),
      () => store.head('a//b'),
      () => store.put('a/', new Uint8Array([1])),
      () => store.delete('a/../b'),
      () => store.list('/x'),
      () => store.list('a//b'),
    ]) {
      await expect(action()).rejects.toMatchObject({ code: 'bad-key' })
    }
    expect(dav.calls).toHaveLength(0)
  })
})

describe('WebdavStore 错误分类与重试（注入 sleep，不真睡）', () => {
  it('401 不重试；403 读=forbidden；写 403=not-writable；缺父目录的 PUT 409=not-writable', async () => {
    const dav = new MemoryDav()
    dav.seedFile('secret.txt', 'x')
    dav.faults.push({ method: 'GET', urlEndsWith: '/secret.txt', status: 401, remaining: 5 })
    const sleeps: number[] = []
    const store = makeStore(dav, { retry: { retries: 2, jitter: () => 0.5, sleep: async (ms) => { sleeps.push(ms) } } })
    await expect(store.get('secret.txt')).rejects.toMatchObject({ code: 'unauthorized' })
    expect(dav.calls).toHaveLength(1)
    expect(sleeps).toEqual([])

    const dav2 = new MemoryDav()
    dav2.seedFile('forbidden.txt', 'x')
    dav2.faults.push({ method: 'GET', urlEndsWith: '/forbidden.txt', status: 403, remaining: 1 })
    await expect(makeStore(dav2).get('forbidden.txt')).rejects.toMatchObject({ code: 'forbidden' })

    const dav3 = new MemoryDav()
    dav3.rejectPut = true
    await expect(makeStore(dav3).put('obj.txt', new Uint8Array([1]))).rejects.toMatchObject({ code: 'not-writable' })

    const dav4 = new MemoryDav()
    await expect(makeStore(dav4).put('missing-dir/obj.txt', new Uint8Array([1]))).rejects.toMatchObject({
      code: 'not-writable',
      status: 409,
    })
  })

  it('429 读 Retry-After 秒数并按其等待；随后成功', async () => {
    const dav = new MemoryDav()
    dav.seedFile('obj.txt', 'ok')
    dav.faults.push({ method: 'GET', urlEndsWith: '/obj.txt', status: 429, headers: { 'Retry-After': '2' }, remaining: 1 })
    const sleeps: number[] = []
    const store = makeStore(dav, { retry: { retries: 1, jitter: () => 0.5, sleep: async (ms) => { sleeps.push(ms) } } })
    const got = await store.get('obj.txt')
    expect(got?.bytes).toEqual(new TextEncoder().encode('ok'))
    expect(sleeps).toEqual([2000])
    expect(dav.calls.filter((call) => call.method === 'GET')).toHaveLength(2)
  })

  it('5xx 指数退避重试到上限后抛 server-error', async () => {
    const dav = new MemoryDav()
    dav.seedFile('obj.txt', 'ok')
    dav.faults.push({ method: 'GET', urlEndsWith: '/obj.txt', status: 503, remaining: 99 })
    const sleeps: number[] = []
    const store = makeStore(dav, { retry: { retries: 2, jitter: () => 0.5, sleep: async (ms) => { sleeps.push(ms) } } })
    await expect(store.get('obj.txt')).rejects.toMatchObject({ code: 'server-error', status: 503 })
    expect(sleeps).toEqual([500, 1000])
    expect(dav.calls).toHaveLength(3)
  })

  it('TLS 错不重试；网络错按退避重试；超时单独分类', async () => {
    const tlsCalls: string[] = []
    const tlsSleeps: number[] = []
    const tlsHttp: RawHttpFn = async (request) => {
      tlsCalls.push(request.url)
      throw new Error('net::ERR_CERT_AUTHORITY_INVALID')
    }
    const tlsStore = new WebdavStore({
      url: 'https://dav.example.com/dav/',
      username: 'u',
      password: 'p',
      http: tlsHttp,
      retry: { retries: 2, jitter: () => 0.5, sleep: async (ms) => { tlsSleeps.push(ms) } },
    })
    await expect(tlsStore.get('x')).rejects.toMatchObject({ code: 'tls' })
    expect(tlsCalls).toHaveLength(1)
    expect(tlsSleeps).toEqual([])

    const netCalls: string[] = []
    const netSleeps: number[] = []
    const netHttp: RawHttpFn = async (request) => {
      netCalls.push(request.url)
      throw new Error('connect ECONNREFUSED')
    }
    const netStore = new WebdavStore({
      url: 'https://dav.example.com/dav/',
      username: 'u',
      password: 'p',
      http: netHttp,
      retry: { retries: 1, jitter: () => 0.5, sleep: async (ms) => { netSleeps.push(ms) } },
    })
    await expect(netStore.get('x')).rejects.toMatchObject({ code: 'network' })
    expect(netCalls).toHaveLength(2)
    expect(netSleeps).toEqual([500])

    const never: RawHttpFn = () => new Promise(() => {})
    const slow = new WebdavStore({
      url: 'https://dav.example.com/dav/',
      username: 'u',
      password: 'p',
      http: never,
      timeoutMs: 5,
      retry: { retries: 0 },
    })
    await expect(slow.get('x')).rejects.toMatchObject({ code: 'timeout' })
  })

  it('PROPFIND 返回坏 XML → xml-parse，不重试', async () => {
    const dav = new MemoryDav()
    dav.faults.push({
      method: 'PROPFIND',
      urlEndsWith: '/dav/',
      status: 200,
      body: '<d:multistatus xmlns:d="DAV:">',
      remaining: 5,
    })
    const sleeps: number[] = []
    const store = makeStore(dav, { retry: { retries: 2, jitter: () => 0.5, sleep: async (ms) => { sleeps.push(ms) } } })
    await expect(store.list('')).rejects.toMatchObject({ code: 'xml-parse' })
    expect(dav.calls).toHaveLength(1)
    expect(sleeps).toEqual([])
  })
})

describe('WebdavStore.testConnection', () => {
  it('成功：MKCOL bz-sync 目录 → PUT 探针 → GET 校验 → DELETE 清理；baseKey 非空时先逐级建目录', async () => {
    const dav = new MemoryDav()
    const store = makeStore(dav)
    await store.testConnection()
    expect(dav.calls.map((call) => call.method)).toEqual(['MKCOL', 'PUT', 'GET', 'DELETE'])
    expect(new URL(dav.calls[0]!.url).pathname).toBe('/dav/bz-sync/')
    expect(new URL(dav.calls[1]!.url).pathname).toMatch(/^\/dav\/bz-sync\/\.bz-sync-write-probe-[0-9a-f]{12}$/)
    expect([...dav.objects.keys()].some((key) => key.includes('.bz-sync-write-probe'))).toBe(false)

    const dav2 = new MemoryDav()
    const store2 = makeStore(dav2)
    await store2.testConnection('base/sub')
    expect(dav2.calls.map((call) => call.method)).toEqual(['MKCOL', 'MKCOL', 'MKCOL', 'PUT', 'GET', 'DELETE'])
    expect(dav2.calls.slice(0, 3).map((call) => new URL(call.url).pathname)).toEqual([
      '/dav/base/',
      '/dav/base/sub/',
      '/dav/base/sub/bz-sync/',
    ])
    expect(new URL(dav2.calls[3]!.url).pathname).toMatch(/^\/dav\/base\/sub\/bz-sync\/\.bz-sync-write-probe-[0-9a-f]{12}$/)
    expect([...dav2.objects.keys()].some((key) => key.includes('.bz-sync-write-probe'))).toBe(false)
  })

  it('DAV 根不可写（坚果云：根下 PUT → 404 ObjectNotFound）也能通过：探针落在 bz-sync 目录里', async () => {
    const dav = new MemoryDav()
    dav.rejectRootPut = true
    const store = makeStore(dav)
    await store.testConnection()
    const putCall = dav.calls.find((call) => call.method === 'PUT')
    expect(putCall).toBeDefined()
    expect(new URL(putCall!.url).pathname).toMatch(/^\/dav\/bz-sync\/\.bz-sync-write-probe-/)
    expect(dav.dirs.has('bz-sync')).toBe(true)
    expect([...dav.objects.keys()].some((key) => key.includes('.bz-sync-write-probe'))).toBe(false)
  })

  it('PUT 被拒（403）→ not-writable；读回内容不一致 → not-writable 且仍清理探针', async () => {
    const dav = new MemoryDav()
    dav.rejectPut = true
    await expect(makeStore(dav).testConnection()).rejects.toMatchObject({ code: 'not-writable' })

    const dav2 = new MemoryDav()
    dav2.corruptProbeGet = true
    await expect(makeStore(dav2).testConnection()).rejects.toMatchObject({ code: 'not-writable' })
    expect([...dav2.objects.keys()].some((key) => key.includes('.bz-sync-write-probe'))).toBe(false)
  })
})

describe('WebDAV 资源上限（M1）', () => {
  const head = '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">'
  const tail = '</d:multistatus>'
  const response = (name: string): string =>
    `<d:response><d:href>/dav/${name}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>1</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
  function parseError(xml: string, limits?: Partial<XmlLimits>): RemoteError {
    try {
      parseMultistatus(xml, { endpointUrl: 'https://h.example/dav/', ...(limits ? { limits } : {}) })
    } catch (error) {
      return error as RemoteError
    }
    throw new Error('expected parseMultistatus to throw')
  }

  it('XML 字节上限（解析器自身与 list 预检）', async () => {
    const xml = `${head}${response('a.md')}${tail}`
    expect(parseError(xml, { maxXmlBytes: 50 }).code).toBe('remote-too-large')
    expect(parseMultistatus(xml, { endpointUrl: 'https://h.example/dav/' })).toHaveLength(1)

    const dav = new MemoryDav()
    dav.seedFile('a.md', 'x')
    await expect(makeStore(dav, { maxXmlBytes: 100 }).list('')).rejects.toMatchObject({ code: 'remote-too-large' })
  })

  it('XML 嵌套深度上限：超深 → remote-too-large；默认上限内正常', () => {
    const xml = `${head}${'<d:x>'.repeat(20)}${'</d:x>'.repeat(20)}${tail}`
    expect(parseError(xml, { maxXmlDepth: 10 }).code).toBe('remote-too-large')
    expect(parseMultistatus(xml, { endpointUrl: 'https://h.example/dav/' })).toEqual([])
  })

  it('XML 节点数上限：大量空元素洪泛 → remote-too-large', () => {
    const xml = `${head}${'<d:x/>'.repeat(100)}${tail}`
    expect(parseError(xml, { maxXmlNodes: 50 }).code).toBe('remote-too-large')
    expect(parseMultistatus(xml, { endpointUrl: 'https://h.example/dav/' })).toEqual([])
  })

  it('<response> 条目数上限：大量 response → remote-too-large', () => {
    const xml = `${head}${Array.from({ length: 20 }, (_, index) => response(`f${index}.md`)).join('')}${tail}`
    expect(parseError(xml, { maxResponses: 10 }).code).toBe('remote-too-large')
    expect(parseMultistatus(xml, { endpointUrl: 'https://h.example/dav/' })).toHaveLength(20)
  })

  it('list：maxObjects 计入目录/collection（不只最终对象）；边界内可列完', async () => {
    const dav = new MemoryDav()
    dav.seedDir('a/b')
    dav.seedFile('a/one.txt', '1')
    dav.seedFile('a/b/two.txt', '2')
    // 条目：目录 a、目录 a/b、文件 two.txt、文件 one.txt 共 4
    await expect(makeStore(dav, { maxObjects: 2 }).list('')).rejects.toMatchObject({ code: 'remote-too-large' })
    expect((await makeStore(dav, { maxObjects: 4 }).list('')).map((meta) => meta.key)).toEqual(['a/b/two.txt', 'a/one.txt'])
  })

  it('list：maxDepth / maxListRequests / maxListDirs 超限 → remote-too-large', async () => {
    const seed = (): MemoryDav => {
      const dav = new MemoryDav()
      dav.seedDir('a/b/c')
      dav.seedFile('a/b/c/deep.txt', 'd')
      return dav
    }
    await expect(makeStore(seed(), { maxDepth: 1 }).list('')).rejects.toMatchObject({ code: 'remote-too-large' })
    await expect(makeStore(seed(), { maxListRequests: 2 }).list('')).rejects.toMatchObject({ code: 'remote-too-large' })
    await expect(makeStore(seed(), { maxListDirs: 2 }).list('')).rejects.toMatchObject({ code: 'remote-too-large' })
    // 恰好够用（根 + a + a/b + a/b/c = 4 个目录/请求）
    expect((await makeStore(seed(), { maxListRequests: 4, maxListDirs: 4, maxDepth: 3 }).list('')).map((meta) => meta.key)).toEqual([
      'a/b/c/deep.txt',
    ])
  })

  it('重复条目（空/collection 洪泛）按 response 计数，不因去重绕过上限', () => {
    const repeated = Array.from({ length: 12 }, () => response('same.md')).join('')
    expect(parseError(`${head}${repeated}${tail}`, { maxResponses: 10 }).code).toBe('remote-too-large')
    const entries = parseMultistatus(`${head}${repeated}${tail}`, { endpointUrl: 'https://h.example/dav/' })
    expect(entries).toHaveLength(12)
  })

  it('limits 只能调小：超大/Infinity/NaN/0/负值都不放大；合法小值生效；深路径 + maxDepth 超大值仍按默认拒绝', async () => {
    const defaults = resolveWebdavLimits()
    expect(defaults).toMatchObject({
      maxDepth: 16,
      maxObjects: 20_000,
      maxListDirs: 2_000,
      maxListRequests: 4_000,
    })
    expect(defaults.xml).toEqual({ maxXmlBytes: 4 * 1024 * 1024, maxXmlDepth: 64, maxXmlNodes: 200_000, maxResponses: 10_000 })
    for (const bad of [1e9, Number.POSITIVE_INFINITY, Number.NaN, 0, -1, Number.MAX_SAFE_INTEGER]) {
      const limits = resolveWebdavLimits({
        maxDepth: bad,
        maxObjects: bad,
        maxListDirs: bad,
        maxListRequests: bad,
        maxXmlBytes: bad,
        maxXmlDepth: bad,
        maxXmlNodes: bad,
        maxResponses: bad,
      })
      expect(limits).toEqual(defaults)
    }
    const small = resolveWebdavLimits({
      maxDepth: 2,
      maxObjects: 5,
      maxListDirs: 3,
      maxListRequests: 4,
      maxXmlBytes: 1000,
      maxXmlDepth: 8,
      maxXmlNodes: 50,
      maxResponses: 7,
    })
    expect(small).toMatchObject({ maxDepth: 2, maxObjects: 5, maxListDirs: 3, maxListRequests: 4 })
    expect(small.xml).toEqual({ maxXmlBytes: 1000, maxXmlDepth: 8, maxXmlNodes: 50, maxResponses: 7 })

    const deep = new MemoryDav()
    let key = 'd'
    for (let i = 0; i < 20; i += 1) key += '/d'
    deep.seedDir(key)
    deep.seedFile(`${key}/deep.txt`, 'x')
    for (const maxDepth of [1e9, Number.POSITIVE_INFINITY, Number.NaN, 0, -5]) {
      await expect(makeStore(deep, { maxDepth }).list('')).rejects.toMatchObject({ code: 'remote-too-large' })
    }
    const shallow = new MemoryDav()
    shallow.seedDir('a/b')
    shallow.seedFile('a/b/x.txt', 'x')
    expect((await makeStore(shallow, { maxDepth: 2 }).list('')).map((meta) => meta.key)).toEqual(['a/b/x.txt'])
    await expect(makeStore(shallow, { maxDepth: 1 }).list('')).rejects.toMatchObject({ code: 'remote-too-large' })
  })

  it('parseMultistatus 的 maxXmlBytes 按 UTF-8 字节数（多字节样本边界）', () => {
    const text = '中文'.repeat(20)
    const xml = `${head}<d:x>${text}</d:x>${tail}`
    const bytes = Buffer.byteLength(xml, 'utf8')
    expect(xml.length).toBeLessThan(bytes)
    expect(parseError(xml, { maxXmlBytes: xml.length + 10 }).code).toBe('remote-too-large')
    expect(parseError(xml, { maxXmlBytes: bytes - 1 }).code).toBe('remote-too-large')
    expect(parseMultistatus(xml, { endpointUrl: 'https://h.example/dav/', limits: { maxXmlBytes: bytes } })).toEqual([])
  })
})
