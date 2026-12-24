import { describe, expect, it, vi } from 'vitest'

import BzSyncPlugin from '../src/main'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import { createT } from '../src/i18n/strings'
import { p2pPairPassword, p2pPairRoomId, p2pPassword, p2pRoomId } from '../src/platform/p2p-room'
import type { BridgeRequest, BridgeResponse, JoinRoomFn } from '../src/platform/p2p-link'
import { helloPeer, pairWithPeer } from '../src/platform/client'
import type { PeerConfig } from '../src/core/types'

vi.mock('../src/platform/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/client')>()
  return {
    ...actual,
    helloPeer: vi.fn(),
    pairWithPeer: vi.fn(),
  }
})

class FakeAction {
  async request(payload: BridgeRequest): Promise<BridgeResponse> {
    return { status: 200, text: `echo:${payload.body}` }
  }

  onRequest(): () => void {
    return () => undefined
  }
}

class FakeRoom {
  action = new FakeAction()
  peers: Record<string, unknown> = {}
  leaveCalls = 0
  joinConfig: Record<string, unknown> | null = null
  joinedRoomId = ''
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

interface JoinRecord {
  roomId: string
  config: Record<string, unknown>
  room: FakeRoom
}

function makePlugin(peers: PeerConfig[] = []): BzSyncPlugin {
  const plugin = new BzSyncPlugin({} as never, { id: 'bz-sync', version: '0.1.0' } as never)
  plugin.settings = { ...defaultSettings(), p2pAutoReconnect: true, p2pRelayUrls: [], peers }
  plugin.state = emptyState('local-a')
  plugin.t = createT('zh')
  return plugin
}

function stubTrystero(
  plugin: BzSyncPlugin,
  peersFor: (roomId: string) => Record<string, unknown> = () => ({ 'fixed-peer': {} }),
): JoinRecord[] {
  const joins: JoinRecord[] = []
  const join: JoinRoomFn = (config, roomId) => {
    const room = new FakeRoom()
    room.joinConfig = config
    room.joinedRoomId = roomId
    room.peers = peersFor(roomId)
    joins.push({ roomId, config, room })
    return room as never
  }
  ;(plugin as unknown as { loadTrystero: () => Promise<JoinRoomFn> }).loadTrystero = async () => join
  return joins
}

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef'

describe('main p2p lifecycle', () => {
  it('auto-reconnects to the persistent room for one paired p2p peer on a fresh instance', async () => {
    const remote: PeerConfig = {
      id: 'remote-b',
      name: 'cloud-vps',
      address: 'p2p:remote-b',
      token: TOKEN,
      platform: 'desktop',
      hasServer: true,
      autoSync: true,
      transport: 'p2p',
    }
    const plugin = makePlugin([remote])
    const joins = stubTrystero(plugin)

    await (plugin as unknown as { autoStartP2P: () => Promise<void> }).autoStartP2P()

    expect(joins).toHaveLength(1)
    expect(joins[0]?.roomId).toBe(p2pPairRoomId('local-a', 'remote-b', TOKEN))
    const relay = joins[0]?.config.relayConfig as { urls?: string[]; password?: string } | undefined
    expect(relay?.urls).toEqual(['wss://broker.emqx.io:8084/mqtt'])
    const state = plugin.p2pState()
    expect(state.role).toBe('host')
    expect(state.connected).toBe(true)
    expect(state.peers).toEqual(['fixed-peer'])
    plugin.stopP2P()
  })

  it('switches from the temporary room to the persistent room after joinP2P pairs', async () => {
    vi.mocked(helloPeer).mockResolvedValue({ deviceId: 'remote-b', deviceName: 'cloud-vps', platform: 'desktop' })
    vi.mocked(pairWithPeer).mockResolvedValue({ deviceId: 'remote-b', deviceName: 'cloud-vps', token: TOKEN, platform: 'desktop' } as never)
    const plugin = makePlugin()
    const joins = stubTrystero(plugin, (roomId) =>
      roomId === p2pRoomId('482913') ? { 'temp-peer': {} } : { 'fixed-peer': {} },
    )

    await plugin.joinP2P('482913')

    expect(joins).toHaveLength(2)
    expect(joins[0]?.roomId).toBe(p2pRoomId('482913'))
    expect(joins[0]?.room.leaveCalls).toBe(1)
    expect(joins[1]?.roomId).toBe(p2pPairRoomId('local-a', 'remote-b', TOKEN))
    expect((joins[1]?.config as { password?: string }).password).toBe(p2pPairPassword(TOKEN))
    const state = plugin.p2pState()
    expect(state.role).toBe('host')
    expect(state.connected).toBe(true)
    expect(state.peers).toEqual(['fixed-peer'])
    const peer = plugin.settings.peers[0]
    expect(peer?.address).toBe('p2p:remote-b')
    expect(peer?.transport).toBe('p2p')
    expect(peer?.token).toBe(TOKEN)
    expect(vi.mocked(helloPeer).mock.calls[0]?.[0].address).toBe('p2p:temp-peer')
    expect(vi.mocked(pairWithPeer).mock.calls[0]?.[0].address).toBe('p2p:remote-b')
    plugin.stopP2P()
  })

  it('host switches to the persistent room after its paired client leaves the temporary room', async () => {
    const plugin = makePlugin()
    const joins = stubTrystero(plugin, () => (joins.length === 0 ? {} : { 'fixed-peer': {} }))
    const savedSnapshots: Array<{ settings?: { peers?: PeerConfig[] } }> = []
    const saveData = vi.spyOn(plugin, 'saveData').mockImplementation(async (data) => {
      savedSnapshots.push(JSON.parse(JSON.stringify(data)) as { settings?: { peers?: PeerConfig[] } })
    })

    await plugin.startP2PHost()
    const tempRoom = joins[0]?.room
    expect(tempRoom).toBeDefined()
    const deps = (plugin as unknown as {
      syncApiDeps: () => {
        pair: (info: { deviceId: string; deviceName: string; platform: 'desktop' | 'mobile' }) => Promise<{ token: string; peerId: string }>
      }
    }).syncApiDeps()
    const paired = await deps.pair({ deviceId: 'remote-b', deviceName: 'cloud-vps', platform: 'desktop' })

    const savedAfterPair = savedSnapshots.at(-1)
    expect(savedAfterPair?.settings?.peers?.find((peer) => peer.id === 'remote-b')?.address).toBe('p2p:remote-b')

    tempRoom?.peerJoin?.('temp-peer')
    tempRoom?.peerLeave?.('temp-peer')
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(joins).toHaveLength(2)
    expect(joins[0]?.room.leaveCalls).toBe(1)
    expect(joins[1]?.roomId).toBe(p2pPairRoomId('local-a', 'remote-b', paired.token))
    const state = plugin.p2pState()
    expect(state.role).toBe('host')
    expect(state.connected).toBe(true)
    expect(state.peers).toEqual(['fixed-peer'])
    saveData.mockRestore()
    plugin.stopP2P()
  })
})

void p2pRoomId
void p2pPassword
void p2pPairPassword