import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'

import {
  _resetEntitlementForTests,
  activateLicense,
  applyOnlineResult,
  computeTier,
  deactivate,
  failText,
  getLicenseState,
  isPaid,
  licenseRecord,
  mapServerError,
  setEntitlementBackend,
  setEntitlementPolicy,
  type EntitlementBackend,
} from '../src/license/entitlement'
import { setVerifyPublicKeysForTest, resetVerifyPublicKeysForTest } from '../src/license/verify'
import { _resetRevokedForTests } from '../src/license/revoked'

const b64url = (buf: Buffer): string =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function issue(payload: object, key: KeyObject = pair.privateKey, prefix = 'BZS2'): string {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
  const signer = createSign('sha256')
  signer.update(bytes)
  const sig = signer.sign({ key, dsaEncoding: 'ieee-p1363' })
  return `${prefix}.${b64url(bytes)}.${b64url(sig)}`
}

const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const pub = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')

class MemoryBackend implements EntitlementBackend {
  data: Record<string, unknown> = {}
  read(): unknown {
    return this.data
  }
  write(patch: Record<string, unknown>): void {
    Object.assign(this.data, patch)
  }
}

const NOW = 1_700_000_000_000

afterEach(() => {
  _resetEntitlementForTests()
  _resetRevokedForTests()
  resetVerifyPublicKeysForTest()
})

describe('状态机 computeTier（纯函数）', () => {
  const base = {
    now: NOW,
    checkedAt: NOW,
    offlineSince: 0,
    graceDays: 14,
    checkIntervalMs: 24 * 3600 * 1000,
  }

  it('没码 → free', () => {
    expect(computeTier({ ...base, hasCode: false, verifyOk: true, revoked: false, exp: 0, patron: false }).tier).toBe('free')
  })

  it('验签不过 → invalid', () => {
    expect(computeTier({ ...base, hasCode: true, verifyOk: false, revoked: false, exp: 0, patron: false }).tier).toBe('invalid')
  })

  it('停用 → revoked；过期 → expired', () => {
    expect(computeTier({ ...base, hasCode: true, verifyOk: true, revoked: true, exp: 0, patron: false }).tier).toBe('revoked')
    expect(computeTier({ ...base, hasCode: true, verifyOk: true, revoked: false, exp: NOW - 1, patron: false }).tier).toBe('expired')
  })

  it('赞助人 → patron；其余有效 → pro', () => {
    expect(computeTier({ ...base, hasCode: true, verifyOk: true, revoked: false, exp: 0, patron: true }).tier).toBe('patron')
    expect(computeTier({ ...base, hasCode: true, verifyOk: true, revoked: false, exp: 0, patron: false }).tier).toBe('pro')
  })

  it('超核对间隔但在宽限内 → grace；超过宽限 → free 且 offlineBlocked', () => {
    const stale = NOW - 25 * 3600 * 1000
    const grace = computeTier({ ...base, hasCode: true, verifyOk: true, revoked: false, exp: 0, patron: false, checkedAt: stale, offlineSince: stale })
    expect(grace.tier).toBe('grace')
    expect(grace.offlineBlocked).toBe(false)

    const old = NOW - 20 * 24 * 3600 * 1000
    const blocked = computeTier({ ...base, hasCode: true, verifyOk: true, revoked: false, exp: 0, patron: false, checkedAt: old, offlineSince: old })
    expect(blocked.tier).toBe('free')
    expect(blocked.offlineBlocked).toBe(true)
  })
})

