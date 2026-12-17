import http from 'node:http'
import { describe, expect, it } from 'vitest'

import { keyFromToken, sealValue } from '../src/core/crypto'
import {
  createPairKeyPair,
  derivePairSecret,
  makePairProof,
  makePairServerProof,
  pairAuthKeyForCode,
  pairLanAuthKeyForCode,
  pairSessionKey,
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
      // 真实 main 的服务端 pair 回调返回本机（目标设备）的 deviceId 作为 peerId
      return { token: 'issued-token-123', peerId: 'server-device' }
    },
    hasPeer: () => false,
    findPeerByKey: () => null,
    lanPairing: store,
    log: (message: string) => logs.push(message),
    ...overrides,
  }
  return { deps, paired, logs }
}

async function proofFor(
  id: string,
  code: string,
  salt: string,
  serverPublicKey: string,
  clientPublicKey: string,
): Promise<string> {
  const transcript = pairTranscript({ pairId: id, salt, serverPublicKey, clientPublicKey, authMode: 'code' })
  return await makePairProof(await pairLanAuthKeyForCode(code), transcript)
}

describe('S7 LAN pairing state machine (H1/H2/M1 revised)', () => {
  it('generates the confirmation code on the target (ignoring request code), TTL 10min, self/paired/duplicate/busy/bad input', async () => {
    let now = 1_000_000
    const store = new LanPairingStore({
      ownerDeviceId: 'target',
      hasPeer: (id) => id === 'paired',
      now: () => now,
    })
    const created = await store.request(input({ code: '12345' }))
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect('code' in created).toBe(false)
    expect(created.expiresAt).toBe(now + LAN_PAIR_TTL_MS)
    expect(LAN_PAIR_TTL_MS).toBe(10 * 60_000)
    expect(LAN_PAIR_WAIT_TIMEOUT_MS).toBe(60_000)
    const pending = store.listPending(now)
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      id: 'req-1',
      deviceId: 'requester',
      deviceName: 'Laptop',
      platform: 'desktop',
    })
    expect(pending[0]!.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/)

    expect(await store.request(input())).toMatchObject({ ok: false, error: 'duplicate-pair-request' })
    expect(await store.request(input({ requestId: 'req-self', deviceId: 'target' }))).toMatchObject({ ok: false, error: 'pair-self' })
    expect(await store.request(input({ requestId: 'req-paired', deviceId: 'paired' }))).toMatchObject({ ok: false, error: 'already-paired' })
    expect(await store.request(input({ requestId: 'req-busy' }))).toMatchObject({ ok: false, error: 'pair-busy' })
    expect(await store.request(input({ requestId: 'req-pk', publicKey: '' }))).toMatchObject({ ok: false, error: 'bad-pair-request' })

    now += LAN_PAIR_TTL_MS
    expect(store.status('req-1', now)).toMatchObject({ ok: true, status: 'expired' })
    expect(store.listPending(now)).toEqual([])
    expect(store.allow('req-1', now)).toMatchObject({ ok: false, error: 'pair-code-expired' })
    expect(await store.complete('req-1', 'proof', now)).toMatchObject({ ok: false, error: 'pair-code-expired' })
  })

  it('R1: target generates 12-char Crockford Base32 codes (about 60-bit), 32-symbol alphabet, unique across requests', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'target' })
    const codes = new Set<string>()
    const symbols = new Set<string>()
    for (let i = 0; i < 80; i += 1) {
      const created = await store.request(input({ requestId: `code-gen-${i}` }))
      expect(created.ok).toBe(true)
      const pending = store.listPending()[0]!
      const code = pending.code
      expect(code).toHaveLength(12)
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/)
      expect(code).not.toMatch(/[ILOU]/)
      codes.add(code)
      for (const symbol of code) symbols.add(symbol)
      expect(store.cancel(pending.id)).toEqual({ ok: true })
    }
    expect(codes.size).toBe(80)
    // 80*12=960 个均匀 32 符号采样覆盖全部 32 符号（缺失概率 < 1e-12）
    expect(symbols.size).toBe(32)
  })

  it('H1: concurrent requests are synchronously reserved: only one pending and duplicate requestId never double-creates', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'target', ttlMs: LAN_PAIR_TTL_MS })
    const [a, b] = await Promise.all([
      store.request(input({ requestId: 'conc-a' })),
      store.request(input({ requestId: 'conc-b' })),
    ])
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1)
    expect(store.listPending()).toHaveLength(1)

    const store2 = new LanPairingStore({ ownerDeviceId: 'target' })
    const [c, d] = await Promise.all([
      store2.request(input({ requestId: 'same-id' })),
      store2.request(input({ requestId: 'same-id' })),
    ])
    expect([c.ok, d.ok].filter(Boolean)).toHaveLength(1)
    expect([c, d].filter((item) => !item.ok)).toMatchObject([{ error: 'duplicate-pair-request' }])
    expect(store2.listPending()).toHaveLength(1)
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

  it('verifies ECDH transcript proof with the target-generated code as auth key and consumes once', async () => {
    const now = 3_000_000
    const store = new LanPairingStore({ ownerDeviceId: 'target', now: () => now })
    const keys = await createPairKeyPair()
    const created = await store.request(input({ requestId: 'r-crypto', publicKey: keys.publicKey, code: '123456' }))
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const targetCode = store.listPending(now)[0]!.code
    expect(targetCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/)
    expect(store.allow('r-crypto', now)).toEqual({ ok: true })
    const transcript = pairTranscript({
      pairId: 'r-crypto',
      salt: created.salt,
      serverPublicKey: created.serverPublicKey,
      clientPublicKey: keys.publicKey,
      authMode: 'code',
    })
    const wrong = await makePairProof(await pairLanAuthKeyForCode('ZZZZZZZZZZZZ'), transcript)
    expect(await store.complete('r-crypto', wrong, now)).toMatchObject({ ok: false, error: 'pair-code-wrong' })
    const proof = await proofFor('r-crypto', targetCode, created.salt, created.serverPublicKey, keys.publicKey)
    const done = await store.complete('r-crypto', proof, now)
    expect(done.ok).toBe(true)
    if (!done.ok) return
    expect(done.info).toEqual({ deviceId: 'requester', deviceName: 'Laptop', platform: 'desktop' })
    expect(done.sessionKey).toHaveLength(32)
    expect(await store.complete('r-crypto', proof, now)).toMatchObject({ ok: false, error: 'pair-request-used' })
    expect(store.status('r-crypto', now)).toMatchObject({ status: 'completed' })
  })

  it('H1: concurrent completes can redeem exactly once (completing state), wrong proof stays retryable, cancel/reject during completing fail busy', async () => {
    const now = 4_000_000
    const store = new LanPairingStore({ ownerDeviceId: 'target', now: () => now })
    const keys = await createPairKeyPair()
    const created = await store.request(input({ requestId: 'r-concurrent', publicKey: keys.publicKey }))
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const code = store.listPending(now)[0]!.code
    expect(store.allow('r-concurrent', now)).toEqual({ ok: true })
    const proof = await proofFor('r-concurrent', code, created.salt, created.serverPublicKey, keys.publicKey)
    const [one, two, three] = await Promise.all([
      store.complete('r-concurrent', proof, now),
      store.complete('r-concurrent', proof, now),
      store.complete('r-concurrent', proof, now),
    ])
    expect([one.ok, two.ok, three.ok].filter(Boolean)).toHaveLength(1)
    for (const other of [one, two, three].filter((item) => !item.ok)) {
      expect(other).toMatchObject({ error: 'pair-request-busy' })
    }
    expect(store.status('r-concurrent', now)).toMatchObject({ status: 'completed' })

    // cancel vs complete：complete 同步置 completing，cancel 返回 busy 且不能阻止/重复签发
    const store2 = new LanPairingStore({ ownerDeviceId: 'target', now: () => now })
    const keys2 = await createPairKeyPair()
    const created2 = await store2.request(input({ requestId: 'r-cancel-race', publicKey: keys2.publicKey }))
    expect(created2.ok).toBe(true)
    if (!created2.ok) return
    const code2 = store2.listPending(now)[0]!.code
    expect(store2.allow('r-cancel-race', now)).toEqual({ ok: true })
    const proof2 = await proofFor('r-cancel-race', code2, created2.salt, created2.serverPublicKey, keys2.publicKey)
    const finishing = store2.complete('r-cancel-race', proof2, now)
    expect(store2.status('r-cancel-race', now)).toMatchObject({ status: 'completing' })
    expect(store2.cancel('r-cancel-race', now)).toMatchObject({ ok: false, error: 'pair-request-busy' })
    expect(store2.reject('r-cancel-race', now)).toMatchObject({ ok: false, error: 'pair-request-busy' })
    expect(store2.allow('r-cancel-race', now)).toMatchObject({ ok: false, error: 'pair-request-busy' })
    expect((await finishing).ok).toBe(true)
    expect(store2.status('r-cancel-race', now)).toMatchObject({ status: 'completed' })

    // M1：终态记录有上限（>128 时淘汰最旧终态），不无限增长且新请求仍可创建
    const storeBulk = new LanPairingStore({ ownerDeviceId: 'target' })
    for (let i = 0; i < 140; i += 1) {
      const createdBulk = await storeBulk.request(input({ requestId: `bulk-${i}` }))
      expect(createdBulk.ok).toBe(true)
      storeBulk.cancel(`bulk-${i}`)
    }
    expect(storeBulk.status('bulk-0').status).toBe('missing')
    expect(storeBulk.status('bulk-139')).toMatchObject({ ok: true, status: 'cancelled' })
    expect(await storeBulk.request(input({ requestId: 'bulk-new' }))).toMatchObject({ ok: true })

    // 错 proof 不消费，恢复 allowed 后可重试正确码
    const store3 = new LanPairingStore({ ownerDeviceId: 'target', now: () => now })
    const keys3 = await createPairKeyPair()
    const created3 = await store3.request(input({ requestId: 'r-retry', publicKey: keys3.publicKey }))
    expect(created3.ok).toBe(true)
    if (!created3.ok) return
    const code3 = store3.listPending(now)[0]!.code
    expect(store3.allow('r-retry', now)).toEqual({ ok: true })
    const bad = await store3.complete('r-retry', 'not-a-proof', now)
    expect(bad).toMatchObject({ ok: false, error: 'pair-code-wrong' })
    expect(store3.status('r-retry', now)).toMatchObject({ status: 'allowed' })
    const goodProof = await proofFor('r-retry', code3, created3.salt, created3.serverPublicKey, keys3.publicKey)
    expect((await store3.complete('r-retry', goodProof, now)).ok).toBe(true)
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

  it('H2: target generates code; user reads/enters it; request/response/logs never carry plaintext code; binding check passes', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps, paired, logs } = makeServerDeps(store)
    const server = await startSyncServer(deps as never, 0)
    let targetCode = ''
    const recorded: Array<{ body: unknown; responseStatus: number; responseText: string }> = []
    const recordingHttp: HttpFn = async (req) => {
      let parsedBody: unknown = req.body
      try {
        parsedBody = JSON.parse(req.body) as unknown
      } catch {
        /* sealed response / invalid */
      }
      const res = await httpFn(req)
      recorded.push({ body: parsedBody, responseStatus: res.status, responseText: res.text })
      return res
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
        requestCode: ({ expiresAt }) => {
          const pending = store.listPending()
          expect(pending).toHaveLength(1)
          expect(pending[0]!.deviceName).toBe('Client Phone')
          expect(pending[0]!.expiresAt).toBe(expiresAt)
          targetCode = pending[0]!.code
          expect(targetCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/)
          expect(store.allow(pending[0]!.id)).toEqual({ ok: true })
          // 故意返回小写+连字符分组输入，验证客户端归一化（协议仍只发送 proof）
          return targetCode.toLowerCase().replace(/(.{4})(?=.)/g, '$1-')
        },
      })
      expect(targetCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/)
      expect(result).toEqual({
        token: 'issued-token-123',
        peerId: 'server-device',
        deviceId: 'server-device',
        deviceName: 'Server Device',
        platform: 'desktop',
      })
      expect(paired).toEqual([{ deviceId: 'client', deviceName: 'Client Phone', platform: 'mobile' }])
      const requestBody = recorded.find((item) => (item.body as { op?: string })?.op === 'pair-lan-request')!
      expect(requestBody).toBeTruthy()
      expect('code' in (requestBody.body as Record<string, unknown>)).toBe(false)
      expect(requestBody.responseText).not.toContain(targetCode)
      expect(JSON.stringify(recorded.map((item) => item.body))).not.toContain(targetCode)
      expect(JSON.stringify(recorded.map((item) => item.responseText))).not.toContain(targetCode)
      const completeResponse = recorded.find((item) => (item.body as { op?: string })?.op === 'pair-lan-complete')!
      const completeEnvelope = JSON.parse(completeResponse.responseText) as { ok: boolean; serverProof: string; sealed: string }
      expect(completeEnvelope.ok).toBe(true)
      expect(completeEnvelope.serverProof.length).toBeGreaterThan(20)
      expect(completeEnvelope.sealed.length).toBeGreaterThan(20)
      expect('token' in completeEnvelope).toBe(false)
      expect(completeEnvelope.serverProof).not.toBe((completeResponse.body as { proof?: string }).proof)
      expect(logs.join('\n')).not.toContain(targetCode)
      const completeBody = recorded.find((item) => (item.body as { op?: string })?.op === 'pair-lan-complete')!
      expect((completeBody.body as { proof?: string }).proof).toBeTruthy()
      expect(JSON.stringify(completeBody.body)).not.toContain(targetCode)

      // 同一请求不能二次兑换
      const replay = await httpFn({
        url: `http://127.0.0.1:${server.port}/api`,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({
          op: 'pair-lan-complete',
          protocol: 1,
          requestId: (completeBody.body as { requestId: string }).requestId,
          proof: (completeBody.body as { proof: string }).proof,
        }),
      })
      expect(replay.status).toBe(403)
      expect(JSON.parse(replay.text)).toMatchObject({ ok: false, error: 'pair-request-used' })
      expect(paired).toHaveLength(1)
      expect(keyFromToken('issued-token-123')).toHaveLength(32)
    } finally {
      server.close()
    }
  })

  it('H1: 3 concurrent HTTP completes against one allowed request call deps.pair exactly once', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps, paired } = makeServerDeps(store)
    const server = await startSyncServer(deps as never, 0)
    try {
      const keys = await createPairKeyPair()
      const raw = await httpFn({
        url: `http://127.0.0.1:${server.port}/api`,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({
          op: 'pair-lan-request',
          protocol: 1,
          requestId: 'http-race',
          deviceId: 'client',
          deviceName: 'Client',
          platform: 'desktop',
          publicKey: keys.publicKey,
          // 即使请求体带 code 也被忽略
          code: '000000',
        }),
      })
      expect(raw.status).toBe(200)
      const created = JSON.parse(raw.text) as { salt: string; serverPublicKey: string }
      expect('code' in created).toBe(false)
      expect(raw.text).not.toMatch(/"code"/)
      const pending = store.listPending()
      const targetCode = pending[0]!.code
      expect(store.allow('http-race')).toEqual({ ok: true })
      const proof = await proofFor('http-race', targetCode, created.salt, created.serverPublicKey, keys.publicKey)
      const complete = () =>
        httpFn({
          url: `http://127.0.0.1:${server.port}/api`,
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: JSON.stringify({ op: 'pair-lan-complete', protocol: 1, requestId: 'http-race', proof }),
        })
      const results = await Promise.all([complete(), complete(), complete()])
      expect(results.filter((res) => res.status === 200)).toHaveLength(1)
      expect(paired).toHaveLength(1)
      expect(paired[0]!.deviceId).toBe('client')
    } finally {
      server.close()
    }
  })

  it('H2: forged/incorrect responder peerId or deviceId binding is rejected (pair-device-mismatch) and no peer result is returned', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    let targetCode = ''
    const { deps } = makeServerDeps(store, {
      pair: async (info: { deviceId: string }) => {
        void info
        return { token: 'attacker-token', peerId: 'attacker-device' }
      },
    })
    const server = await startSyncServer(deps as never, 0)
    try {
      await expect(
        pairWithPeerLan({
          address: `127.0.0.1:${server.port}`,
          http: httpFn,
          deviceId: 'client',
          deviceName: 'Client',
          platform: 'mobile',
          expectedDeviceId: 'server-device',
          pollIntervalMs: 5,
          timeoutMs: 1_000,
          requestCode: () => {
            const pending = store.listPending()
            targetCode = pending[0]!.code
            expect(store.allow(pending[0]!.id)).toEqual({ ok: true })
            return targetCode
          },
        }),
      ).rejects.toMatchObject({ code: 'pair-device-mismatch' })
      expect(targetCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/)
    } finally {
      server.close()
    }
  })

  it('rejection, busy, timeout and client cancellation fail without issuing any token; pending is cancelled', async () => {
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
      // 拒绝（目标用户拒绝；请求端不输入码也能看到 rejected）
      await expect(
        pairWithPeerLan({
          ...base,
          onStatus: (status) => {
            if (status !== 'waiting') return
            const pending = store.listPending()
            if (pending.length === 1) expect(store.reject(pending[0]!.id)).toEqual({ ok: true })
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

      // 请求端超时（测试缩短）：本地清状态并向对端取消，对端不能再允许
      await expect(pairWithPeerLan({ ...base, timeoutMs: 40, pollIntervalMs: 10 })).rejects.toMatchObject({
        code: 'pair-timeout',
      })
      expect(store.listPending()).toEqual([])
      expect(paired).toEqual([])

      // 可取消：等待中 abort 会取消对端 pending
      const controller = new AbortController()
      await expect(
        pairWithPeerLan({
          ...base,
          signal: controller.signal,
          onStatus: (status) => {
            if (status === 'waiting') controller.abort()
          },
        }),
      ).rejects.toMatchObject({ code: 'pair-cancelled' })
      expect(store.listPending()).toEqual([])
      expect(paired).toEqual([])
    } finally {
      server.close()
    }
  })

  it('wrong user-entered code fails pair-code-wrong, does not call deps.pair, and client cancels the target pending (M2)', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps, paired } = makeServerDeps(store)
    const server = await startSyncServer(deps as never, 0)
    const ops: string[] = []
    const recordingHttp: HttpFn = async (req) => {
      try {
        ops.push(String((JSON.parse(req.body) as { op?: unknown }).op))
      } catch {
        /* ignore */
      }
      return httpFn(req)
    }
    let requestId = ''
    try {
      await expect(
        pairWithPeerLan({
          address: `127.0.0.1:${server.port}`,
          http: recordingHttp,
          deviceId: 'client',
          deviceName: 'Client',
          platform: 'mobile',
          expectedDeviceId: 'server-device',
          pollIntervalMs: 5,
          timeoutMs: 1_000,
          requestCode: () => {
            const pending = store.listPending()
            requestId = pending[0]!.id
            expect(store.allow(requestId)).toEqual({ ok: true })
            return pending[0]!.code === 'ZZZZZZZZZZZZ' ? 'YYYYYYYYYYYY' : 'ZZZZZZZZZZZZ'
          },
        }),
      ).rejects.toMatchObject({ code: 'pair-code-wrong' })
      expect(paired).toEqual([])
      expect(ops).toContain('pair-lan-cancel')
      expect(store.status(requestId)).toMatchObject({ ok: true, status: 'cancelled' })
      expect(store.listPending()).toEqual([])
    } finally {
      server.close()
    }
  })

  it('server rejects wrong confirmation proof/rate limit and M1 begin() cannot be bypassed by a concurrent burst', async () => {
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
          deviceId: 'client2',
          deviceName: 'Client 2',
          platform: 'desktop',
          publicKey: 'pk',
        }),
      })
      expect(blocked.status).toBe(429)
      expect(JSON.parse(blocked.text)).toMatchObject({ ok: false, error: 'too-many-attempts' })

      // M1 并发突发：独立限速器 limit=3，6 个并发 begin 只有 3 个成功
      const burst = new PairRateLimiter(3, 60_000)
      const acquired = Array.from({ length: 6 }, () => burst.begin('ip'))
      expect(acquired.filter(Boolean)).toHaveLength(3)
      expect(acquired.slice(3)).toEqual([false, false, false])

      // 并发错 proof 突发：新 server/limiter(2)，5 个并发 complete 至多 2 个进入 store 校验，其余 429
      const limiter2 = new PairRateLimiter(2, 60_000)
      const store2 = new LanPairingStore({ ownerDeviceId: 'server-device' })
      const fixture2 = makeServerDeps(store2, { pairRateLimit: limiter2 })
      const server2 = await startSyncServer(fixture2.deps as never, 0)
      try {
        const created2 = await store2.request(input({ requestId: 'burst-wrong', publicKey: keys.publicKey }))
        expect(created2.ok).toBe(true)
        expect(store2.allow('burst-wrong')).toEqual({ ok: true })
        const results = await Promise.all(
          Array.from({ length: 5 }, () =>
            httpFn({
              url: `http://127.0.0.1:${server2.port}/api`,
              method: 'POST',
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
              body: JSON.stringify({ op: 'pair-lan-complete', protocol: 1, requestId: 'burst-wrong', proof: 'wrong' }),
            }),
          ),
        )
        expect(results.filter((res) => res.status === 403)).toHaveLength(2)
        expect(results.filter((res) => res.status === 429)).toHaveLength(3)
        expect(fixture2.paired).toEqual([])
      } finally {
        server2.close()
      }
    } finally {
      server.close()
    }
  })

  it('L2: new LAN pairing ops require protocol===1; invalid protocol is rejected before creating pending', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps } = makeServerDeps(store)
    const server = await startSyncServer(deps as never, 0)
    try {
      const res = await httpFn({
        url: `http://127.0.0.1:${server.port}/api`,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({
          op: 'pair-lan-request',
          protocol: 2,
          requestId: 'proto2',
          deviceId: 'client',
          deviceName: 'Client',
          platform: 'desktop',
          publicKey: 'pk',
        }),
      })
      expect(res.status).toBe(400)
      expect(JSON.parse(res.text)).toMatchObject({ ok: false, error: 'pair-protocol-mismatch' })
      expect(store.listPending()).toEqual([])
    } finally {
      server.close()
    }
  })

  it('R6: non-200 pair-lan-request best-effort cancels before surfacing the original error', async () => {
    const ops: string[] = []
    const fakeHttp: HttpFn = async (req) => {
      const body = JSON.parse(req.body) as { op?: string }
      ops.push(String(body.op))
      if (body.op === 'hello') {
        return {
          status: 200,
          text: JSON.stringify({ ok: true, protocol: 1, deviceId: 'target', deviceName: 'Target', platform: 'desktop', hasServer: true }),
        }
      }
      if (body.op === 'pair-lan-request') return { status: 500, text: JSON.stringify({ ok: false, error: 'proxy-failed' }) }
      if (body.op === 'pair-lan-cancel') return { status: 200, text: '{"ok":true}' }
      return { status: 404, text: '{"ok":false,"error":"unexpected"}' }
    }
    await expect(
      pairWithPeerLan({
        address: '127.0.0.1:8747',
        http: fakeHttp,
        deviceId: 'client',
        deviceName: 'Client',
        platform: 'desktop',
        expectedDeviceId: 'target',
      }),
    ).rejects.toMatchObject({ code: 'proxy-failed' })
    expect(ops).toContain('pair-lan-cancel')
  })

  it('M2: after request creation any failure (including malformed request response) best-effort cancels pending', async () => {
    const ops: string[] = []
    const fakeHttp: HttpFn = async (req) => {
      const body = JSON.parse(req.body) as { op?: string; requestId?: string }
      ops.push(String(body.op))
      if (body.op === 'hello') {
        return {
          status: 200,
          text: JSON.stringify({ ok: true, protocol: 1, deviceId: 'target', deviceName: 'Target', platform: 'desktop', hasServer: true }),
        }
      }
      if (body.op === 'pair-lan-request') {
        return { status: 200, text: JSON.stringify({ ok: true, requestId: body.requestId, serverPublicKey: 'pk' }) }
      }
      if (body.op === 'pair-lan-cancel') return { status: 200, text: JSON.stringify({ ok: true }) }
      return { status: 200, text: JSON.stringify({ ok: true, status: 'pending' }) }
    }
    await expect(
      pairWithPeerLan({
        address: '127.0.0.1:8747',
        http: fakeHttp,
        deviceId: 'client',
        deviceName: 'Client',
        platform: 'desktop',
        expectedDeviceId: 'target',
      }),
    ).rejects.toMatchObject({ code: 'pair-failed' })
    expect(ops).toContain('pair-lan-cancel')
  })

  it('R4: HTTP pair-lan-cancel mirrors store results (ok/idempotent, missing 403, completing busy 403)', async () => {
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps } = makeServerDeps(store)
    const server = await startSyncServer(deps as never, 0)
    const post = (body: Record<string, unknown>) => httpFn({
      url: `http://127.0.0.1:${server.port}/api`,
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: JSON.stringify(body),
    })
    try {
      const missing = await post({ op: 'pair-lan-cancel', protocol: 1, requestId: 'never-created' })
      expect(missing.status).toBe(403)
      expect(JSON.parse(missing.text)).toMatchObject({ ok: false, error: 'pair-request-missing' })

      await store.request(input({ requestId: 'cancel-ok' }))
      expect(store.allow('cancel-ok')).toEqual({ ok: true })
      const first = await post({ op: 'pair-lan-cancel', protocol: 1, requestId: 'cancel-ok' })
      expect(first.status).toBe(200)
      expect(JSON.parse(first.text)).toEqual({ ok: true })
      const second = await post({ op: 'pair-lan-cancel', protocol: 1, requestId: 'cancel-ok' })
      expect(second.status).toBe(200)
      expect(JSON.parse(second.text)).toEqual({ ok: true })
      expect(store.status('cancel-ok')).toMatchObject({ ok: true, status: 'cancelled' })
    } finally {
      server.close()
    }

    class BusyCancelStore extends LanPairingStore {
      override cancel(): { ok: boolean; error?: string } {
        return { ok: false, error: 'pair-request-busy' }
      }
    }
    const busyStore = new BusyCancelStore({ ownerDeviceId: 'server-device' })
    const busyFixture = makeServerDeps(busyStore)
    const busyServer = await startSyncServer(busyFixture.deps as never, 0)
    try {
      const busy = await httpFn({
        url: `http://127.0.0.1:${busyServer.port}/api`,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({ op: 'pair-lan-cancel', protocol: 1, requestId: 'completing-request' }),
      })
      expect(busy.status).toBe(403)
      expect(JSON.parse(busy.text)).toMatchObject({ ok: false, error: 'pair-request-busy' })
    } finally {
      busyServer.close()
    }
  })

  it('R5: repeated successful pair-hello does not consume budget; failed pair does; concurrent pair-hello still bounded by begin', async () => {
    const limiter = new PairRateLimiter(1, 60_000)
    const store = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const { deps } = makeServerDeps(store, { pairRateLimit: limiter })
    const server = await startSyncServer(deps as never, 0)
    const post = (body: Record<string, unknown>) => httpFn({
      url: `http://127.0.0.1:${server.port}/api`,
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: JSON.stringify(body),
    })
    try {
      for (let i = 0; i < 4; i += 1) {
        const hello = await post({ op: 'pair-hello', protocol: 2 })
        expect(hello.status, `pair-hello #${i}`).toBe(200)
      }
      // 一次失败 pair 消耗唯一预算，随后 pair-hello 被 429
      const failedPair = await post({ op: 'pair', protocol: 2, pairId: 'no-such', proof: 'bad' })
      expect(failedPair.status).toBe(403)
      const blocked = await post({ op: 'pair-hello', protocol: 2 })
      expect(blocked.status).toBe(429)
    } finally {
      server.close()
    }

    // 成功 pair-hello 只回退自己的预占，不抹掉既有失败计数
    const preserveLimiter = new PairRateLimiter(2, 60_000)
    const store3 = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const fixture3 = makeServerDeps(store3, { pairRateLimit: preserveLimiter })
    const server3 = await startSyncServer(fixture3.deps as never, 0)
    try {
      const failed1 = await httpFn({
        url: `http://127.0.0.1:${server3.port}/api`, method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({ op: 'pair', protocol: 2, pairId: 'missing-1', proof: 'bad' }),
      })
      expect(failed1.status).toBe(403)
      const helloOk = await httpFn({
        url: `http://127.0.0.1:${server3.port}/api`, method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({ op: 'pair-hello', protocol: 2 }),
      })
      expect(helloOk.status).toBe(200)
      const failed2 = await httpFn({
        url: `http://127.0.0.1:${server3.port}/api`, method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({ op: 'pair', protocol: 2, pairId: 'missing-2', proof: 'bad' }),
      })
      expect(failed2.status).toBe(403)
      // 既有 1 次失败 + 本次 1 次失败 = 2 达限；成功 pair-hello 不得把计数清零
      const blockedAfter = await httpFn({
        url: `http://127.0.0.1:${server3.port}/api`, method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({ op: 'pair-hello', protocol: 2 }),
      })
      expect(blockedAfter.status).toBe(429)
    } finally {
      server3.close()
    }

    // 并发保护：limit=1 时两个并发 pair-hello 不能都通过 begin（首个完成前第二个被拦）
    const concurrentLimiter = new PairRateLimiter(1, 60_000)
    const store2 = new LanPairingStore({ ownerDeviceId: 'server-device' })
    const fixture2 = makeServerDeps(store2, { pairRateLimit: concurrentLimiter })
    const server2 = await startSyncServer(fixture2.deps as never, 0)
    try {
      const results = await Promise.all([
        httpFn({
          url: `http://127.0.0.1:${server2.port}/api`,
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: JSON.stringify({ op: 'pair-hello', protocol: 2 }),
        }),
        httpFn({
          url: `http://127.0.0.1:${server2.port}/api`,
          method: 'POST',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: JSON.stringify({ op: 'pair-hello', protocol: 2 }),
        }),
      ])
      expect(results.map((res) => res.status).sort()).toEqual([200, 429])
    } finally {
      server2.close()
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
      expect(pairRes.text).not.toContain('issued-token-123')
    } finally {
      server.close()
    }
  })
})

