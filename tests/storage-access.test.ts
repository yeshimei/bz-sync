import { describe, expect, it } from 'vitest'

import { sixDigitCode } from '../src/core/crypto'
import { normalizeStorages } from '../src/core/settings'
import type { StorageConfig } from '../src/core/types'
import { createSpace } from '../src/platform/storage-crypto'
import {
  ACCESS_PIN_LENGTH,
  ACCESS_QR_MAX_CHARS,
  ACCESS_TOKEN_PREFIX,
  StorageAccessError,
  accessConfigDraft,
  accessLinkForConfig,
  buildAccessLink,
  fitsAccessQr,
  isValidAccessPin,
  isValidAccessToken,
  mergeAccessIntoStorage,
  openAccessToken,
  parseStorageInput,
  profileFromStorageConfig,
  sanitizeAccessPin,
  sealAccessToken,
  type StorageAccessPayload,
} from '../src/platform/storage-access'

function sampleConfig(spaceCode = createSpace().spaceCode): StorageConfig {
  const raw = {
    id: 'st1',
    kind: 'webdav',
    name: '坚果云',
    endpoint: 'https://dav.jianguoyun.com/dav/',
    prefix: 'bz-notes',
    username: 'me@example.com',
    password: 'app-password-secret',
    autoSync: true,
    spaceCode,
  }
  const cfg = normalizeStorages([raw], [])[0]
  if (!cfg) throw new Error('sample config invalid')
  return cfg
}

function sampleS3(spaceCode = createSpace().spaceCode): StorageConfig {
  const raw = {
    id: 'st2',
    kind: 's3',
    endpoint: 'https://s3.example.com',
    bucket: 'my-bucket',
    region: 'us-east-1',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 's3-secret-key',
    autoSync: true,
    spaceCode,
  }
  const cfg = normalizeStorages([raw], [])[0]
  if (!cfg) throw new Error('sample s3 config invalid')
  return cfg
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(StorageAccessError)
    expect((error as StorageAccessError).code).toBe(code)
    return
  }
  throw new Error(`expected StorageAccessError ${code}`)
}

