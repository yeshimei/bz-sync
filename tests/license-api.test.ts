import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  _resetLicenseApiForTests,
  activateOnline,
  backfillOnline,
  checkOnline,
  deactivateOnline,
  healthOnline,
  licenseApiMeta,
  normalizePolicy,
  policyOnline,
  setLicenseApiHttp,
  type LicenseApiHttp,
  type LicenseApiMeta,
} from '../src/license/license-api'

function fakeHttp(): LicenseApiHttp & { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> } {
  return {
    get: vi.fn(),
    post: vi.fn(),
  }
}

const meta: LicenseApiMeta = licenseApiMeta(
  'install-1',
  '0.1.0',
  'vault-1',
  '测试库',
  'desktop',
  'windows',
  '1.8.7',
  'zh-CN',
  'Asia/Shanghai',
)

afterEach(() => _resetLicenseApiForTests())

describe('请求 meta', () => {
  it('插件标识固定为 sync，环境字段带上', () => {
    expect(meta.plugin).toBe('sync')
    expect(meta.installId).toBe('install-1')
    expect(meta.platform).toBe('desktop')
  })
})

describe('策略归一', () => {
  it('非对象返回 undefined', () => {
    expect(normalizePolicy(null)).toBeUndefined()
    expect(normalizePolicy('x')).toBeUndefined()
  })

  it('缺省值补齐，非法间隔回默认', () => {
    const p = normalizePolicy({ checkIntervalHours: 0, offlineGraceDays: -1 })
    expect(p?.checkIntervalHours).toBe(24)
    expect(p?.offlineGraceDays).toBe(-1)
    expect(p?.requireOnlineActivation).toBe(true)
    expect(p?.enforceRevocation).toBe(true)
  })
})

describe('在线接口分支', () => {
  it('activate 发送 plugin=sync 并解析公告', async () => {
    const http = fakeHttp()
    http.post.mockResolvedValue({
      status: 200,
      json: {
        ok: true,
        status: 'active',
        notices: [
          { id: 'n1', severity: 'warning', title: '升级', body: '请升级', actionUrl: 'https://example.com/up' },
          { id: 'js', title: '脚本', actionUrl: 'javascript:alert(1)' },
          { id: 'http', title: '明文', actionUrl: 'http://example.com/x' },
          { id: 'qq', title: '加群', actionUrl: 'qq-group:269453823' },
        ],
      },
    })
    setLicenseApiHttp(http)
    const res = await activateOnline('BZS2.x.y', meta)
    expect(res.ok).toBe(true)
    const body = http.post.mock.calls[0]![1] as Record<string, unknown>
    expect(body.plugin).toBe('sync')
    const urls = Object.fromEntries((res.notices ?? []).map((n) => [n.id, n.actionUrl]))
    expect(urls).toEqual({
      n1: 'https://example.com/up',
      js: '',
      http: '',
      qq: 'qq-group:269453823',
    })
  })

  it('backfill 带 meta 补录；deactivate 只带 code 与 installId', async () => {
    const http = fakeHttp()
    http.post.mockResolvedValue({ status: 200, json: { ok: true } })
    setLicenseApiHttp(http)
    await backfillOnline('BZS2.x.y', meta)
    await deactivateOnline('BZS2.x.y', 'install-1')
    const [bf, de] = http.post.mock.calls.map((c) => c[1] as Record<string, unknown>)
    expect(bf?.installId).toBe('install-1')
    expect(bf?.plugin).toBe('sync')
    expect(de).toEqual({ code: 'BZS2.x.y', installId: 'install-1' })
  })

  it('非 2xx 不算成功，业务错误码保留', async () => {
    const http = fakeHttp()
    http.post.mockResolvedValue({ status: 403, json: { ok: false, error: 'revoked', status: 'revoked' } })
    setLicenseApiHttp(http)
    const res = await checkOnline('BZS2.x.y', meta)
    expect(res.ok).toBe(false)
    expect(res.error).toBe('revoked')
    expect(res.status).toBe('revoked')
  })

  it('通道不可达折算 offline，不抛异常', async () => {
    const http = fakeHttp()
    http.post.mockRejectedValue(new Error('network down'))
    setLicenseApiHttp(http)
    expect((await checkOnline('BZS2.x.y', meta)).error).toBe('offline')
  })

  it('http 未注入时直接 offline', async () => {
    expect((await checkOnline('BZS2.x.y', meta)).error).toBe('offline')
    expect((await healthOnline()).error).toBe('offline')
    expect((await policyOnline()).error).toBe('offline')
  })
})