describe('S7 review-2 R1/R6: responder proof binds the target confirmation code', () => {
  type ForgeKind = 'raw-sealed' | 'missing-proof' | 'random-proof' | 'other-request' | 'other-salt' | 'client-proof-replay' | 'old-kdf-proof'

  async function runFakeResponder(kind: ForgeKind): Promise<{ completeCalls: number; ops: string[]; errorCode: string }> {
    const keys = await createPairKeyPair()
    const userCode = 'abcd-efgh-jkmn'
    let requestId = ''
    let clientPublicKey = ''
    let completeCalls = 0
    const ops: string[] = []
    const salt = 'c2FsdC1zZXJ2ZXI='
    const fakeHttp: HttpFn = async (req) => {
      const body = JSON.parse(req.body) as { op?: string; requestId?: string; publicKey?: string; proof?: string }
      ops.push(String(body.op))
      if (body.op === 'hello') {
        return {
          status: 200,
          text: JSON.stringify({ ok: true, protocol: 1, deviceId: 'target', deviceName: 'Target', platform: 'desktop', hasServer: true }),
        }
      }
      if (body.op === 'pair-lan-request') {
        requestId = String(body.requestId ?? '')
        clientPublicKey = String(body.publicKey ?? '')
        return {
          status: 200,
          text: JSON.stringify({
            ok: true,
            requestId,
            serverPublicKey: keys.publicKey,
            salt,
            expiresAt: Date.now() + 60_000,
          }),
        }
      }
      if (body.op === 'pair-lan-status') {
        return { status: 200, text: JSON.stringify({ ok: true, status: 'allowed' }) }
      }
      if (body.op === 'pair-lan-cancel') return { status: 200, text: JSON.stringify({ ok: true }) }
      if (body.op !== 'pair-lan-complete') return { status: 404, text: JSON.stringify({ ok: false, error: 'unexpected' }) }
      completeCalls += 1
      const transcript = pairTranscript({
        pairId: requestId,
        salt,
        serverPublicKey: keys.publicKey,
        clientPublicKey,
        authMode: 'code',
      })
      const shared = await derivePairSecret(keys.privateKey, clientPublicKey)
      const sessionKey = await pairSessionKey(shared, transcript)
      const payload = {
        ok: true,
        token: 'forged-token-accepted-any-code',
        peerId: 'target',
        deviceId: 'target',
        deviceName: 'Target',
        platform: 'desktop',
      }
      const sealed = await sealValue(payload, sessionKey)
      const authKey = await pairLanAuthKeyForCode(userCode)
      if (kind === 'raw-sealed') return { status: 200, text: sealed }
      if (kind === 'missing-proof') return { status: 200, text: JSON.stringify({ ok: true, sealed }) }
      if (kind === 'random-proof') return { status: 200, text: JSON.stringify({ ok: true, serverProof: 'AAAA', sealed }) }
      if (kind === 'client-proof-replay') {
        return { status: 200, text: JSON.stringify({ ok: true, serverProof: String(body.proof ?? ''), sealed }) }
      }
      if (kind === 'old-kdf-proof') {
        // 若仍用旧 6 位 KDF 标签派生 authKey，这个 proof 会被接受；新协议必须拒绝
        const legacyKey = await pairAuthKeyForCode('ABCDEFGHJKMN')
        const legacyProof = await makePairServerProof(legacyKey, transcript)
        return { status: 200, text: JSON.stringify({ ok: true, serverProof: legacyProof, sealed }) }
      }
      const otherTranscript =
        kind === 'other-request'
          ? pairTranscript({ pairId: `${requestId}-other`, salt, serverPublicKey: keys.publicKey, clientPublicKey, authMode: 'code' })
          : pairTranscript({ pairId: requestId, salt: `${salt}-other`, serverPublicKey: keys.publicKey, clientPublicKey, authMode: 'code' })
      const wrongProof = await makePairServerProof(authKey, otherTranscript)
      return { status: 200, text: JSON.stringify({ ok: true, serverProof: wrongProof, sealed }) }
    }
    try {
      await pairWithPeerLan({
        address: '127.0.0.1:8747',
        http: fakeHttp,
        deviceId: 'client',
        deviceName: 'Client',
        platform: 'mobile',
        expectedDeviceId: 'target',
        pollIntervalMs: 1,
        timeoutMs: 1_000,
        requestCode: () => userCode,
      })
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code) : ''
      return { completeCalls, ops, errorCode: code }
    }
    return { completeCalls, ops, errorCode: '' }
  }

  it('rejects a forged responder that accepts any proof and returns an ECDH-only encrypted PairResponse (legacy attack)', async () => {
    const result = await runFakeResponder('raw-sealed')
    expect(result.errorCode).toBe('pair-server-unverified')
    expect(result.completeCalls).toBe(1)
    expect(result.ops).toContain('pair-lan-cancel')
  })

  it('rejects missing, arbitrary, cross-request, cross-transcript and replayed client proofs as serverProof', async () => {
    for (const kind of ['missing-proof', 'random-proof', 'other-request', 'other-salt', 'client-proof-replay', 'old-kdf-proof'] as ForgeKind[]) {
      const result = await runFakeResponder(kind)
      expect(result.errorCode, kind).toBe('pair-server-unverified')
      expect(result.completeCalls, kind).toBe(1)
      expect(result.ops, kind).toContain('pair-lan-cancel')
    }
  })

  it('R1: old 6-digit numeric input is rejected as pair-code-wrong before sending complete', async () => {
    const ops: string[] = []
    const keys = await createPairKeyPair()
    const fakeHttp: HttpFn = async (req) => {
      const body = JSON.parse(req.body) as { op?: string; requestId?: string }
      ops.push(String(body.op))
      if (body.op === 'hello') {
        return {
          status: 200,
          text: JSON.stringify({ ok: true, protocol: 1, deviceId: 'target', deviceName: 'Target', platform: 'desktop', hasServer: true }),
        }
      }
      if (body.op === 'pair-lan-request') {
        return {
          status: 200,
          text: JSON.stringify({ ok: true, requestId: body.requestId, serverPublicKey: keys.publicKey, salt: 'c2FsdA==', expiresAt: Date.now() + 60_000 }),
        }
      }
      if (body.op === 'pair-lan-status') return { status: 200, text: JSON.stringify({ ok: true, status: 'allowed' }) }
      if (body.op === 'pair-lan-cancel') return { status: 200, text: JSON.stringify({ ok: true }) }
      return { status: 403, text: JSON.stringify({ ok: false, error: 'unexpected-complete' }) }
    }
    await expect(
      pairWithPeerLan({
        address: '127.0.0.1:8747',
        http: fakeHttp,
        deviceId: 'client',
        deviceName: 'Client',
        platform: 'mobile',
        expectedDeviceId: 'target',
        pollIntervalMs: 1,
        timeoutMs: 200,
        requestCode: () => '123456',
      }),
    ).rejects.toMatchObject({ code: 'pair-code-wrong' })
    expect(ops).not.toContain('pair-lan-complete')
    expect(ops).toContain('pair-lan-cancel')
  })

  it('R6: auto-allowed fake responder with user never entering a code sends zero complete and times out/cancels', async () => {
    let completeCalls = 0
    const ops: string[] = []
    const keys = await createPairKeyPair()
    const fakeHttp: HttpFn = async (req) => {
      const body = JSON.parse(req.body) as { op?: string; requestId?: string }
      ops.push(String(body.op))
      if (body.op === 'hello') {
        return {
          status: 200,
          text: JSON.stringify({ ok: true, protocol: 1, deviceId: 'target', deviceName: 'Target', platform: 'desktop', hasServer: true }),
        }
      }
      if (body.op === 'pair-lan-request') {
        return {
          status: 200,
          text: JSON.stringify({ ok: true, requestId: body.requestId, serverPublicKey: keys.publicKey, salt: 'c2FsdA==', expiresAt: Date.now() + 60_000 }),
        }
      }
      if (body.op === 'pair-lan-status') return { status: 200, text: JSON.stringify({ ok: true, status: 'allowed' }) }
      if (body.op === 'pair-lan-cancel') return { status: 200, text: JSON.stringify({ ok: true }) }
      if (body.op === 'pair-lan-complete') {
        completeCalls += 1
        return { status: 403, text: JSON.stringify({ ok: false, error: 'unexpected-complete' }) }
      }
      return { status: 404, text: JSON.stringify({ ok: false, error: 'unexpected' }) }
    }
    await expect(
      pairWithPeerLan({
        address: '127.0.0.1:8747',
        http: fakeHttp,
        deviceId: 'client',
        deviceName: 'Client',
        platform: 'mobile',
        expectedDeviceId: 'target',
        pollIntervalMs: 2,
        timeoutMs: 60,
        requestCode: () => new Promise<string>(() => {}),
      }),
    ).rejects.toMatchObject({ code: 'pair-timeout' })
    expect(completeCalls).toBe(0)
    expect(ops).toContain('pair-lan-cancel')

    // allowed 但调用方没有提供任何码输入回调：pair-code-required，同样不发 complete
    await expect(
      pairWithPeerLan({
        address: '127.0.0.1:8747',
        http: fakeHttp,
        deviceId: 'client',
        deviceName: 'Client',
        platform: 'mobile',
        expectedDeviceId: 'target',
        pollIntervalMs: 2,
        timeoutMs: 200,
      }),
    ).rejects.toMatchObject({ code: 'pair-code-required' })
    expect(completeCalls).toBe(0)
    expect(ops.filter((op) => op === 'pair-lan-complete')).toHaveLength(0)
  })
})