describe('本地激活与落盘', () => {
  it('有效码激活落盘为 pro，付费态成立', async () => {
    const backend = new MemoryBackend()
    setEntitlementBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    const code = issue({ v: 2, id: 'S-1', plan: 'lifetime', exp: 0 })
    const res = await activateLicense(code, NOW)
    expect(res.ok).toBe(true)
    expect(res.snapshot.tier).toBe('pro')
    expect(isPaid(NOW)).toBe(true)
    expect(backend.data.licenseKey).toBe(code)
    expect(backend.data.licenseCheckedAt).toBe(NOW)
  })

  it('赞助人码落盘为 patron', async () => {
    const backend = new MemoryBackend()
    setEntitlementBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    const code = issue({ v: 2, id: 'S-2', patron: true, exp: 0 })
    const res = await activateLicense(code, NOW)
    expect(res.snapshot.tier).toBe('patron')
  })

  it('验签不过 → fail invalid；过期码 → expired', async () => {
    const backend = new MemoryBackend()
    setEntitlementBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    expect((await activateLicense('BZS2.xxx.yyy', NOW)).fail).toBe('format')
    const old = issue({ v: 2, id: 'S-3', exp: 1 })
    expect((await activateLicense(old, NOW)).fail).toBe('expired')
  })

  it('名单缓存命中 → revoked', async () => {
    const backend = new MemoryBackend()
    backend.data.revokedCache = { fetchedAt: NOW, ids: ['S-9'], hashes: [], sig: '' }
    setEntitlementBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    const code = issue({ v: 2, id: 'S-9', exp: 0 })
    const res = await activateLicense(code, NOW)
    expect(res.fail).toBe('revoked')
    expect(getLicenseState(NOW).tier).toBe('revoked')
  })

  it('并发重复提交第二次返回 busy', async () => {
    const backend = new MemoryBackend()
    setEntitlementBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    const code = issue({ v: 2, id: 'S-10', exp: 0 })
    const first = activateLicense(code, NOW)
    const second = await activateLicense(code, NOW)
    expect(second.fail).toBe('busy')
    await first
  })

  it('旧字段 licenseCode 回填到 licenseKey', async () => {
    const backend = new MemoryBackend()
    backend.data.licenseCode = 'BZS2.legacy.code'
    setEntitlementBackend(backend)
    expect(licenseRecord().licenseKey).toBe('BZS2.legacy.code')
    expect(backend.data.licenseKey).toBe('BZS2.legacy.code')
  })
})

describe('在线核对结果回写', () => {
  it('服务端 revoked → 档位 revoked；offline → 记离线起点', async () => {
    const backend = new MemoryBackend()
    setEntitlementBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    const code = issue({ v: 2, id: 'S-20', exp: 0 })
    await activateLicense(code, NOW)

    const revoked = applyOnlineResult({ ok: false, status: 'revoked', revoked: true }, NOW)
    expect(revoked.tier).toBe('revoked')

    const offline = applyOnlineResult({ ok: false, error: 'offline' }, NOW + 1000)
    expect(offline.offlineSince).toBeGreaterThan(0)
  })

  it('核对成功清掉离线起点', async () => {
    const backend = new MemoryBackend()
    setEntitlementBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    const code = issue({ v: 2, id: 'S-21', exp: 0 })
    await activateLicense(code, NOW)
    applyOnlineResult({ ok: false, error: 'offline' }, NOW + 1000)
    const ok = applyOnlineResult({ ok: true, status: 'active' }, NOW + 2000)
    expect(ok.offlineSince).toBe(0)
  })

  it('deactivate 清掉落盘记录', async () => {
    const backend = new MemoryBackend()
    setEntitlementBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    await activateLicense(issue({ v: 2, id: 'S-22', exp: 0 }), NOW)
    deactivate()
    expect(isPaid(NOW)).toBe(false)
    expect(licenseRecord().licenseKey).toBe('')
  })
})

describe('错误文案与错误码映射', () => {
  it('每条原因都有中英短句，占位符可替换', () => {
    for (const reason of ['empty', 'format', 'invalid', 'offline', 'revoked', 'expired', 'limit', 'env', 'busy'] as const) {
      expect(failText(reason, 'zh')).toBeTruthy()
      expect(failText(reason, 'en')).toBeTruthy()
    }
    expect(failText('expired', 'zh', { date: '2026-01-01' })).toBeTruthy()
  })

  it('服务端错误码分类', () => {
    expect(mapServerError('revoked')).toBe('revoked')
    expect(mapServerError('expired')).toBe('expired')
    expect(mapServerError('max_activations')).toBe('limit')
    expect(mapServerError('offline')).toBe('offline')
    expect(mapServerError('weird')).toBe('env')
  })
})
