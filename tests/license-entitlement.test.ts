import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'

import {
  _resetEntitlementForTests,
  FAIL_REASONS,
  activateLicenseLegacy,
  applyMinVersionPolicy,
  applyOfflinePolicy,
  applyOnlineActivation,
  applyRevokedListHit,
  clearLicense,
  confirmLicenseActiveByServer,
  currentLicensePolicy,
  failText,
  getLicenseState,
  isPaid,
  licenseRecord,
  markServerRevoked,
  revalidateLicense,
  rememberLicensePolicy,
  setEntitlementBackend,
  setOfflinePolicyBlock,
  setPluginVersion,
  type EntitlementBackend,
} from '../src/license/entitlement'
import { normalizePolicy, type LicensePolicy } from '../src/license/license-api'
import { setVerifyPublicKeysForTest, resetVerifyPublicKeysForTest } from '../src/license/verify'
import { _resetRevokedForTests } from '../src/license/revoked'
import { _resetUpdateForTests, setUpdateBackend } from '../src/license/plugin-update'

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
const DAY = 24 * 60 * 60 * 1000

function policy(over: Partial<LicensePolicy> = {}): LicensePolicy {
  return normalizePolicy({ ...over }) as LicensePolicy
}

function setup(data: Record<string, unknown> = {}): MemoryBackend {
  const backend = new MemoryBackend()
  Object.assign(backend.data, data)
  setEntitlementBackend(backend)
  setUpdateBackend(backend)
  setVerifyPublicKeysForTest(pub, null)
  return backend
}

afterEach(() => {
  _resetEntitlementForTests()
  _resetRevokedForTests()
  _resetUpdateForTests()
  resetVerifyPublicKeysForTest()
})

describe('在线激活落盘（applyOnlineActivation）', () => {
  it('有效码落盘为 pro：写码、记核对时刻、付费态成立', async () => {
    const backend = setup()
    const code = issue({ v: 2, id: 'S-1', plan: 'lifetime', exp: 0 })
    const res = await applyOnlineActivation(code, NOW)
    expect(res.ok).toBe(true)
    expect(res.snapshot.tier).toBe('pro')
    expect(isPaid(NOW)).toBe(true)
    expect(backend.data.licenseKey).toBe(code)
    expect(backend.data.licenseCheckedAt).toBe(NOW)
  })

  it('赞助人码落盘为 patron', async () => {
    setup()
    const code = issue({ v: 2, id: 'S-2', patron: true, exp: 0 })
    const res = await applyOnlineActivation(code, NOW)
    expect(res.snapshot.tier).toBe('patron')
  })

  it('格式不对 → format；过期码 → expired 且不落盘', async () => {
    const backend = setup()
    expect((await applyOnlineActivation('BZS2.xxx.yyy', NOW)).fail).toBe('format')
    const old = issue({ v: 2, id: 'S-3', exp: 1 })
    const res = await applyOnlineActivation(old, NOW)
    expect(res.fail).toBe('expired')
    expect(res.vars?.date).toBeTruthy()
    expect(backend.data.licenseKey).toBeUndefined()
  })

  it('签名被改 → invalid', async () => {
    setup()
    const code = issue({ v: 2, id: 'S-4', exp: 0 })
    const bad = `${code.slice(0, -2)}xx`
    expect((await applyOnlineActivation(bad, NOW)).fail).toBe('invalid')
  })

  it('过期码落盘（服务端判过期时仍保存）→ 档位 expired，保留码', async () => {
    const backend = setup()
    const code = issue({ v: 2, id: 'S-5', exp: NOW + 1000 })
    await applyOnlineActivation(code, NOW)
    expect(backend.data.licenseKey).toBe(code)
    expect(getLicenseState(NOW + 2000).tier).toBe('expired')
  })
})

describe('备用本地激活（activateLicenseLegacy，requireOnlineActivation=false 才走）', () => {
  it('有效码激活落盘为 pro', async () => {
    const backend = setup({ revokedCache: { fetchedAt: NOW, ids: ['S-OTHER'], hashes: [], sig: '' } })
    const code = issue({ v: 2, id: 'S-10', exp: 0 })
    const res = await activateLicenseLegacy(code, NOW)
    expect(res.ok).toBe(true)
    expect(res.snapshot.tier).toBe('pro')
    expect(backend.data.licenseKey).toBe(code)
  })

  it('停用名单缓存命中 → revoked 且不落盘（码不进本地记录）', async () => {
    const backend = setup({ revokedCache: { fetchedAt: NOW, ids: ['S-9'], hashes: [], sig: '' } })
    const code = issue({ v: 2, id: 'S-9', exp: 0 })
    const res = await activateLicenseLegacy(code, NOW)
    expect(res.fail).toBe('revoked')
    expect(backend.data.licenseKey).toBeUndefined()
    expect(getLicenseState(NOW).tier).toBe('free')
  })

  it('名单拉不到也没有本地依据 → source（不把 unknown 当放行）', async () => {
    setup()
    const code = issue({ v: 2, id: 'S-11', exp: 0 })
    expect((await activateLicenseLegacy(code, NOW)).fail).toBe('source')
  })

  it('同一枚码连续提交第二次 → busy', async () => {
    setup()
    const code = issue({ v: 2, id: 'S-12', exp: 0 })
    const first = activateLicenseLegacy(code, NOW)
    const second = await activateLicenseLegacy(code, NOW)
    expect(second.fail).toBe('busy')
    await first
  })

  it('旧字段 licenseCode 回填到 licenseKey', () => {
    const backend = setup({ licenseCode: 'BZS2.legacy.code' })
    expect(licenseRecord().licenseKey).toBe('BZS2.legacy.code')
    expect(backend.data.licenseKey).toBe('BZS2.legacy.code')
  })
})

