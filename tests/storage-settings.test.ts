import { describe, expect, it } from 'vitest'

import { defaultSettings, normalizeSettings, normalizeStorages } from '../src/core/settings'
import type { StorageConfig } from '../src/core/types'
import { createSpace } from '../src/platform/storage-crypto'

function valid(over: Partial<StorageConfig> = {}): StorageConfig {
  return {
    id: 'abc123',
    name: '我的 Nextcloud',
    kind: 'webdav',
    autoSync: true,
    endpoint: 'https://cloud.example.com/remote.php/dav/files/alice',
    username: 'alice',
    password: 'app-password',
    ...over,
  }
}

describe('normalizeStorages：类型与坏值', () => {
  it('非数组 → []；坏条目/未知 kind 安全丢弃；合法条目保留', () => {
    expect(normalizeStorages(undefined)).toEqual([])
    expect(normalizeStorages(null)).toEqual([])
    expect(normalizeStorages('nope')).toEqual([])
    expect(normalizeStorages({})).toEqual([])
    const out = normalizeStorages([
      null,
      42,
      'str',
      {},
      { ...valid(), kind: 'ftp' },
      { ...valid(), endpoint: 42 },
      valid(),
    ])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ id: 'abc123', kind: 'webdav', endpoint: valid().endpoint, username: 'alice', password: 'app-password' })
  })

  it('旧配置升级无感：没有 storages → []，其它字段默认值不变', () => {
    const settings = normalizeSettings({ deviceName: '旧电脑', peers: [] })
    expect(settings.storages).toEqual([])
    expect(settings.deviceName).toBe('旧电脑')
    expect(settings.syncIntervalSec).toBe(30)
    expect(defaultSettings('x').storages).toEqual([])
    // 第三个参数（previous）可选：旧两参数调用仍可用
    expect(normalizeSettings({ storages: [valid()] }, 'x').storages).toHaveLength(1)
  })

  it('normalizeSettings 保留 storages 并归一', () => {
    const settings = normalizeSettings({ storages: [valid(), { ...valid({ id: 'b' }), endpoint: 'ftp://x' }], deviceName: 'A' })
    expect(settings.storages).toHaveLength(1)
    expect(settings.storages?.[0]?.id).toBe('abc123')
  })
})

describe('normalizeStorages：endpoint 校验', () => {
  it('https 通过；http 仅 localhost/127.0.0.1/::1 或显式 allowInsecureHttp', () => {
    const https = valid({ endpoint: 'https://dav.example.com/dav' })
    expect(normalizeStorages([https])).toHaveLength(1)
    for (const endpoint of ['http://localhost:8080/dav', 'http://127.0.0.1:8080/dav', 'http://[::1]:8080/dav']) {
      expect(normalizeStorages([valid({ endpoint })]), endpoint).toHaveLength(1)
    }
    const lan = 'http://192.168.1.10:8080/dav'
    expect(normalizeStorages([valid({ endpoint: lan })])).toEqual([])
    expect(normalizeStorages([valid({ endpoint: lan, allowInsecureHttp: true })])).toHaveLength(1)
    expect(normalizeStorages([valid({ endpoint: 'http://dav.example.com/dav', allowInsecureHttp: true })])).toHaveLength(1)
  })

  it('非法 URL / 非 http(s) / 内嵌凭据 / query / hash / 超长 → 丢弃', () => {
    for (const endpoint of [
      'not a url',
      'ftp://host/dav',
      'https://user:pass@host/dav',
      'https://host/dav?x=1',
      'https://host/dav#frag',
      '',
      `https://host/${'a'.repeat(2048)}`,
      42 as unknown as string,
    ]) {
      expect(normalizeStorages([valid({ endpoint })]), String(endpoint).slice(0, 40)).toEqual([])
    }
  })
})

