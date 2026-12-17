import { createHash, createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  amzDateOf,
  canonicalHeaders,
  canonicalQueryString,
  canonicalUri,
  clearSigV4Cache,
  rfc3986Encode,
  signV4,
  type SigV4Credentials,
  type SigV4Input,
} from '../src/platform/sigv4'

const EXAMPLE_CREDS: SigV4Credentials = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
}
const EXAMPLE_DATE = new Date('2013-05-24T00:00:00Z')
const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

function hex(buffer: Uint8Array | Buffer): string {
  return Buffer.from(buffer).toString('hex')
}

/** 独立实现（Node crypto）按 SigV4 规范重算签名，不复用被测实现里的任何函数 */
function independentSignature(canonicalRequest: string, amzDate: string, region: string, secret: string): string {
  const date = amzDate.slice(0, 8)
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, `${date}/${region}/s3/aws4_request`, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n')
  const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data).digest()
  const kDate = hmac(`AWS4${secret}`, date)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  return hex(hmac(kSigning, stringToSign))
}

describe('SigV4：AWS 官方示例向量', () => {
  it('GET Object（带 Range）逐字符断言 canonical request / string-to-sign / Authorization / 发送头', async () => {
    const result = await signV4(
      { method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', headers: { range: 'bytes=0-9' }, now: EXAMPLE_DATE },
      EXAMPLE_CREDS,
    )
    expect(result.canonicalRequest).toBe(
      [
        'GET',
        '/test.txt',
        '',
        'host:examplebucket.s3.amazonaws.com',
        'range:bytes=0-9',
        `x-amz-content-sha256:${EMPTY_HASH}`,
        'x-amz-date:20130524T000000Z',
        '',
        'host;range;x-amz-content-sha256;x-amz-date',
        EMPTY_HASH,
      ].join('\n'),
    )
    expect(result.stringToSign).toBe(
      [
        'AWS4-HMAC-SHA256',
        '20130524T000000Z',
        '20130524/us-east-1/s3/aws4_request',
        '7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972',
      ].join('\n'),
    )
    expect(result.signature).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41')
    expect(result.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    )
    expect(result.signedHeaders).toBe('host;range;x-amz-content-sha256;x-amz-date')
    expect(result.amzDate).toBe('20130524T000000Z')
    expect(result.headers['authorization']).toBe(result.authorization)
    expect(result.headers['x-amz-date']).toBe('20130524T000000Z')
    expect(result.headers['x-amz-content-sha256']).toBe(EMPTY_HASH)
    expect(result.headers['range']).toBe('bytes=0-9')
    // host 参与签名但不在实际发送头里（网络栈生成）；content-length 从不签
    expect(result.headers['host']).toBeUndefined()
    expect(result.headers['Host']).toBeUndefined()
    expect(result.headers['content-length']).toBeUndefined()
  })

  it('List Objects 官方示例（query 排序/空路径 canonical URI）', async () => {
    const result = await signV4(
      {
        method: 'GET',
        url: 'https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J',
        now: EXAMPLE_DATE,
      },
      EXAMPLE_CREDS,
    )
    expect(result.canonicalRequest).toBe(
      [
        'GET',
        '/',
        'max-keys=2&prefix=J',
        'host:examplebucket.s3.amazonaws.com',
        `x-amz-content-sha256:${EMPTY_HASH}`,
        'x-amz-date:20130524T000000Z',
        '',
        'host;x-amz-content-sha256;x-amz-date',
        EMPTY_HASH,
      ].join('\n'),
    )
    expect(result.signature).toBe('34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7')
    expect(result.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;x-amz-content-sha256;x-amz-date,Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7',
    )
  })
})

describe('SigV4：规范请求各段', () => {
  it('rfc3986Encode：保留 A-Z a-z 0-9 - _ . ~，其余百分号编码（大写 hex）', () => {
    expect(rfc3986Encode('AZaz09-_.~')).toBe('AZaz09-_.~')
    expect(rfc3986Encode("a b+c/d=e&f*g'h(i)j!k")).toBe('a%20b%2Bc%2Fd%3De%26f%2Ag%27h%28i%29j%21k')
    expect(rfc3986Encode('中文')).toBe('%E4%B8%AD%E6%96%87')
  })

  it('canonicalQueryString：+ = / 空格/中文/重复 key 按编码后 (key,value) 排序；不用 URLSearchParams 的 +', () => {
    const search =
      '?space=a%20b&plus=a%2Bb&slash=a%2Fb&eq=a%3Db&star=a*b&tick=a%27b&bang=a!b&paren=(a)&cn=%E4%B8%AD%E6%96%87&empty=&b=2&a=1&a=0'
    expect(canonicalQueryString(search)).toBe(
      [
        'a=0',
        'a=1',
        'b=2',
        'bang=a%21b',
        'cn=%E4%B8%AD%E6%96%87',
        'empty=',
        'eq=a%3Db',
        'paren=%28a%29',
        'plus=a%2Bb',
        'slash=a%2Fb',
        'space=a%20b',
        'star=a%2Ab',
        'tick=a%27b',
      ].join('&'),
    )
    expect(canonicalQueryString('')).toBe('')
    expect(canonicalQueryString('?')).toBe('')
    // 原生 '+' 是字面加号（不是空格），编码成 %2B
    expect(canonicalQueryString('?x=a+b')).toBe('x=a%2Bb')
  })

  it('canonicalUri：每段 AWS URI-encode、保留 /、$ 空格 + 中文都编码', () => {
    expect(canonicalUri('/test$file.text')).toBe('/test%24file.text')
    expect(canonicalUri('/a b/c+d')).toBe('/a%20b/c%2Bd')
    expect(canonicalUri('/中文/键')).toBe('/%E4%B8%AD%E6%96%87/%E9%94%AE')
    expect(canonicalUri('')).toBe('/')
    expect(canonicalUri('/a//b')).toBe('/a//b')
    expect(canonicalUri('/a/../b')).toBe('/a/../b')
  })

  it('canonicalHeaders：小写、trim、内部空白折叠、按名排序；host 参与，content-length 不签', () => {
    const result = canonicalHeaders({
      'X-Amz-Meta-Foo': '  a   b  ',
      'Content-Type': 'text/plain',
      Host: 'example.com',
      'Content-Length': '5',
    })
    expect(result.canonical).toBe('content-type:text/plain\nhost:example.com\nx-amz-meta-foo:a b\n')
    expect(result.signedHeaders).toBe('content-type;host;x-amz-meta-foo')
  })
})

describe('SigV4：签名行为', () => {
  it('PUT 带 body：x-amz-content-sha256 是真实 body 哈希；签名与独立 Node 计算一致', async () => {
    clearSigV4Cache()
    const body = new TextEncoder().encode('hello s3')
    const result = await signV4(
      { method: 'PUT', url: 'https://bucket.example.com/a/b.bin', headers: { 'Content-Type': 'application/octet-stream' }, body, now: new Date('2026-01-02T03:04:05Z') },
      { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', region: 'auto' },
    )
    expect(result.payloadHash).toBe(createHash('sha256').update(body).digest('hex'))
    expect(result.headers['x-amz-content-sha256']).toBe(result.payloadHash)
    expect(result.payloadHash).not.toBe(EMPTY_HASH)
    expect(result.amzDate).toBe('20260102T030405Z')
    expect(result.signedHeaders).toBe('content-type;host;x-amz-content-sha256;x-amz-date')
    expect(result.signature).toBe(independentSignature(result.canonicalRequest, '20260102T030405Z', 'auto', 'secret-example'))
    expect(result.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260102/auto/s3/aws4_request,SignedHeaders=${result.signedHeaders},Signature=${result.signature}`,
    )
    // 空 body 与有 body 的哈希/签名不同
    const empty = await signV4({ method: 'PUT', url: 'https://bucket.example.com/a/b.bin', now: new Date('2026-01-02T03:04:05Z') }, { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', region: 'auto' })
    expect(empty.payloadHash).toBe(EMPTY_HASH)
    expect(empty.signature).not.toBe(result.signature)
  })

  it('path-style 与 virtual-style host 不同 → 签名不同；日期/region/secret 变化 → 签名不同（缓存不串）', async () => {
    clearSigV4Cache()
    const now = new Date('2026-02-03T04:05:06Z')
    const creds: SigV4Credentials = { accessKeyId: 'AKID', secretAccessKey: 'secret-1', region: 'us-east-1' }
    const pathStyle = await signV4({ method: 'GET', url: 'https://s3.example.com/mybucket/a/b', now }, creds)
    const virtual = await signV4({ method: 'GET', url: 'https://mybucket.s3.example.com/a/b', now }, creds)
    expect(pathStyle.canonicalRequest).not.toBe(virtual.canonicalRequest)
    expect(pathStyle.signature).not.toBe(virtual.signature)
    expect(pathStyle.signedHeaders).toBe('host;x-amz-content-sha256;x-amz-date')
    expect(pathStyle.canonicalRequest).toContain('host:s3.example.com')
    expect(virtual.canonicalRequest).toContain('host:mybucket.s3.example.com')

    const otherDate = await signV4({ method: 'GET', url: 'https://s3.example.com/mybucket/a/b', now: new Date('2026-02-04T04:05:06Z') }, creds)
    const otherRegion = await signV4({ method: 'GET', url: 'https://s3.example.com/mybucket/a/b', now }, { ...creds, region: 'eu-west-1' })
    // 同一 (ak, date, region) 不同 secret：缓存 key 必须区分 secret，不能复用旧派生 key
    const otherSecret = await signV4({ method: 'GET', url: 'https://s3.example.com/mybucket/a/b', now }, { ...creds, secretAccessKey: 'secret-2' })
    const again = await signV4({ method: 'GET', url: 'https://s3.example.com/mybucket/a/b', now }, creds)
    expect(otherDate.signature).not.toBe(pathStyle.signature)
    expect(otherRegion.signature).not.toBe(pathStyle.signature)
    expect(otherSecret.signature).not.toBe(pathStyle.signature)
    expect(otherSecret.signature).toBe(independentSignature(otherSecret.canonicalRequest, '20260203T040506Z', 'us-east-1', 'secret-2'))
    expect(again.signature).toBe(pathStyle.signature)
    expect(again.authorization).toBe(pathStyle.authorization)
    clearSigV4Cache()
    expect((await signV4({ method: 'GET', url: 'https://s3.example.com/mybucket/a/b', now }, creds)).signature).toBe(pathStyle.signature)
  })

  it('sessionToken：加 x-amz-security-token 进签名与发送头，签名随之变化', async () => {
    clearSigV4Cache()
    const now = new Date('2026-02-03T04:05:06Z')
    const base: SigV4Credentials = { accessKeyId: 'AKID', secretAccessKey: 'secret-1', region: 'us-east-1' }
    const without = await signV4({ method: 'GET', url: 'https://s3.example.com/b/k', now }, base)
    const withToken = await signV4({ method: 'GET', url: 'https://s3.example.com/b/k', now }, { ...base, sessionToken: 'TOKEN-ABC+/=' })
    expect(withToken.signedHeaders).toBe('host;x-amz-content-sha256;x-amz-date;x-amz-security-token')
    expect(withToken.headers['x-amz-security-token']).toBe('TOKEN-ABC+/=')
    expect(withToken.canonicalRequest).toContain('x-amz-security-token:TOKEN-ABC+/=')
    expect(withToken.signature).not.toBe(without.signature)
    expect(withToken.signature).toBe(independentSignature(withToken.canonicalRequest, '20260203T040506Z', 'us-east-1', 'secret-1'))
  })

  it('amzDateOf 用 UTC；调用方传入的 host/content-length/authorization 不参与签名也不发送', async () => {
    expect(amzDateOf(new Date('2013-05-24T00:00:00Z'))).toBe('20130524T000000Z')
    expect(amzDateOf(new Date('2013-05-24T23:59:59Z'))).toBe('20130524T235959Z')
    const now = new Date('2026-02-03T04:05:06Z')
    const result = await signV4(
      {
        method: 'GET',
        url: 'https://real.example.com/b/k',
        headers: { Host: 'spoofed.example.com', 'Content-Length': '123', Authorization: 'old', 'X-Custom': 'v' },
        now,
      },
      { accessKeyId: 'AKID', secretAccessKey: 'secret-1', region: 'us-east-1' },
    )
    expect(result.canonicalRequest).toContain('host:real.example.com')
    expect(result.canonicalRequest).not.toContain('spoofed')
    expect(result.canonicalRequest).not.toContain('content-length')
    expect(result.canonicalRequest).not.toContain('old')
    expect(result.signedHeaders).toBe('host;x-amz-content-sha256;x-amz-date;x-custom')
    expect(result.headers['host']).toBeUndefined()
    expect(result.headers['content-length']).toBeUndefined()
    expect(result.headers['X-Custom'] ?? result.headers['x-custom']).toBe('v')
    expect(result.headers['authorization']).toBe(result.authorization)
  })
})
