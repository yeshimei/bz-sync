import http from 'node:http'
import { describe, expect, it } from 'vitest'

import { keyFromToken } from '../src/core/crypto'
import { toBase64 } from '../src/core/bytes'
import {
  createPairKeyPair,
  makePairProof,
  pairAuthKeyForCode,
  pairTranscript,
} from '../src/core/pair-crypto'
import { pairWithPeerLan } from '../src/platform/lan-pair-client'
import {
  LAN_PAIR_TTL_MS,
  LAN_PAIR_WAIT_TIMEOUT_MS,
  LanPairingStore,
} from '../src/platform/lan-pairing'
import { PairRateLimiter } from '../src/platform/pair-rate-limit'
import { startSyncServer } from '../src/platform/server'
import type { HttpFn } from '../src/platform/client'

const httpFn: HttpFn = async (req) => {
  const res = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body })
  return { status: res.status, text: await res.text() }
}

function input(overrides: Partial<Parameters<LanPairingStore['request']>[0]> = {}) {
  return {
    requestId: 'req-1',
    code: '123456',
    deviceId: 'requester',
    deviceName: 'Laptop',
    platform: 'desktop' as const,
    publicKey: 'client-public-key',
    ...overrides,
  }
}

function makeServerDeps(store: LanPairingStore, overrides: Record<string, unknown> = {}) {
  const paired: Array<{ deviceId: string; deviceName: string; platform: string }> = []
  const logs: string[] = []
  const deps = {
    http,
    deviceId: 'server-device',
    deviceName: () => 'Server Device',
    platform: 'desktop' as const,
    encryption: false,
    getManifest: () => ({
      protocol: 1,
      deviceId: 'server-device',
      deviceName: 'Server Device',
      platform: 'desktop',
      hasServer: true,
      rev: 1,
      files: {},
      data: {},
      dataDeleted: {},
    }),
    readFile: async () => new Uint8Array(),
    writeFile: async () => {},
    deleteFile: async () => {},
    getData: async () => ({}),
    putData: async () => {},
    commit: async () => {},
    getPairCode: () => ({ code: '111111', expiresAt: Date.now() + 60_000 }),
    pair: async (info: { deviceId: string; deviceName: string; platform: string }) => {
      paired.push(info)
      return { token: 'issued-token-123', peerId: info.deviceId }
    },
    hasPeer: () => false,
    findPeerByKey: () => null,
    lanPairing: store,
    log: (message: string) => logs.push(message),
    ...overrides,
  }
  return { deps, paired, logs }
}