describe('normalizeStorages：prefix', () => {
  it('去首尾斜杠、保留中间段；空 → 缺省', () => {
    expect(normalizeStorages([valid({ prefix: '/bz-sync/' })])[0]?.prefix).toBe('bz-sync')
    expect(normalizeStorages([valid({ prefix: 'team/vault' })])[0]?.prefix).toBe('team/vault')
    expect(normalizeStorages([valid({ prefix: '' })])[0]?.prefix).toBeUndefined()
    expect(normalizeStorages([valid({ prefix: '///' })])[0]?.prefix).toBeUndefined()
  })

  it('拒绝 .. / 空段 / 反斜杠 / 控制字符 / 超长', () => {
    for (const prefix of ['../x', 'a/../b', 'a/./b', 'a//b', 'a\\b', 'a\u0001b', 'a\nb', 'a'.repeat(257)]) {
      expect(normalizeStorages([valid({ prefix })]), JSON.stringify(prefix)).toEqual([])
    }
    expect(normalizeStorages([valid({ prefix: 42 as unknown as string })])).toEqual([])
  })
})

describe('normalizeStorages：凭据继承与安全', () => {
  it('编辑时 password/accessKeyId/secretAccessKey/sessionToken 留空或缺失沿用同 id 旧值；非空覆盖', () => {
    const previous = normalizeStorages([
      valid({
        password: 'old-secret',
        accessKeyId: 'AK',
        secretAccessKey: 'SK',
        sessionToken: 'TOK',
      }),
    ])
    const kept = normalizeStorages(
      [{ id: 'abc123', kind: 'webdav', endpoint: valid().endpoint, username: 'alice', password: '', accessKeyId: undefined, secretAccessKey: '', sessionToken: undefined }],
      previous,
    )
    expect(kept[0]).toMatchObject({
      password: 'old-secret',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      sessionToken: 'TOK',
      username: 'alice',
    })
    const changed = normalizeStorages(
      [{ ...valid({ password: 'new-secret', accessKeyId: 'AK2', secretAccessKey: 'SK2', sessionToken: 'TOK2' }) }],
      previous,
    )
    expect(changed[0]).toMatchObject({ password: 'new-secret', accessKeyId: 'AK2', secretAccessKey: 'SK2', sessionToken: 'TOK2' })
  })

  it('不同 id 不继承；新条目的空密码保持缺省；凭据超长丢弃条目', () => {
    const previous = normalizeStorages([valid({ password: 'old-secret' })])
    const other = normalizeStorages([{ ...valid({ id: 'other' }), password: '' }], previous)
    expect(other[0]?.password).toBeUndefined()
    expect(normalizeStorages([valid({ password: 'x'.repeat(1025) })])).toEqual([])
    expect(normalizeStorages([valid({ password: 42 as unknown as string })])).toEqual([])
  })

  it('id：缺失/非法/重复 → 重新生成唯一 16 hex；name 缺省用 host；autoSync 默认 true', () => {
    const out = normalizeStorages([
      { ...valid(), id: undefined as unknown as string },
      { ...valid(), id: 'bad id!' },
      { ...valid(), id: 'dup' },
      { ...valid(), id: 'dup', name: undefined as unknown as string },
    ])
    expect(out).toHaveLength(4)
    const ids = out.map((item) => item.id)
    expect(new Set(ids).size).toBe(4)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{16}$|^dup$/)
    expect(out[0]?.name).toBe('我的 Nextcloud')
    expect(out[3]?.name).toBe('cloud.example.com')
    expect(out[3]?.autoSync).toBe(true)
    expect(normalizeStorages([valid({ autoSync: false })])[0]?.autoSync).toBe(false)
    expect(normalizeStorages([valid({ name: 'x'.repeat(129) })])).toEqual([])
  })
})