describe('服务端结论落盘：停用 / 恢复 / 注销', () => {
  it('markServerRevoked → 档位 revoked；confirmLicenseActiveByServer → 恢复 pro', async () => {
    const backend = setup()
    const code = issue({ v: 2, id: 'S-20', exp: 0 })
    await applyOnlineActivation(code, NOW)
    markServerRevoked(code, NOW + 1000)
    expect(getLicenseState(NOW + 1000).tier).toBe('revoked')
    expect(backend.data.licenseRevoked).toBe(true)
    expect(licenseRecord().licenseKey).toBe(code)

    confirmLicenseActiveByServer(NOW + 2000)
    expect(getLicenseState(NOW + 2000).tier).toBe('pro')
    expect(backend.data.licenseRevoked).toBe(false)
    expect(backend.data.licenseCheckedAt).toBe(NOW + 2000)
  })

  it('旧名单命中（applyRevokedListHit）只降当前码；clearLicense 后清记录', async () => {
    const backend = setup()
    const code = issue({ v: 2, id: 'S-21', exp: 0 })
    await applyOnlineActivation(code, NOW)
    markServerRevoked(code, NOW)
    applyRevokedListHit(NOW + 5)
    expect(backend.data.licenseRevoked).toBe(true)

    const had = clearLicense()
    expect(had).toBe(true)
    expect(isPaid(NOW)).toBe(false)
    expect(licenseRecord().licenseKey).toBe('')
    expect(clearLicense()).toBe(false)
  })

  it('服务端解封后旧名单的 clear 不再拦（停用标记不写进名单缓存）', async () => {
    setup()
    const code = issue({ v: 2, id: 'S-22', exp: 0 })
    await applyOnlineActivation(code, NOW)
    markServerRevoked(code, NOW)
    confirmLicenseActiveByServer(NOW + 1)
    expect(getLicenseState(NOW + 1).tier).toBe('pro')
  })
})

describe('离线宽限策略（offlineGraceDays）', () => {
  async function paidWithPolicy(p: Partial<LicensePolicy>): Promise<void> {
    setup()
    const code = issue({ v: 2, id: 'S-30', exp: 0 })
    await applyOnlineActivation(code, NOW)
    rememberLicensePolicy(policy(p))
  }

  it('0 = 不限制：永不算超期', async () => {
    await paidWithPolicy({ offlineGraceDays: 0 })
    expect(applyOfflinePolicy(NOW + 365 * DAY)).toBe(false)
    expect(getLicenseState(NOW + 365 * DAY).tier).toBe('pro')
  })

  it('>0 天：从上次核对成功起算，超期降 free 且 offlineBlocked', async () => {
    await paidWithPolicy({ offlineGraceDays: 14 })
    expect(applyOfflinePolicy(NOW + 10 * DAY)).toBe(false)
    expect(getLicenseState(NOW + 10 * DAY).tier).toBe('pro')
    expect(getLicenseState(NOW + 10 * DAY).offlineBlocked).toBe(false)
    expect(applyOfflinePolicy(NOW + 15 * DAY)).toBe(true)
    const snap = getLicenseState(NOW + 15 * DAY)
    expect(snap.tier).toBe('free')
    expect(snap.offlineBlocked).toBe(true)
    setOfflinePolicyBlock(false)
    expect(getLicenseState(NOW + 15 * DAY).tier).toBe('pro')
  })

  it('-1 = 每次启动必须联网：startup 首屏先不锁，非 startup 立刻锁', async () => {
    await paidWithPolicy({ offlineGraceDays: -1 })
    expect(applyOfflinePolicy(NOW + 1000, { startup: true })).toBe(false)
    expect(getLicenseState(NOW + 1000).tier).toBe('pro')
    expect(applyOfflinePolicy(NOW + 1000)).toBe(true)
    expect(getLicenseState(NOW + 1000).tier).toBe('free')
    expect(applyOfflinePolicy(NOW + 2000, { startup: true })).toBe(true)
    expect(getLicenseState(NOW + 2000).tier).toBe('pro')
  })
})

