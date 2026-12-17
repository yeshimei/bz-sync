import { describe, expect, it } from 'vitest'

import { testPeerCandidates, testPeerConnection } from '../src/platform/diagnose'
import { selectPeerCandidateAddresses } from '../src/core/peer-address'
import { pairWithPeer, SyncHttpError, type HttpFn } from '../src/platform/client'

function helloResponse(overrides: Record<string, unknown> = {}): { status: number; text: string } {
  return {
    status: 200,
    text: JSON.stringify({
      ok: true,
      protocol: 1,
      deviceId: 'peer-1',
      deviceName: '书房电脑',
      platform: 'desktop',
      hasServer: true,
      ...overrides,
    }),
  }
}

const neverCalled: HttpFn = async () => {
  throw new Error('should not call http for invalid address')
}

describe('testPeerConnection', () => {
  it('地址格式错直接判 address-invalid，不发请求', async () => {
    const result = await testPeerConnection({ address: '192.168.1.5', http: neverCalled, now: () => 123 })
    expect(result).toMatchObject({ ok: false, code: 'address-invalid', at: 123 })
  })

  it('成功结果的 at 取测试完成时刻，而不是开始时刻', async () => {
    let tick = 100
    const http: HttpFn = async (req) => {
      const body = JSON.parse(req.body) as { op: string }
      if (body.op === 'hello') {
        tick = 200
        return helloResponse()
      }
      if (body.op === 'ping') {
        tick = 350
        return { status: 200, text: JSON.stringify({ ok: true }) }
      }
      return { status: 500, text: 'unexpected' }
    }
    const result = await testPeerConnection({
      address: '192.168.1.20:8747',
      http,
      token: 'test-token',
      deviceId: 'me',
      encryption: false,
      expectedDeviceId: 'peer-1',
      now: () => tick,
    })
    expect(result).toMatchObject({ ok: true, code: 'ok', at: 350 })
  })

  it('已配对设备测试成功：hello 后带令牌 ping，返回对端设备名与平台', async () => {
    const ops: string[] = []
    const http: HttpFn = async (req) => {
      const body = JSON.parse(req.body) as { op: string }
      ops.push(body.op)
      if (body.op === 'hello') return helloResponse()
      if (body.op === 'ping') return { status: 200, text: JSON.stringify({ ok: true }) }
      return { status: 500, text: 'unexpected' }
    }
    const result = await testPeerConnection({
      address: '192.168.1.20:8747',
      http,
      token: 'test-token',
      deviceId: 'me',
      encryption: false,
      expectedDeviceId: 'peer-1',
      now: () => 555,
    })
    expect(result).toEqual({ ok: true, code: 'ok', at: 555, deviceName: '书房电脑', platform: 'desktop' })
    expect(ops).toEqual(['hello', 'ping'])
  })

  it('hello 的 HTTP 非 200、非 JSON/非 bz-sync、协议版本不符分别归类', async () => {
    const cases: Array<{ label: string; http: HttpFn; code: string }> = [
      { label: '404', http: async () => ({ status: 404, text: 'Not Found' }), code: 'http-404' },
      { label: '502', http: async () => ({ status: 502, text: 'Bad Gateway' }), code: 'http-502' },
      { label: 'html', http: async () => ({ status: 200, text: '<html>not sync</html>' }), code: 'not-bz-sync' },
      { label: 'not-ok', http: async () => ({ status: 200, text: JSON.stringify({ ok: false }) }), code: 'not-bz-sync' },
      { label: 'protocol', http: async () => helloResponse({ protocol: 2 }), code: 'protocol-mismatch' },
    ]
    for (const item of cases) {
      const result = await testPeerConnection({
        address: '192.168.1.20:8747',
        http: item.http,
        timeoutMs: 50,
        now: () => 1,
      })
      expect(result.code, item.label).toBe(item.code)
      expect(result.ok, item.label).toBe(false)
    }
  })

  it('已配对测试把超时/不可达/身份不符/令牌失效/信封失败分开', async () => {
    const helloOnly = async (req: Parameters<HttpFn>[0]) => {
      const body = JSON.parse(req.body) as { op: string }
      if (body.op === 'hello') return helloResponse()
      throw new Error('unexpected ' + body.op)
    }
    const pingAnswer = (status: number, payload: unknown): HttpFn => async (req) => {
      const body = JSON.parse(req.body) as { op: string }
      if (body.op === 'hello') return helloResponse()
      if (body.op === 'ping') return { status, text: JSON.stringify(payload) }
      return { status: 500, text: 'unexpected' }
    }
    const base = { address: '192.168.1.20:8747', token: 'test-token', deviceId: 'me', encryption: false, timeoutMs: 10, now: () => 1 }
    await expect(testPeerConnection({ ...base, http: () => new Promise(() => {}) })).resolves.toMatchObject({ code: 'timeout' })
    await expect(
      testPeerConnection({
        ...base,
        http: async () => {
          throw new SyncHttpError('network')
        },
      }),
    ).resolves.toMatchObject({ code: 'unreachable' })
    await expect(
      testPeerConnection({ ...base, http: helloOnly, expectedDeviceId: 'peer-2' }),
    ).resolves.toMatchObject({ code: 'device-mismatch' })
    await expect(
      testPeerConnection({ ...base, http: pingAnswer(401, { ok: false, error: 'unauthorized' }) }),
    ).resolves.toMatchObject({ code: 'unauthorized' })
    await expect(
      testPeerConnection({ ...base, http: pingAnswer(401, { ok: false, error: 'bad-envelope' }) }),
    ).resolves.toMatchObject({ code: 'encryption-failed' })
  })

  it('候补测试按顺序跳过非法/重复地址，可恢复失败继续下一个，命中后返回地址并停止', async () => {
    const calls: string[] = []
    const http: HttpFn = async (req) => {
      const host = new URL(req.url).host
      calls.push(host)
      const body = JSON.parse(req.body) as { op: string }
      if (host === '192.168.1.20:8747') return { status: 404, text: 'Not Found' }
      if (host === '192.168.1.21:8747') {
        if (body.op === 'hello') return helloResponse({ deviceId: 'peer-1', deviceName: '书房电脑', platform: 'desktop' })
        if (body.op === 'ping') return { status: 200, text: JSON.stringify({ ok: true }) }
      }
      return { status: 500, text: 'unexpected' }
    }
    const outcome = await testPeerCandidates({
      candidates: ['bad', '192.168.1.20:8747', 'http://192.168.1.20:8747/', '192.168.1.21:8747', '192.168.1.22:8747'],
      http,
      token: 'test-token',
      deviceId: 'me',
      encryption: false,
      expectedDeviceId: 'peer-1',
      now: () => 42,
    })
    expect(outcome.tried).toEqual(['192.168.1.20:8747', '192.168.1.21:8747'])
    expect(outcome.address).toBe('192.168.1.21:8747')
    expect(outcome.result).toMatchObject({ ok: true, code: 'ok', at: 42, deviceName: '书房电脑', platform: 'desktop' })
    expect(calls.filter((host) => host === '192.168.1.20:8747')).toHaveLength(1)
    expect(calls.filter((host) => host === '192.168.1.21:8747').length).toBeGreaterThanOrEqual(2)
    expect(calls.some((host) => host === '192.168.1.22:8747')).toBe(false)
  })

  it('未加密模式的候选选择只给当前地址，候选测试也不会请求 lastGood/discovered', async () => {
    const peer = {
      address: '192.168.1.20:8747',
      lastGoodAddress: '192.168.1.21:8747',
      lastDiscoveredAddress: '192.168.1.22:8747',
    }
    const candidates = selectPeerCandidateAddresses(peer, false)
    const calls: string[] = []
    const http: HttpFn = async (req) => {
      calls.push(new URL(req.url).host)
      return { status: 404, text: 'Not Found' }
    }
    const outcome = await testPeerCandidates({
      candidates,
      http,
      token: 'test-token',
      deviceId: 'me',
      encryption: false,
      expectedDeviceId: 'peer-1',
      now: () => 7,
    })
    expect(candidates).toEqual(['192.168.1.20:8747'])
    expect(calls).toEqual(['192.168.1.20:8747'])
    expect(outcome.tried).toEqual(['192.168.1.20:8747'])
    expect(outcome.result).toMatchObject({ ok: false, code: 'http-404', at: 7 })
  })

  it('候补测试遇不可恢复分类（设备身份不符）立即停止，不再请求后面的候补', async () => {
    const calls: string[] = []
    const http: HttpFn = async (req) => {
      calls.push(new URL(req.url).host)
      return helloResponse({ deviceId: 'other-device', deviceName: '别的设备', platform: 'desktop' })
    }
    const outcome = await testPeerCandidates({
      candidates: ['192.168.1.20:8747', '192.168.1.21:8747'],
      http,
      token: 'test-token',
      deviceId: 'me',
      encryption: false,
      expectedDeviceId: 'peer-1',
      now: () => 9,
    })
    expect(outcome.tried).toEqual(['192.168.1.20:8747'])
    expect(outcome.address).toBeUndefined()
    expect(outcome.result).toMatchObject({ ok: false, code: 'device-mismatch', at: 9 })
    expect(calls).toEqual(['192.168.1.20:8747'])
  })

  it('配对预检保留对端的配对错误码与协议错误，不压成笼统 HTTP 状态', async () => {
    const opts = {
      address: '192.168.1.20:8747',
      code: '123456',
      deviceId: 'me',
      deviceName: 'me',
      platform: 'mobile' as const,
      encryption: false,
      timeoutMs: 1000,
    }
    const answer = (status: number, payload: unknown): HttpFn => async () => ({
      status,
      text: JSON.stringify(payload),
    })
    await expect(
      pairWithPeer({ ...opts, http: answer(403, { ok: false, error: 'pair-code-expired' }) }),
    ).rejects.toMatchObject({ code: 'pair-code-expired' })
    await expect(
      pairWithPeer({ ...opts, http: answer(429, { ok: false, error: 'too-many-attempts' }) }),
    ).rejects.toMatchObject({ code: 'too-many-attempts' })
    await expect(
      pairWithPeer({
        ...opts,
        http: answer(200, {
          ok: true,
          protocol: 3,
          pairId: 'p',
          publicKey: 'x',
          salt: 'y',
          expiresAt: 1,
          deviceId: 'peer-1',
          deviceName: 'x',
          platform: 'desktop',
        }),
      }),
    ).rejects.toMatchObject({ code: 'protocol-mismatch' })
  })
})