describe('存储接入码：口令与令牌格式', () => {
  it('生成 6 位数字口令并校验格式', () => {
    const pin = sixDigitCode()
    expect(pin).toMatch(new RegExp(`^\\d{${ACCESS_PIN_LENGTH}}$`))
    expect(isValidAccessPin(pin)).toBe(true)
    expect(isValidAccessPin('12345')).toBe(false)
    expect(isValidAccessPin('1234567')).toBe(false)
    expect(isValidAccessPin('12a456')).toBe(false)
    expect(sanitizeAccessPin(' 48-29 10abc7 ')).toBe('482910')
    expect(sanitizeAccessPin(undefined)).toBe('')
  })

  it('seal/open 往返：拿回同一份网盘配置与空间码；口令错 / 篡改 / 形状坏分别报码', async () => {
    const cfg = sampleConfig()
    const payload: StorageAccessPayload = {
      v: 2,
      profile: profileFromStorageConfig(cfg),
      spaceCode: cfg.spaceCode!,
      issuedAt: 1700000000000,
    }
    const pin = '482913'
    const token = await sealAccessToken(payload, pin)
    expect(token.startsWith(`${ACCESS_TOKEN_PREFIX}.`)).toBe(true)
    expect(isValidAccessToken(token)).toBe(true)
    // 明文不落在令牌里（base64/URL 编码也不应直接可读）
    expect(token).not.toContain('dav.jianguoyun.com')
    expect(token).not.toContain('app-password-secret')
    expect(token).not.toContain('bz-notes')

    const opened = await openAccessToken(token, pin)
    expect(opened).toEqual(payload)

    await expectCode(openAccessToken(token, '000000'), 'access-pin')
    // 篡改密文末位：认证失败，不返回半截数据
    const tampered = token.slice(0, -2) + (token.endsWith('AA') ? 'AQ' : 'AA')
    await expectCode(openAccessToken(tampered, pin), 'access-pin')
    await expectCode(openAccessToken('not-a-token', pin), 'access-invalid')
    await expectCode(openAccessToken(token, '12'), 'access-pin')
    await expectCode(sealAccessToken({ ...payload, v: 3 as unknown as 2 }, pin), 'access-version')
    await expectCode(sealAccessToken(payload, '123'), 'access-invalid')
  })

  it('接入链接（v2 深链）可往返解析，旧空间码/旧链接仍可识别', async () => {
    const cfg = sampleS3()
    const pin = '135790'
    const link = await accessLinkForConfig(cfg, pin)
    expect(link.startsWith('obsidian://bz-sync-space?v=2&a=')).toBe(true)
    const parsed = parseStorageInput(link)
    expect(parsed?.kind).toBe('access')
    if (parsed?.kind !== 'access') return
    const opened = await openAccessToken(parsed.token, pin)
    expect(opened.profile.kind).toBe('s3')
    expect(opened.profile.endpoint).toBe('https://s3.example.com')
    expect(opened.profile.bucket).toBe('my-bucket')
    expect(opened.profile.accessKeyId).toBe('AKIAEXAMPLE')
    expect(opened.profile.secretAccessKey).toBe('s3-secret-key')
    expect(opened.spaceCode).toBe(cfg.spaceCode)

    // 纯令牌 / a= 参数串
    expect(parseStorageInput(parsed.token)).toEqual({ kind: 'access', token: parsed.token })
    expect(parseStorageInput(`a=${encodeURIComponent(parsed.token)}`)).toEqual({ kind: 'access', token: parsed.token })

    // 旧空间码与旧深链
    expect(parseStorageInput(cfg.spaceCode!)).toEqual({ kind: 'space', spaceCode: cfg.spaceCode })
    expect(parseStorageInput(`obsidian://bz-sync-space?c=${cfg.spaceCode}`)).toEqual({
      kind: 'space',
      spaceCode: cfg.spaceCode,
    })
    expect(parseStorageInput(`c=${cfg.spaceCode}`)).toEqual({ kind: 'space', spaceCode: cfg.spaceCode })

    // 非法输入
    expect(parseStorageInput('')).toBeNull()
    expect(parseStorageInput('BZS1.bad')).toBeNull()
    expect(parseStorageInput('obsidian://other-action?v=2&a=abc')).toBeNull()
    expect(parseStorageInput('obsidian://bz-sync-space?v=2&a=BZA1.bad')).toBeNull()
    expect(parseStorageInput('https://example.com')).toBeNull()
  })

  it('配置草稿能归一成可用存储配置；没有空间码时拒绝生成接入链接', async () => {
    const cfg = sampleConfig()
    const draft = accessConfigDraft({ v: 2, profile: profileFromStorageConfig(cfg), spaceCode: cfg.spaceCode!, issuedAt: 1 })
    const normalized = normalizeStorages([{ ...draft, id: 'access' }], [])[0]
    expect(normalized?.kind).toBe('webdav')
    expect(normalized?.endpoint).toBe('https://dav.jianguoyun.com/dav/')
    expect(normalized?.username).toBe('me@example.com')
    expect(normalized?.password).toBe('app-password-secret')
    expect(normalized?.spaceCode).toBe(cfg.spaceCode)
    expect(normalized?.name).toBe('坚果云')

    const noSpace = { ...cfg, spaceCode: undefined } as StorageConfig
    await expectCode(accessLinkForConfig(noSpace, '123456'), 'access-invalid')

    // buildAccessLink 与解析互逆
    const token = await sealAccessToken({ v: 2, profile: profileFromStorageConfig(cfg), spaceCode: cfg.spaceCode!, issuedAt: 1 }, '123456')
    expect(parseStorageInput(buildAccessLink(token))).toEqual({ kind: 'access', token })

    // 二维码容量：常规配置可放进二维码；明显超过上限的链接改走复制链接，不抛错
    expect(fitsAccessQr(buildAccessLink(token))).toBe(true)
    expect(fitsAccessQr('obsidian://bz-sync-space?v=2&a=' + 'A'.repeat(ACCESS_QR_MAX_CHARS))).toBe(false)
    expect(fitsAccessQr('')).toBe(false)
    const longLink = buildAccessLink(`${ACCESS_TOKEN_PREFIX}.${'A'.repeat(22)}.${'B'.repeat(1300)}`)
    expect(longLink.length).toBeGreaterThan(ACCESS_QR_MAX_CHARS)
    expect(fitsAccessQr(longLink)).toBe(false)
  })

  it('同落点同空间复用已有存储时并入新凭据，保留原 id 与本机进度', () => {
    const spaceCode = createSpace().spaceCode
    const existing = normalizeStorages([{ ...sampleConfig(spaceCode), id: 'local-1', password: 'old-pass' }], [])[0]!
    const draft = normalizeStorages(
      [
        {
          kind: 'webdav',
          name: '新名字',
          endpoint: existing.endpoint,
          prefix: existing.prefix,
          username: 'me@example.com',
          password: 'new-pass',
          autoSync: true,
          spaceCode,
          maxFileMB: 50,
        },
      ],
      [],
    )[0]!
    const merged = mergeAccessIntoStorage(existing, draft)
    expect(merged.id).toBe('local-1')
    expect(merged.password).toBe('new-pass')
    expect(merged.name).toBe('新名字')
    expect(merged.maxFileMB).toBe(50)
    // 不修改原对象
    expect(existing.password).toBe('old-pass')
  })
})
