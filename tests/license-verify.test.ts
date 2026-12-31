/** 验签核心路径：临时密钥对注入，真实 ECDSA 验签；仓库里不留真实私钥 / 激活码。 */
import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'

import {
  maskLicenseCode,
  parseLicense,
  resetVerifyPublicKeysForTest,
  setVerifyPublicKeysForTest,
  verifyLicense,
} from '../src/license/verify'

const b64url = (buf: Buffer): string =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function issue(payload: object, key: KeyObject, prefix = 'BZS2'): string {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
  const signer = createSign('sha256')
  signer.update(bytes)
  const sig = signer.sign({ key, dsaEncoding: 'ieee-p1363' })
  return `${prefix}.${b64url(bytes)}.${b64url(sig)}`
}

const local = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const reader = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const other = generateKeyPairSync('ec', { namedCurve: 'P-256' })

const localPub = local.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const readerPub = reader.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')

afterEach(() => resetVerifyPublicKeysForTest())

describe('激活码解析与验签', () => {
  it('空码 / 纯空白返回 empty', async () => {
    setVerifyPublicKeysForTest(localPub, readerPub)
    expect((await verifyLicense('')).reason).toBe('empty')
    expect((await verifyLicense('   ')).reason).toBe('empty')
  })

  it('段数不对 / 前缀不认返回 format', async () => {
    setVerifyPublicKeysForTest(localPub, readerPub)
    expect((await verifyLicense('abc')).reason).toBe('format')
    expect((await verifyLicense('BZS2.abc')).reason).toBe('format')
    expect((await verifyLicense('BZX2.xxx.yyy')).reason).toBe('format')
  })

  it('payload 不是合法 JSON / 版本号不对返回 format', async () => {
    setVerifyPublicKeysForTest(localPub, readerPub)
    const bad = `BZS2.${b64url(Buffer.from('{not json'))}.${b64url(Buffer.from('sig'))}`
    expect((await verifyLicense(bad)).reason).toBe('format')
  })

  it('有效 BZS2 码验签通过并带出 payload', async () => {
    setVerifyPublicKeysForTest(localPub, readerPub)
    const code = issue({ v: 2, id: 'BZS-1', plan: 'lifetime', exp: 0, name: '测试' }, local.privateKey, 'BZS2')
    const res = await verifyLicense(code, 1_000_000_000_000)
    expect(res.ok).toBe(true)
    expect(res.payload?.id).toBe('BZS-1')
    expect(res.payload?.plan).toBe('lifetime')
  })

  it('payload 被篡改 → invalid', async () => {
    setVerifyPublicKeysForTest(localPub, readerPub)
    const good = issue({ v: 2, id: 'A', exp: 0 }, local.privateKey, 'BZS2')
    const tampered = good.replace(/^BZS2\.[^.]+/, `BZS2.${b64url(Buffer.from(JSON.stringify({ v: 2, id: 'B', exp: 0 })))}`)
    expect((await verifyLicense(tampered)).reason).toBe('invalid')
  })

  it('用另一把私钥签名 → invalid', async () => {
    setVerifyPublicKeysForTest(localPub, readerPub)
    const code = issue({ v: 2, id: 'A', exp: 0 }, other.privateKey, 'BZS2')
    expect((await verifyLicense(code)).reason).toBe('invalid')
  })

  it('过期码返回 expired', async () => {
    setVerifyPublicKeysForTest(localPub, readerPub)
    const code = issue({ v: 2, id: 'A', exp: 1_000 }, local.privateKey, 'BZS2')
    const res = await verifyLicense(code, 2_000_000)
    expect(res.reason).toBe('expired')
  })

  it('BZR 赞助人码带 reader 公钥验过；非赞助人 BZR 码拒绝 scope', async () => {
    setVerifyPublicKeysForTest(localPub, readerPub)
    const patron = issue({ v: 2, id: 'R-1', patron: true, exp: 0 }, reader.privateKey, 'BZR2')
    expect((await verifyLicense(patron)).ok).toBe(true)

    const plain = issue({ v: 2, id: 'R-2', exp: 0 }, reader.privateKey, 'BZR2')
    expect((await verifyLicense(plain)).reason).toBe('scope')
  })

  it('BZR 前缀用本地公钥验不过（公钥跟着前缀走）', async () => {
    setVerifyPublicKeysForTest(localPub, readerPub)
    const code = issue({ v: 2, id: 'R-3', patron: true, exp: 0 }, local.privateKey, 'BZR2')
    expect((await verifyLicense(code)).reason).toBe('invalid')
  })

  it('parseLicense 不认段数 / 前缀不对的形状', () => {
    const code = issue({ v: 2, id: 'P-1', exp: 0 }, local.privateKey)
    expect(parseLicense(code)).not.toBeNull()
    expect(parseLicense('BZS1.a')).toBeNull()
    expect(parseLicense('BZX2.a.b')).toBeNull()
  })
})

describe('激活码脱敏', () => {
  it('只留前 4 后 4，中间省略', () => {
    expect(maskLicenseCode('BZS2.abcdefghij.klmnop')).toBe('BZS2…mnop')
  })

  it('过短的码返回占位符，不暴露原文', () => {
    expect(maskLicenseCode('abc')).toBe('••••')
    expect(maskLicenseCode('')).toBe('')
  })
})