describe('normalizeStorages：spaceCode / 时间 / 错误码', () => {
  it('合法 spaceCode 保留（trim）；非法空间码清空但保留条目；过长清空', () => {
    const space = createSpace()
    expect(normalizeStorages([valid({ spaceCode: ` ${space.spaceCode} ` })])[0]?.spaceCode).toBe(space.spaceCode)
    const bad = normalizeStorages([valid({ spaceCode: 'BZS1.bad' })])
    expect(bad).toHaveLength(1)
    expect(bad[0]?.spaceCode).toBeUndefined()
    const tooLong = normalizeStorages([valid({ spaceCode: `BZS1.${'A'.repeat(300)}` })])
    expect(tooLong).toHaveLength(1)
    expect(tooLong[0]?.spaceCode).toBeUndefined()
    expect(normalizeStorages([valid({ spaceCode: 42 as unknown as string })])[0]?.spaceCode).toBeUndefined()
  })

  it('lastSyncAt 非负有限数保留；lastError 只保留小写短码；含空格/大写/超长 → 丢弃', () => {
    const out = normalizeStorages([
      valid({ lastSyncAt: 1700000000000, lastError: 'unauthorized' }),
      valid({ id: 'b', lastSyncAt: -1, lastError: 'http-503' }),
      valid({ id: 'c', lastSyncAt: Number.NaN, lastError: 'secret token in message' }),
      valid({ id: 'd', lastSyncAt: 'x' as unknown as number, lastError: 'UPPER' }),
      valid({ id: 'e', lastError: 'a'.repeat(65) }),
    ])
    expect(out[0]).toMatchObject({ lastSyncAt: 1700000000000, lastError: 'unauthorized' })
    expect(out[1]?.lastSyncAt).toBeUndefined()
    expect(out[1]?.lastError).toBe('http-503')
    expect(out[2]?.lastSyncAt).toBeUndefined()
    expect(out[2]?.lastError).toBeUndefined()
    expect(out[3]?.lastSyncAt).toBeUndefined()
    expect(out[3]?.lastError).toBeUndefined()
    expect(out[4]?.lastError).toBeUndefined()
  })

  it('s3 类型条目可归一（T3 预留字段），但不影响 webdav', () => {
    const out = normalizeStorages([
      valid({
        id: 's3one',
        kind: 's3',
        endpoint: 'https://account.r2.cloudflarestorage.com',
        bucket: 'vault-bucket',
        region: 'auto',
        urlStyle: 'path',
        accessKeyId: 'AK',
        secretAccessKey: 'SK',
        username: undefined,
        password: undefined,
      }),
    ])
    expect(out[0]).toMatchObject({ kind: 's3', bucket: 'vault-bucket', region: 'auto', urlStyle: 'path', accessKeyId: 'AK', secretAccessKey: 'SK' })
    expect(normalizeStorages([valid({ id: 's3two', kind: 's3', urlStyle: 'bogus' as unknown as 'path' })])[0]?.urlStyle).toBe('path')
  })
})

