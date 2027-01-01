import { describe, expect, it } from 'vitest'

import {
  p2pPairPassword,
  p2pPairRoomId,
  p2pPassword,
  p2pRoomId,
} from '../src/platform/p2p-room'
import {
  DEFAULT_RELAY_URLS,
  P2pLink,
  type BridgeRequest,
  type BridgeResponse,
  type JoinRoomFn,
} from '../src/platform/p2p-link'

class FakeAction {
  handler: ((payload: BridgeRequest, context: { userId: string; peerId: string }) => BridgeResponse | Promise<BridgeResponse>) | null = null
  requests: Array<{ payload: BridgeRequest; target: string }> = []

  async request(payload: BridgeRequest, opts: { target: string; timeoutMs?: number }): Promise<BridgeResponse> {
    this.requests.push({ payload, target: opts.target })
    return { status: 200, text: `echo:${payload.body}` }
  }

  onRequest(handler: (payload: BridgeRequest, context: { userId: string; peerId: string }) => BridgeResponse | Promise<BridgeResponse>): () => void {
    this.handler = handler
    return () => {
      this.handler = null
    }
  }
}

class FakeRoom {
  action = new FakeAction()
  peers: Record<string, unknown> = {}
  joinConfig: Record<string, unknown> | null = null
  joinedRoomId = ''
  leaveCalls = 0
  peerJoin: ((peerId: string) => void) | null = null
  peerLeave: ((peerId: string) => void) | null = null

  makeAction(): FakeAction {
    return this.action
  }

  onPeerJoin(handler: (peerId: string) => void): () => void {
    this.peerJoin = handler
    return () => {
      this.peerJoin = null
    }
  }

  onPeerLeave(handler: (peerId: string) => void): () => void {
    this.peerLeave = handler
    return () => {
      this.peerLeave = null
    }
  }

  onError(): () => void {
    return () => undefined
  }

  getPeers(): Record<string, unknown> {
    return this.peers
  }

  leave(): void {
    this.leaveCalls += 1
  }
}

function setup(
  peers: Record<string, unknown> = {},
  opts: { relayUrls?: string[] } = {},
): { link: P2pLink; room: FakeRoom } {
  const room = new FakeRoom()
  room.peers = peers
  const join: JoinRoomFn = (config, roomId) => {
    room.joinConfig = config
    room.joinedRoomId = roomId
    return room as never
  }
  const link = new P2pLink(
    {
      roomId: p2pRoomId('123456'),
      password: p2pPassword('123456'),
      ...(opts.relayUrls !== undefined ? { relayUrls: opts.relayUrls } : {}),
    },
    join,
  )
  link.start()
  return { link, room }
}

function relayUrlsOf(room: FakeRoom): unknown {
  const relayConfig = (room.joinConfig as { relayConfig?: { urls?: unknown } } | null)?.relayConfig
  return relayConfig?.urls
}

describe('p2p link', () => {
  it('routes a p2p address to the bound peer and carries the request body', async () => {
    const { link, room } = setup({ 'peer-1': {} })
    link.bindDevice('host-device', 'peer-1')
    const http = link.http()
    const res = await http({
      url: 'http://p2p:host-device/api',
      method: 'POST',
      headers: { 'x-bz-key': 'k' },
      body: '{"op":"ping"}',
    })
    expect(res.status).toBe(200)
    expect(res.text).toBe('echo:{"op":"ping"}')
    expect(room.action.requests[0]?.target).toBe('peer-1')
    link.close()
  })

  it('resolves an already-known peer directly without waiting', async () => {
    const { link } = setup({ 'peer-1': {} })
    await expect(link.waitForPeer(500)).resolves.toBe('peer-1')
    link.close()
  })

  it('waits for a peer to join and then resolves', async () => {
    const { link, room } = setup({})
    const pending = link.waitForPeer(2_000)
    room.peerJoin?.('peer-9')
    await expect(pending).resolves.toBe('peer-9')
    link.close()
  })

  it('rejects a waiter on timeout with p2p-peer-timeout', async () => {
    const { link } = setup({})
    await expect(link.waitForPeer(50)).rejects.toThrow('p2p-peer-timeout')
    link.close()
  })

  it('rejects a waiter when aborted with p2p-cancelled', async () => {
    const { link } = setup({})
    const controller = new AbortController()
    const pending = link.waitForPeer(2_000, controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow('p2p-cancelled')
    link.close()
  })

  it('settles pending waiters with p2p-closed when the link closes', async () => {
    const { link } = setup({})
    const pending = link.waitForPeer(2_000)
    link.close()
    await expect(pending).rejects.toThrow('p2p-closed')
  })

  it('fails closed on an unknown target instead of falling back to the first peer', () => {
    const { link } = setup({ 'peer-1': {} })
    expect(() => link.resolveTarget('nobody')).toThrow('p2p-unknown-target')
    link.close()
  })

  it('leaves the room once and idempotently on close', () => {
    const { link, room } = setup({})
    link.close()
    link.close()
    expect(room.leaveCalls).toBe(1)
    expect(link.state().connected).toBe(false)
  })

  it('rejects an empty room id or password', () => {
    const join: JoinRoomFn = () => new FakeRoom() as never
    expect(() => new P2pLink({ roomId: '', password: 'x' }, join)).toThrow('p2p-room-required')
    expect(() => new P2pLink({ roomId: 'r', password: '' }, join)).toThrow('p2p-password-required')
  })

  it('falls back to built-in relay URLs when configured relayUrls is empty or blank', () => {
    const empty = setup({}, { relayUrls: [] })
    expect(relayUrlsOf(empty.room)).toEqual(DEFAULT_RELAY_URLS)
    empty.link.close()
    const blank = setup({}, { relayUrls: ['   ', ''] })
    expect(relayUrlsOf(blank.room)).toEqual(DEFAULT_RELAY_URLS)
    blank.link.close()
  })

  it('passes only the first configured relay URL to join (sequential fallback keeps the rest for later)', () => {
    const explicit = ['wss://broker.example:8084/mqtt', 'ws://10.0.0.2:8083/mqtt']
    const { link, room } = setup({}, { relayUrls: explicit })
    expect(relayUrlsOf(room)).toEqual([explicit[0]])
    link.close()
  })

  it('binds a persistent paired device to the paired room', () => {
    expect(p2pPairRoomId('device-a', 'device-b', 'token-1')).toBe(
      p2pPairRoomId('device-b', 'device-a', 'token-1'),
    )
    expect(p2pPairPassword('token-1')).toBe(p2pPairPassword('token-1'))
  })
})
