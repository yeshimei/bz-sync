import http from 'node:http'
import { describe, expect, it } from 'vitest'

import { timingSafeEqual } from '../src/core/crypto'
import { classifyFailure } from '../src/core/diagnosis'
import { sha256 } from '../src/core/hash'
import type { Manifest } from '../src/core/types'
import { PeerClient, SyncHttpError, type HttpFn } from '../src/platform/client'
import { testPeerConnection } from '../src/platform/diagnose'
import { keyIdOf, startSyncServer } from '../src/platform/server'
import { startWsServer } from '../src/platform/ws-server'
import { pairWithPeerWs, WsPeerClient } from '../src/platform/ws-client'

const TOKEN = 'mismatch-test-token'
const PEER = { id: 'peer-1', token: TOKEN }

const emptyManifest: Manifest = {
  protocol: 1,
  deviceId: 'server',
  deviceName: '服务端电脑',
  platform: 'desktop',
  hasServer: true,
  rev: 1,
  files: {},
  data: {},
  dataDeleted: {},
}

const httpFn: HttpFn = async (req) => {
  const res = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body })
  return { status: res.status, text: await res.text() }
}

/** 与 main.ts 相同的密钥匹配语义：encrypted 时比 sha256(token) 前 16 位，否则比明文 token。 */
function findPeerByKey(key: string, encrypted: boolean): { id: string; token: string } | null {
  const expected = encrypted ? keyIdOf(TOKEN) : TOKEN
  return timingSafeEqual(expected, key) ? PEER : null
}

function serverDeps(encryption: boolean, onApi: () => void) {
  return {
    http,
    deviceId: 'server',
    deviceName: () => '服务端电脑',
    platform: 'desktop' as const,
    encryption,
    getManifest: () => {
      onApi()
      return emptyManifest
    },
    readFile: async () => {
      onApi()
      return new Uint8Array()
    },
    writeFile: async () => {
      onApi()
    },
    deleteFile: async () => {
      onApi()
    },
    getData: async () => {
      onApi()
      return {}
    },
    putData: async () => {
      onApi()
    },
    commit: async () => {
      onApi()
    },
    getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
    pair: async () => ({ token: TOKEN, peerId: 'peer-1' }),
    findPeerByKey,
  }
}

async function rawPing(port: number, key: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-BZ-Key': key,
      'X-BZ-Device': 'client',
      'X-BZ-Nonce': `raw-${Math.random()}`,
      'X-BZ-Timestamp': String(Date.now()),
    },
    body: JSON.stringify({ op: 'ping' }),
  })
}

async function assertHttpMismatch(serverEncryption: boolean, clientEncryption: boolean): Promise<void> {
  let apiTouched = 0
  const server = await startSyncServer(serverDeps(serverEncryption, () => (apiTouched += 1)), 0)
  try {
    const headerKey = clientEncryption ? keyIdOf(TOKEN) : TOKEN
    const raw = await rawPing(server.port, headerKey)
    expect(raw.status).toBe(401)
    expect(raw.headers.get('content-type') ?? '').toContain('application/json')
    const bodyText = await raw.text()
    expect(JSON.parse(bodyText)).toEqual({ ok: false, error: 'encryption-mismatch' })
    expect(bodyText).not.toContain(TOKEN)
    expect(apiTouched).toBe(0)

    const client = new PeerClient({
      address: `127.0.0.1:${server.port}`,
      token: TOKEN,
      deviceId: 'client',
      deviceName: '我的手机',
      platform: 'mobile',
      encryption: clientEncryption,
      timeoutMs: 2_000,
      http: httpFn,
    })
    const error = await client.ping().then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(SyncHttpError)
    expect(error).toMatchObject({ code: 'encryption-mismatch' })
    expect(classifyFailure(error)).toBe('encryption-failed')
    expect(apiTouched).toBe(0)

    const diagnosis = await testPeerConnection({
      address: `127.0.0.1:${server.port}`,
      http: httpFn,
      token: TOKEN,
      deviceId: 'client',
      encryption: clientEncryption,
      timeoutMs: 2_000,
    })
    expect(diagnosis).toMatchObject({ ok: false, code: 'encryption-failed' })
    expect(apiTouched).toBe(0)
  } finally {
    server.close()
  }
}

