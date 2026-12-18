import { describe, expect, it } from 'vitest'

import { pairWithPeer, type HttpFn } from '../src/platform/client'
import { PairRateLimiter } from '../src/platform/pair-rate-limit'
import { PairSessionStore } from '../src/platform/pair-session'
import { ReplayCache } from '../src/platform/replay-cache'
import { createP2pInboundHandler, type P2pAdapterStores } from '../src/platform/p2p-adapter'
import { keyIdOf } from '../src/platform/server'
import type { ApiDeps } from '../src/platform/api'

const TOKEN = 'x'.repeat(64)

function makeStores(): P2pAdapterStores {
  return {
    pairSessions: new PairSessionStore(),
    pairRateLimit: new PairRateLimiter(),
    replayCache: new ReplayCache(),
  }
}

function makeDeps(overrides: Partial<ApiDeps> = {}): ApiDeps {
  return {
    deviceId: 'server-device',
    deviceName: () => '服务端',
    platform: 'desktop',
    encryption: false,
    getManifest: () => ({
      protocol: 1,
      deviceId: 'server-device',
      deviceName: '服务端',
      platform: 'desktop',
      hasServer: true,
      rev: 1,
      files: {},
      data: {},
      dataDeleted: {},
    }),
    readFile: async () => new Uint8Array(),
    writeFile: async () => undefined,
    deleteFile: async () => undefined,
    getData: async () => ({}),
    putData: async () => undefined,
    commit: async () => undefined,
    getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
    pair: async () => ({ token: TOKEN, peerId: 'server-device' }),
    findPeerByKey: (key, encrypted) => {
      if (encrypted ? keyIdOf(TOKEN) === key : TOKEN === key) return { id: 'client-device', token: TOKEN }
      return null
    },
    ...overrides,
  }
}

const NONCE = '0123456789abcdef'
const now = () => Date.now()

describe('p2p inbound adapter', () => {
  it('answers hello in plaintext without pairing', async () => {
    const handler = createP2pInboundHandler(makeDeps(), makeStores())
    const res = await handler({ headers: {}, body: JSON.stringify({ op: 'hello', protocol: 1 }) }, { peerId: 'p1' })
    expect(res.status).toBe(200)
    const body = JSON.parse(res.text)
    expect(body.deviceId).toBe('server-device')
    expect(body.hasServer).toBe(true)
  })

  it('runs pair-hello and pair v2 through the shared pairing primitives', async () => {
    const handler = createP2pInboundHandler(makeDeps(), makeStores())
    const bridge: HttpFn = async (req) =>
      handler({ headers: req.headers, body: req.body }, { peerId: 'p1' })
    const paired = await pairWithPeer({
      address: 'p2p:server-device',
      code: '123456',
      deviceId: 'client-device',
      deviceName: '客户端',
      platform: 'mobile',
      encryption: false,
      http: bridge,
    })
    expect(paired.token).toBe(TOKEN)
  })

  it('declines LAN discovery pairing over the p2p link', async () => {
    const handler = createP2pInboundHandler(makeDeps(), makeStores())
    const res = await handler(
      { headers: {}, body: JSON.stringify({ op: 'pair-lan-complete', requestId: 'r', proof: 'p' }) },
      { peerId: 'p1' },
    )
    expect(res.status).toBe(403)
    expect(JSON.parse(res.text).error).toBe('pair-lan-unavailable-over-p2p')
  })

  it('rejects an unknown token with 401', async () => {
    const handler = createP2pInboundHandler(makeDeps(), makeStores())
    const res = await handler(
      { headers: { 'x-bz-key': 'nope' }, body: JSON.stringify({ op: 'state' }) },
      { peerId: 'p1' },
    )
    expect(res.status).toBe(401)
  })

  it('forwards an authenticated request to the shared api handler and rejects replay', async () => {
    const stores = makeStores()
    const handler = createP2pInboundHandler(makeDeps(), stores)
    const headers = {
      'x-bz-key': TOKEN,
      'x-bz-nonce': NONCE,
      'x-bz-timestamp': String(now()),
    }
    const first = await handler({ headers, body: JSON.stringify({ op: 'ping' }) }, { peerId: 'p1' })
    expect(first.status).toBe(200)
    expect(JSON.parse(first.text).ok).toBe(true)

    const replay = await handler({ headers, body: JSON.stringify({ op: 'ping' }) }, { peerId: 'p1' })
    expect(replay.status).toBe(409)
    expect(JSON.parse(replay.text).error).toBe('replay')
  })
})