describe('服务端策略：最低版本 / 试用码 / 缓存', () => {
  it('当前版本低于 minPluginVersion → minVersionBlocked 且降 free', async () => {
    setup()
    setPluginVersion('0.1.0')
    const code = issue({ v: 2, id: 'S-40', exp: 0 })
    await applyOnlineActivation(code, NOW)
    expect(getLicenseState(NOW).tier).toBe('pro')
    const res = rememberLicensePolicy(policy({ minPluginVersion: '9.0.0' }))
    expect(res.minChanged).toBe(true)
    expect(getLicenseState(NOW).minVersionBlocked).toBe(true)
    expect(getLicenseState(NOW).tier).toBe('free')
    expect(applyMinVersionPolicy(policy({ minPluginVersion: '' }))).toBe(true)
    expect(getLicenseState(NOW).tier).toBe('pro')
  })

  it('策略缓存：值变了才落盘，重复 remember 返回 changed=false', () => {
    const backend = setup()
    const p = policy({ checkIntervalHours: 6 })
    expect(rememberLicensePolicy(p).changed).toBe(true)
    expect(backend.data.licensePolicy).toBeTruthy()
    expect(rememberLicensePolicy(p).changed).toBe(false)
    expect(currentLicensePolicy()?.checkIntervalHours).toBe(6)
    expect(rememberLicensePolicy(policy({ checkIntervalHours: 12 })).changed).toBe(true)
    expect(currentLicensePolicy()?.checkIntervalHours).toBe(12)
    expect(rememberLicensePolicy(undefined).changed).toBe(false)
  })

  it('试用码：拿不到最新版 → needLatest；落后 → outdated；最新 → 落盘为 pro 且 trial 标记', async () => {
    const backend = setup({ updateState: { checkedAt: Date.now(), latest: '' } })
    setPluginVersion('1.0.0')
    const code = issue({ v: 2, id: 'S-50', plan: 'trial', exp: NOW + 7 * DAY })
    expect((await applyOnlineActivation(code, NOW)).fail).toBe('needLatest')
    expect(backend.data.licenseKey).toBeUndefined()

    backend.data.updateState = { checkedAt: Date.now(), latest: '2.0.0' }
    _resetUpdateForTests()
    setEntitlementBackend(backend)
    setUpdateBackend(backend)
    const old = await applyOnlineActivation(code, NOW)
    expect(old.fail).toBe('outdated')
    expect(old.vars).toEqual({ now: '1.0.0', latest: '2.0.0' })

    setPluginVersion('2.0.0')
    const ok = await applyOnlineActivation(code, NOW)
    expect(ok.ok).toBe(true)
    expect(ok.snapshot.tier).toBe('pro')
    expect(ok.snapshot.trial).toBe(true)
    expect(ok.snapshot.trialBlock).toBe('none')
  })
})

describe('启动重验（revalidateLicense）', () => {
  it('有效码 → verifyState ok，pay 成立', async () => {
    const backend = setup()
    const code = issue({ v: 2, id: 'S-60', exp: 0 })
    backend.data.licenseKey = code
    backend.data.licenseCheckedAt = NOW
    const r = await revalidateLicense(NOW)
    expect(r.changed).toBe(false)
    expect(getLicenseState(NOW).tier).toBe('pro')
  })

  it('假码（验签不过）→ 清码', async () => {
    const backend = setup()
    backend.data.licenseKey = 'BZS2.abc.def'
    const r = await revalidateLicense(NOW)
    expect(r.changed).toBe(true)
    expect(licenseRecord().licenseKey).toBe('')
    expect(backend.data.licenseKey).toBe('')
  })

  it('过期码 → 保留码，档位 expired', async () => {
    const backend = setup()
    const code = issue({ v: 2, id: 'S-61', exp: NOW - 1000 })
    backend.data.licenseKey = code
    backend.data.licenseCheckedAt = NOW - 2000
    const r = await revalidateLicense(NOW)
    expect(r.changed).toBe(false)
    expect(r.reason).toBe('expired')
    expect(licenseRecord().licenseKey).toBe(code)
    expect(getLicenseState(NOW).tier).toBe('expired')
  })

  it('启动前没重验：payload 为空时不放行（不靠落盘字段蒙混）', () => {
    setup({ licenseKey: issue({ v: 2, id: 'S-62', exp: 0 }), licenseCheckedAt: NOW })
    expect(getLicenseState(NOW).tier).toBe('free')
  })
})

describe('错误文案', () => {
  it('每条原因都有中英短句，占位符可替换', () => {
    for (const reason of FAIL_REASONS) {
      expect(failText(reason, 'zh')).toBeTruthy()
      expect(failText(reason, 'en')).toBeTruthy()
    }
    expect(failText('expired', 'zh', { date: '2026-01-01' })).toContain('2026-01-01')
    expect(failText('outdated', 'en', { now: '1.0.0', latest: '2.0.0' })).toContain('2.0.0')
    expect(failText('deviceLimit', 'zh', { max: 3 })).toContain('3')
  })
})