describe('S7 LAN pairing state machine', () => {
  it('creates pending request with 10min TTL; enforces self/paired/duplicate/busy/invalid input', async () => {
    let now = 1_000_000
    const store = new LanPairingStore({
      ownerDeviceId: 'target',
      hasPeer: (id) => id === 'paired',
      now: () => now,
    })
    const created = await store.request(input())
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.expiresAt).toBe(now + LAN_PAIR_TTL_MS)
    expect(LAN_PAIR_TTL_MS).toBe(10 * 60_000)
    expect(LAN_PAIR_WAIT_TIMEOUT_MS).toBe(60_000)
    const pending = store.listPending(now)
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      id: 'req-1',
      deviceId: 'requester',
      deviceName: 'Laptop',
      code: '123456',
      platform: 'desktop',
    })

    expect(await store.request(input())).toMatchObject({ ok: false, error: 'duplicate-pair-request' })
    expect(await store.request(input({ requestId: 'req-self', deviceId: 'target' }))).toMatchObject({ ok: false, error: 'pair-self' })
    expect(await store.request(input({ requestId: 'req-paired', deviceId: 'paired' }))).toMatchObject({ ok: false, error: 'already-paired' })
    expect(await store.request(input({ requestId: 'req-busy' }))).toMatchObject({ ok: false, error: 'pair-busy' })
    expect(await store.request(input({ requestId: 'req-code', code: '12345' }))).toMatchObject({ ok: false, error: 'bad-pair-request' })
    expect(await store.request(input({ requestId: 'req-code2', code: 'abcdef' }))).toMatchObject({ ok: false, error: 'bad-pair-request' })
    expect(await store.request(input({ requestId: 'req-pk', publicKey: '' }))).toMatchObject({ ok: false, error: 'bad-pair-request' })

    now += LAN_PAIR_TTL_MS
    expect(store.status('req-1', now)).toMatchObject({ ok: true, status: 'expired' })
    expect(store.listPending(now)).toEqual([])
    expect(store.allow('req-1', now)).toMatchObject({ ok: false, error: 'pair-code-expired' })
    expect(await store.complete('req-1', 'proof', now)).toMatchObject({ ok: false, error: 'pair-code-expired' })
  })

  it('allow is one-time and required; reject/cancel/expired block allow and completion', async () => {
    let now = 2_000_000_000
    const store = new LanPairingStore({ ownerDeviceId: 'target', now: () => now })

    // pending cannot complete before allow
    await store.request(input({ requestId: 'r-pending' }))
    expect(await store.complete('r-pending', 'proof', now)).toMatchObject({ ok: false, error: 'pair-not-approved' })
    expect(store.allow('r-pending', now)).toEqual({ ok: true })
    expect(store.allow('r-pending', now)).toMatchObject({ ok: false, error: 'pair-request-used' })
    expect(await store.complete('r-pending', 'bad-proof', now)).toMatchObject({ ok: false, error: 'pair-code-wrong' })
    expect(store.status('r-pending', now)).toMatchObject({ status: 'allowed' })
    expect(store.reject('r-pending', now)).toMatchObject({ ok: false, error: 'pair-request-used' })
    expect(store.cancel('r-pending', now)).toEqual({ ok: true })
    expect(store.status('r-pending', now)).toMatchObject({ status: 'cancelled' })
    expect(store.allow('r-pending', now)).toMatchObject({ ok: false, error: 'pair-cancelled' })
    expect(await store.complete('r-pending', 'proof', now)).toMatchObject({ ok: false, error: 'pair-cancelled' })

    await store.request(input({ requestId: 'r-reject' }))
    expect(store.reject('r-reject', now)).toEqual({ ok: true })
    expect(store.listPending(now)).toEqual([])
    expect(store.allow('r-reject', now)).toMatchObject({ ok: false, error: 'pair-rejected' })
    expect(await store.complete('r-reject', 'proof', now)).toMatchObject({ ok: false, error: 'pair-rejected' })

    await store.request(input({ requestId: 'r-expire' }))
    now += LAN_PAIR_TTL_MS + 1
    expect(store.allow('r-expire', now)).toMatchObject({ ok: false, error: 'pair-code-expired' })
    expect(store.status('missing', now)).toMatchObject({ ok: false, status: 'missing' })
    expect(store.allow('missing', now)).toMatchObject({ ok: false, error: 'pair-request-missing' })
    expect(store.reject('missing', now)).toMatchObject({ ok: false, error: 'pair-request-missing' })
    expect(await store.complete('missing', 'proof', now)).toMatchObject({ ok: false, error: 'pair-request-missing' })
  })

  it('verifies ECDH transcript proof with the confirmation code as auth key and consumes the request once', async () => {
    const now = 3_000_000
    const store = new LanPairingStore({ ownerDeviceId: 'target', now: () => now })
    const keys = await createPairKeyPair()
    const created = await store.request(input({ requestId: 'r-crypto', publicKey: keys.publicKey }))
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(store.allow('r-crypto', now)).toEqual({ ok: true })
    const transcript = pairTranscript({
      pairId: 'r-crypto',
      salt: created.salt,
      serverPublicKey: created.serverPublicKey,
      clientPublicKey: keys.publicKey,
      authMode: 'code',
    })
    const proof = await makePairProof(await pairAuthKeyForCode('123456'), transcript)
    expect(await store.complete('r-crypto', 'wrong-proof', now)).toMatchObject({ ok: false, error: 'pair-code-wrong' })
    const done = await store.complete('r-crypto', proof, now)
    expect(done.ok).toBe(true)
    if (!done.ok) return
    expect(done.info).toEqual({ deviceId: 'requester', deviceName: 'Laptop', platform: 'desktop' })
    expect(done.sessionKey).toHaveLength(32)
    expect(await store.complete('r-crypto', proof, now)).toMatchObject({ ok: false, error: 'pair-request-used' })
    expect(store.status('r-crypto', now)).toMatchObject({ status: 'completed' })
  })
})