describe('encryption setting mismatch', () => {
  it('HTTP：服务端开加密 + 客户端关加密 → 明文 401 encryption-mismatch，客户端保留该码', async () => {
    await assertHttpMismatch(true, false)
  })

  it('HTTP：服务端关加密 + 客户端开加密 → 明文 401 encryption-mismatch，客户端保留该码', async () => {
    await assertHttpMismatch(false, true)
  })

  it('HTTP：两端加密设置一致时仍可正常鉴权（未被误判）', async () => {
    const server = await startSyncServer(serverDeps(false, () => {}), 0)
    try {
      const client = new PeerClient({
        address: `127.0.0.1:${server.port}`,
        token: TOKEN,
        deviceId: 'client',
        deviceName: '我的手机',
        platform: 'mobile',
        encryption: false,
        timeoutMs: 2_000,
        http: httpFn,
      })
      await expect(client.ping()).resolves.toBeUndefined()
    } finally {
      server.close()
    }
  })

  it('配对 v2 收尾仍用 ECDH 会话密钥返回 token；加密设置不一致在随后鉴权时提示 encryption-mismatch', async () => {
    const server = await startWsServer(serverDeps(true, () => {}), 0)
    try {
      const paired = await pairWithPeerWs({
        address: `127.0.0.1:${server.port}`,
        code: '123456',
        deviceId: 'client',
        deviceName: '我的手机',
        platform: 'mobile',
        encryption: false,
        timeoutMs: 2_000,
      })
      expect(paired.token).toBe(TOKEN)
      const client = new WsPeerClient({
        address: `127.0.0.1:${server.port}`,
        token: paired.token,
        deviceId: 'client',
        deviceName: '我的手机',
        platform: 'mobile',
        encryption: false,
        reconnect: false,
        timeoutMs: 2_000,
      })
      try {
        const error = await client.state().then(
          () => null,
          (reason: unknown) => reason,
        )
        expect(error).toMatchObject({ code: 'encryption-mismatch' })
        expect(classifyFailure(error)).toBe('encryption-failed')
      } finally {
        client.close()
      }
    } finally {
      server.close()
    }
  })

  it('错误凭证仍返回 unauthorized，不误报 encryption-mismatch', async () => {
    for (const encryption of [true, false]) {
      const server = await startSyncServer(serverDeps(encryption, () => {}), 0)
      try {
        const raw = await rawPing(server.port, 'not-a-real-token')
        expect(raw.status).toBe(401)
        expect(JSON.parse(await raw.text())).toEqual({ ok: false, error: 'unauthorized' })
      } finally {
        server.close()
      }
    }
  })

  it('WS：服务端开加密 + 客户端关加密 → encryption-mismatch，不回落成令牌失效', async () => {
    const server = await startWsServer(serverDeps(true, () => {}), 0)
    const client = new WsPeerClient({
      address: `127.0.0.1:${server.port}`,
      token: TOKEN,
      deviceId: 'client',
      deviceName: '我的手机',
      platform: 'mobile',
      encryption: false,
      reconnect: false,
      timeoutMs: 2_000,
    })
    try {
      const error = await client.state().then(
        () => null,
        (reason: unknown) => reason,
      )
      expect(error).toMatchObject({ code: 'encryption-mismatch' })
      expect(classifyFailure(error)).toBe('encryption-failed')
    } finally {
      client.close()
      server.close()
    }
  })

  it('WS：服务端关加密 + 客户端开加密 → encryption-mismatch，不回落成令牌失效', async () => {
    const server = await startWsServer(serverDeps(false, () => {}), 0)
    const client = new WsPeerClient({
      address: `127.0.0.1:${server.port}`,
      token: TOKEN,
      deviceId: 'client',
      deviceName: '我的手机',
      platform: 'mobile',
      encryption: true,
      reconnect: false,
      timeoutMs: 2_000,
    })
    try {
      const error = await client.state().then(
        () => null,
        (reason: unknown) => reason,
      )
      expect(error).toMatchObject({ code: 'encryption-mismatch' })
      expect(classifyFailure(error)).toBe('encryption-failed')
    } finally {
      client.close()
      server.close()
    }
  })

})