describe('normalizeStorages：S3 字段规则', () => {
  const s3 = (over: Partial<StorageConfig> = {}): StorageConfig =>
    valid({
      id: 's3one',
      kind: 's3',
      endpoint: 'https://account.r2.cloudflarestorage.com',
      bucket: 'vault-bucket',
      region: 'auto',
      urlStyle: 'path',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      username: undefined,
      password: undefined,
      ...over,
    })

  it('bucket 规则：合法保留；非法/缺省省略字段（引擎会报 s3-bucket-missing）；region 非法/缺省 → us-east-1；urlStyle 缺省 path、virtual 保留', () => {
    for (const bad of ['ab', 'UPPER', 'bad_bucket', '-dash', 'dot.', 'a'.repeat(64), 'has space']) {
      const out = normalizeStorages([s3({ bucket: bad })])
      expect(out, bad).toHaveLength(1)
      expect(out[0]?.bucket, bad).toBeUndefined()
    }
    expect(normalizeStorages([s3({ bucket: undefined })])[0]?.bucket).toBeUndefined()
    expect(normalizeStorages([s3()])[0]).toMatchObject({ bucket: 'vault-bucket', region: 'auto', urlStyle: 'path' })
    expect(normalizeStorages([s3({ bucket: 'my.dotted-bucket' })])[0]?.bucket).toBe('my.dotted-bucket')
    for (const badRegion of ['BAD REGION', 'us_east', '-x', 'a'.repeat(40), '']) {
      const out = normalizeStorages([s3({ region: badRegion })])[0]!
      expect(out.region, badRegion).toBe('us-east-1')
    }
    expect(normalizeStorages([s3({ region: undefined })])[0]?.region).toBe('us-east-1')
    expect(normalizeStorages([s3({ urlStyle: 'virtual' })])[0]?.urlStyle).toBe('virtual')
    expect(normalizeStorages([s3({ urlStyle: undefined })])[0]?.urlStyle).toBe('path')
    // WebDAV 条目的 region/urlStyle 不受 S3 规则影响
    expect(normalizeStorages([valid()])[0]?.region).toBeUndefined()
    expect(normalizeStorages([valid()])[0]?.urlStyle).toBeUndefined()
  })

  it('S3 凭据：编辑时 secretAccessKey/sessionToken/accessKeyId 留空或缺失沿用同 id 旧值；非空覆盖；不同 id 不继承', () => {
    const previous = normalizeStorages([s3({ sessionToken: 'TOK', accessKeyId: 'AK-old', secretAccessKey: 'SK-old' })])
    const kept = normalizeStorages(
      [s3({ secretAccessKey: '', sessionToken: '', accessKeyId: '' })],
      previous,
    )
    expect(kept[0]).toMatchObject({ accessKeyId: 'AK-old', secretAccessKey: 'SK-old', sessionToken: 'TOK', bucket: 'vault-bucket', region: 'auto' })
    const changed = normalizeStorages([s3({ accessKeyId: 'AK-new', secretAccessKey: 'SK-new', sessionToken: 'TOK-new' })], previous)
    expect(changed[0]).toMatchObject({ accessKeyId: 'AK-new', secretAccessKey: 'SK-new', sessionToken: 'TOK-new' })
    const other = normalizeStorages([s3({ id: 'other', secretAccessKey: '', sessionToken: '' })], previous)
    expect(other[0]?.secretAccessKey).toBeUndefined()
    expect(other[0]?.sessionToken).toBeUndefined()
    // 缺省凭据仍保留条目（引擎/UI 会报 s3-credentials-missing）
    const missing = normalizeStorages([s3({ accessKeyId: undefined, secretAccessKey: undefined })])
    expect(missing).toHaveLength(1)
    expect(missing[0]?.accessKeyId).toBeUndefined()
    expect(missing[0]?.secretAccessKey).toBeUndefined()
  })
})

describe('normalizeStorages：保留键 id（原型安全）', () => {
  it('__proto__/constructor/prototype/toString/… 不被接受：重新生成 16 hex；不污染原型；再次归一保持新 id', () => {
    const reserved = ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', '__defineGetter__']
    for (const id of reserved) {
      const out = normalizeStorages([{ ...valid(), id }])
      expect(out, id).toHaveLength(1)
      expect(out[0]!.id, id).toMatch(/^[0-9a-f]{16}$/)
      expect(out[0]!.id, id).not.toBe(id)
      // 再次归一（例如重载）保持新生成的 id，不换身份
      expect(normalizeStorages(out)[0]!.id).toBe(out[0]!.id)
    }
    // 原型未被污染
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
    expect(({} as Record<string, unknown>)['deviceId']).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty('endpoint')
    // 用 JSON.parse 构造的带 "__proto__" 自有键的原始输入也不影响结果（id 字段是值，不是键）
    const raw = JSON.parse('{"id":"__proto__","name":"x","kind":"webdav","endpoint":"https://dav.example.com/dav","autoSync":true}') as unknown
    const out = normalizeStorages([raw])
    expect(out).toHaveLength(1)
    expect(out[0]!.id).toMatch(/^[0-9a-f]{16}$/)
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
  })
})