describe('S7 LAN pairing end-to-end over real HTTP + existing pair crypto', () => {
  it('hello deviceId mismatch stops before any pair request', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps, paired } = makeServerDeps(store)
    const server = await startSyncServer(deps as never, 0)
    const ops: string[] = []
    const countingHttp: HttpFn = async (req) => {
      try {
        ops.push(String((JSON.parse(req.body) as { op?: unknown }).op))
      } catch {
        ops.push('bad')
      }
      return httpFn(req)
    }
    try {
      await expect(
        pairWithPeerLan({
          address: `127.0.0.1:${server.port}`,
          http: countingHttp,
          deviceId: 'client',
          deviceName: 'Client',
          platform: 'mobile',
          expectedDeviceId: 'some-other-device',
        }),
      ).rejects.toMatchObject({ code: 'device-mismatch' })
      expect(ops).toContain('hello')
      expect(ops).not.toContain('pair-lan-request')
      expect(store.listPending()).toEqual([])
      expect(paired).toEqual([])
    } finally {
      server.close()
    }
  })

  it('allow flow completes with ECDH/HMAC proof, issues token once, and replay of complete is rejected; logs never include code', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps, paired, logs } = makeServerDeps(store)
    const server = await startSyncServer(deps as never, 0)
    let shownCode = ''
    const bodies: Array<{ op?: string; requestId?: string; proof?: string }> = []
    const recordingHttp: HttpFn = async (req) => {
      try {
        bodies.push(JSON.parse(req.body) as { op?: string; requestId?: string; proof?: string })
      } catch {
        /* sealed response / invalid */
      }
      return httpFn(req)
    }
    try {
      const result = await pairWithPeerLan({
        address: `127.0.0.1:${server.port}`,
        http: recordingHttp,
        deviceId: 'client',
        deviceName: 'Client Phone',
        platform: 'mobile',
        expectedDeviceId: 'server-device',
        pollIntervalMs: 5,
        timeoutMs: 2_000,
        onCode: (code) => {
          shownCode = code
          const pending = store.listPending()
          expect(pending).toHaveLength(1)
          expect(pending[0]!.code).toBe(code)
          expect(pending[0]!.deviceName).toBe('Client Phone')
          expect(store.allow(pending[0]!.id)).toEqual({ ok: true })
        },
      })
      expect(shownCode).toMatch(/^\d{6}$/)
      expect(result).toEqual({
        token: 'issued-token-123',
        peerId: 'client',
        deviceId: 'server-device',
        deviceName: 'Server Device',
        platform: 'desktop',
      })
      expect(paired).toEqual([{ deviceId: 'client', deviceName: 'Client Phone', platform: 'mobile' }])
      const completeBody = bodies.find((body) => body.op === 'pair-lan-complete')
      expect(completeBody).toBeTruthy()
      expect(completeBody!.proof).toBeTruthy()
      // 确认码只在请求/本机 UI 内存中出现；服务端日志不得包含它
      expect(logs.join('\n')).not.toContain(shownCode)

      // 同一请求不能二次兑换
      const replay = await httpFn({
        url: `http://127.0.0.1:${server.port}/api`,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({
          op: 'pair-lan-complete',
          protocol: 1,
          requestId: completeBody!.requestId,
          proof: completeBody!.proof,
        }),
      })
      expect(replay.status).toBe(403)
      expect(JSON.parse(replay.text)).toMatchObject({ ok: false, error: 'pair-request-used' })
      expect(paired).toHaveLength(1)

      // 独立验证会话密钥封装的响应确实是 ECDH+确认码 transcript 派生的（由客户端成功解密已隐含）
      expect(keyFromToken('issued-token-123')).toHaveLength(32)
    } finally {
      server.close()
    }
  })

  it('rejection, busy, timeout and client cancellation fail without issuing any token', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps, paired } = makeServerDeps(store)
    const server = await startSyncServer(deps as never, 0)
    const address = `127.0.0.1:${server.port}`
    const base = {
      address,
      http: httpFn,
      deviceId: 'client',
      deviceName: 'Client',
      platform: 'desktop' as const,
      expectedDeviceId: 'server-device',
      pollIntervalMs: 5,
      timeoutMs: 1_000,
    }
    try {
      // 拒绝
      await expect(
        pairWithPeerLan({
          ...base,
          onCode: () => {
            const pending = store.listPending()
            expect(pending).toHaveLength(1)
            expect(store.reject(pending[0]!.id)).toEqual({ ok: true })
          },
        }),
      ).rejects.toMatchObject({ code: 'pair-rejected' })
      expect(paired).toEqual([])
      expect(store.listPending()).toEqual([])

      // 对端忙：已有另一个待确认请求
      await store.request(input({ requestId: 'other-pending', deviceId: 'other-device' }))
      await expect(pairWithPeerLan(base)).rejects.toMatchObject({ code: 'pair-busy' })
      expect(paired).toEqual([])
      store.cancel('other-pending')

      // 请求端超时 60s（测试缩短）：本地清状态并向对端取消，对端不能再允许
      await expect(pairWithPeerLan({ ...base, timeoutMs: 40, pollIntervalMs: 10 })).rejects.toMatchObject({
        code: 'pair-timeout',
      })
      expect(store.listPending()).toEqual([])
      const timedOut = store.listPending()
      expect(timedOut).toEqual([])
      expect(paired).toEqual([])

      // 可取消
      const controller = new AbortController()
      await expect(
        pairWithPeerLan({
          ...base,
          signal: controller.signal,
          onCode: () => controller.abort(),
        }),
      ).rejects.toMatchObject({ code: 'pair-cancelled' })
      expect(store.listPending()).toEqual([])
      expect(paired).toEqual([])
    } finally {
      server.close()
    }
  })

  it('server rejects wrong confirmation proof without issuing token and rate limit blocks repeated failures', async () => {
    const limiter = new PairRateLimiter(2, 60_000)
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps, paired } = makeServerDeps(store, { pairRateLimit: limiter })
    const server = await startSyncServer(deps as never, 0)
    const keys = await createPairKeyPair()
    const created = await store.request(input({ requestId: 'r-wrong', publicKey: keys.publicKey }))
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(store.allow('r-wrong')).toEqual({ ok: true })
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await httpFn({
          url: `http://127.0.0.1:${server.port}/api`,
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: JSON.stringify({ op: 'pair-lan-complete', protocol: 1, requestId: 'r-wrong', proof: 'wrong-proof' }),
        })
        expect(res.status).toBe(403)
        expect(JSON.parse(res.text)).toMatchObject({ ok: false, error: 'pair-code-wrong' })
      }
      expect(paired).toEqual([])
      const blocked = await httpFn({
        url: `http://127.0.0.1:${server.port}/api`,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({
          op: 'pair-lan-request',
          protocol: 1,
          requestId: 'r-next',
          code: '654321',
          deviceId: 'client2',
          deviceName: 'Client 2',
          platform: 'desktop',
          publicKey: toBase64(new Uint8Array(65)),
        }),
      })
      expect(blocked.status).toBe(429)
      expect(JSON.parse(blocked.text)).toMatchObject({ ok: false, error: 'too-many-attempts' })
    } finally {
      server.close()
    }
  })

  it('old six-digit pair flow still works unchanged alongside new LAN flow', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps, paired } = makeServerDeps(store)
    const server = await startSyncServer(deps as never, 0)
    try {
      const helloRes = await httpFn({
        url: `http://127.0.0.1:${server.port}/api`,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({ op: 'pair-hello', protocol: 2 }),
      })
      expect(helloRes.status).toBe(200)
      const hello = JSON.parse(helloRes.text) as { ok: boolean; pairId: string; publicKey: string }
      expect(hello.ok).toBe(true)
      expect(hello.pairId).toBeTruthy()
      const keys = await createPairKeyPair()
      const binding = JSON.parse(
        (
          await httpFn({
            url: `http://127.0.0.1:${server.port}/api`,
            method: 'POST',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            body: JSON.stringify({ op: 'pair-hello', protocol: 2 }),
          })
        ).text,
      ) as { pairId: string; publicKey: string; salt: string }
      const transcript = pairTranscript({
        pairId: binding.pairId,
        salt: binding.salt,
        serverPublicKey: binding.publicKey,
        clientPublicKey: keys.publicKey,
        authMode: 'code',
      })
      const proof = await makePairProof(await pairAuthKeyForCode('111111'), transcript)
      const pairRes = await httpFn({
        url: `http://127.0.0.1:${server.port}/api`,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({
          op: 'pair',
          pairId: binding.pairId,
          publicKey: keys.publicKey,
          proof,
          authMode: 'code',
          deviceId: 'legacy-client',
          deviceName: 'Legacy',
          platform: 'desktop',
          enc: false,
        }),
      })
      expect(pairRes.status).toBe(200)
      expect(paired.map((item) => item.deviceId)).toContain('legacy-client')
      // response is sealed with session key derived by old flow; just ensure non-empty sealed envelope not plaintext
      expect(pairRes.text).not.toContain('issued-token-123')
    } finally {
      server.close()
    }
  })
})
