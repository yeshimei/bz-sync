import { describe, expect, it, vi } from 'vitest'

import BzSyncPlugin from '../src/main'
import { defaultSettings, normalizeSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import { createT } from '../src/i18n/strings'
import type { PeerConfig } from '../src/core/types'
import type { JoinRoomFn } from '../src/platform/p2p-link'
import { TransportSecurityError } from '../src/core/transport-security'
import { isMdnsHost } from '../src/platform/discovery-memory'
import { buildSamplePacket } from './mdns-discovery.test'
import { hubSecretKey, peerTokenKey, turnSecretKey } from '../src/core/credential-wiring'

const PEER: PeerConfig = {
  id: 'peer-1',
  name: 'phone',
  address: '192.168.1.20:8747',
  token: 'peer-secret-token',
  platform: 'mobile',
  hasServer: false,
  autoSync: true,
}

function makePlugin(app: unknown = {}): BzSyncPlugin {
  const plugin = new BzSyncPlugin(app as never, { id: 'bz-sync', version: '0.1.0' } as never)
  plugin.settings = normalizeSettings({ ...defaultSettings(), peers: [{ ...PEER }] })
  plugin.state = emptyState('local-a')
  plugin.t = createT('zh')
  return plugin
}

interface PrivatePlugin {
  guardOutboundCredential: (url: string, headers: Record<string, string | undefined>, label: string) => void
  getCredentialStore: () => { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void> }
  buildP2pLink: (roomId: string, password: string) => Promise<{ start(): void; close(): void }>
  discoveryMemory: { priorityHosts(input: string[]): string[]; preferredSegments(custom: string[]): string[]; remember(addr: string): void } | null
  transportSecurityWarnings: () => string[]
  onDiscovered: (peer: { deviceId: string; address: string; lastSeenAt: number }) => void
  startDiscovery: () => void
}

function priv(plugin: BzSyncPlugin): PrivatePlugin {
  return plugin as unknown as PrivatePlugin
}

describe('runtime credential transport guard (audit 14)', () => {
  it('blocks plaintext non-loopback http carrying a credential header and records a warning', () => {
    const plugin = makePlugin()
    const p = priv(plugin)

    expect(() =>
      p.guardOutboundCredential('http://192.168.1.20:8747/api', { authorization: 'Bearer token' }, 'hub'),
    ).toThrow(TransportSecurityError)
    expect(p.transportSecurityWarnings()).toContain('security.plaintextNonLoopback')
  })

  it('allows loopback plaintext carrying the peer token (existing test harness)', () => {
    const plugin = makePlugin()
    const p = priv(plugin)
    expect(() =>
      p.guardOutboundCredential('http://127.0.0.1:8747/api', { 'x-bz-key': 'peer-secret-token' }, 'http-post'),
    ).not.toThrow()
    expect(() => p.guardOutboundCredential('ws://127.0.0.1:8747/ws', { 'x-bz-key': 't' }, 'ws')).not.toThrow()
  })

  it('allows secure TLS transports', () => {
    const plugin = makePlugin()
    const p = priv(plugin)
    expect(() =>
      p.guardOutboundCredential('https://hub.example.com/api', { authorization: 'Bearer t' }, 'hub'),
    ).not.toThrow()
    expect(() =>
      p.guardOutboundCredential('wss://relay.example.com/mqtt', { authorization: 'Bearer t' }, 'p2p'),
    ).not.toThrow()
  })

  it('does not guard plaintext requests without credential headers', () => {
    const plugin = makePlugin()
    const p = priv(plugin)
    expect(() => p.guardOutboundCredential('http://192.168.1.20:8747/hello', {}, 'http-post')).not.toThrow()
  })
})

describe('runtime secret persistence (audit 14)', () => {
  it('saveSettings writes secrets to SecretStorage and strips plaintext from the persisted snapshot', async () => {
    const secrets = new Map<string, string>()
    const app = {
      secretStorage: {
        getSecret: async (key: string) => secrets.get(key) ?? '',
        setSecret: async (key: string, value: string) => {
          secrets.set(key, value)
        },
        clearSecret: async (key: string) => {
          secrets.delete(key)
        },
      },
    }
    const plugin = makePlugin(app)
    plugin.settings.hub = {
      hubUrl: 'https://hub.example.com',
      vaultId: 'vault',
      token: 'hub-token',
      vk: 'hub-vk',
      deviceId: 'dev-1',
      autoSync: true,
    }
    plugin.settings.turn = { urls: ['turns:turn.example.com:3478'], username: 'turn-u', credential: 'turn-c' }

    const snapshots: unknown[] = []
    const saveData = vi.spyOn(plugin, 'saveData').mockImplementation(async (data) => {
      snapshots.push(JSON.parse(JSON.stringify(data)))
    })

    await plugin.saveSettings()

    const snapshot = snapshots.at(-1) as { settings?: { peers?: Array<{ token?: string }>; hub?: { token?: string; vk?: string }; turn?: { username?: string; credential?: string } } }
    expect(snapshot.settings?.peers?.[0]?.token).toBe('')
    expect(snapshot.settings?.hub?.token).toBe('')
    expect(snapshot.settings?.hub?.vk).toBe('')
    expect(snapshot.settings?.turn?.username).toBe('')
    expect(snapshot.settings?.turn?.credential).toBe('')

    const store = priv(plugin).getCredentialStore()
    expect(await store.get(peerTokenKey('peer-1'))).toBe('peer-secret-token')
    expect(await store.get(hubSecretKey('token'))).toBe('hub-token')
    expect(await store.get(turnSecretKey('credential'))).toBe('turn-c')

    saveData.mockRestore()
  })

  it('keeps plaintext credentials when the host has no SecretStorage (graceful legacy fallback)', async () => {
    const plugin = makePlugin()
    plugin.settings.hub = {
      hubUrl: 'https://hub.example.com',
      vaultId: 'vault',
      token: 'hub-token',
      vk: 'hub-vk',
      deviceId: 'dev-1',
      autoSync: true,
    }
    const snapshots: unknown[] = []
    const saveData = vi.spyOn(plugin, 'saveData').mockImplementation(async (data) => {
      snapshots.push(JSON.parse(JSON.stringify(data)))
    })

    await plugin.saveSettings()

    const snapshot = snapshots.at(-1) as { settings?: { peers?: Array<{ token?: string }>; hub?: { token?: string } } }
    expect(snapshot.settings?.peers?.[0]?.token).toBe('peer-secret-token')
    expect(snapshot.settings?.hub?.token).toBe('hub-token')
    expect(await priv(plugin).getCredentialStore().get(hubSecretKey('token'))).toBe('hub-token')
    saveData.mockRestore()
  })
})

describe('runtime P2P relay + TURN wiring (audit 6)', () => {
  it('passes configured relay URLs and TURN credentials into the trystero room config', async () => {
    const plugin = makePlugin()
    plugin.settings.p2pRelayUrls = ['wss://relay1.example/mqtt', 'wss://relay2.example/mqtt']
    plugin.settings.turn = {
      urls: ['turns://turn.example.com:3478'],
      username: 'turn-user',
      credential: 'turn-secret',
    }

    const joins: Array<{ config: Record<string, unknown>; roomId: string }> = []
    const join: JoinRoomFn = (config, roomId) => {
      joins.push({ config, roomId })
      return {
        makeAction: () => ({ onRequest: () => () => undefined, request: async () => ({}) }),
        onPeerJoin: () => () => undefined,
        onPeerLeave: () => () => undefined,
        onError: () => () => undefined,
        getPeers: () => ({}),
        leave: () => undefined,
      } as never
    }
    ;(plugin as unknown as { loadTrystero: () => Promise<JoinRoomFn> }).loadTrystero = async () => join

    const link = await priv(plugin).buildP2pLink('room-id', 'room-password')
    link.start()

    expect(joins).toHaveLength(1)
    const relay = joins[0]?.config.relayConfig as { urls?: string[] }
    // 首候选信号 broker 单独传给 join；其余候选留给 RelayFallback 顺序回退
    expect(relay?.urls).toEqual(['wss://relay1.example/mqtt'])
    const ice = joins[0]?.config.iceServers as Array<{ urls: string | string[]; username?: string; credential?: string }>
    expect(ice.length).toBeGreaterThan(0)
    const turn = ice.find((server) => String(server.urls).includes('turn.example.com'))
    expect(turn?.username).toBe('turn-user')
    expect(turn?.credential).toBe('turn-secret')
  })
})

describe('runtime discovery memory + custom segments (audit 5)', () => {
  it('remembers a discovered LAN address and prefers it on the next probe', () => {
    const plugin = makePlugin()
    const p = priv(plugin)
    plugin.settings.discoverySegments = ['10.0.0']

    p.onDiscovered({ deviceId: 'peer-1', address: '192.168.1.30:8747', lastSeenAt: Date.now() })

    const memory = p.discoveryMemory
    expect(memory).not.toBeNull()
    expect(memory?.priorityHosts(['192.168.1.20:8747'])[0]).toBe('192.168.1.30')
    expect(memory?.preferredSegments(['10.0.0'])).toContain('10.0.0')
  })

  it('degrades gracefully when dgram is unavailable (no throw, no discovery handle)', () => {
    const plugin = makePlugin()
    ;(plugin as unknown as { server: unknown }).server = { port: 8747 }
    expect(() => priv(plugin).startDiscovery()).not.toThrow()
    expect((plugin as unknown as { discovery: unknown | null }).discovery).toBeNull()
  })

  it('recognizes .local mDNS names but treats LAN IPs as non-mDNS', () => {
    expect(isMdnsHost('bz-sync.local')).toBe(true)
    expect(isMdnsHost('bz-sync.local.')).toBe(true)
    expect(isMdnsHost('192.168.1.20')).toBe(false)
  })

  it('routes mDNS discovered address into the registry and discovery memory alongside custom segments', async () => {
    const plugin = makePlugin()
    plugin.settings.discoverySegments = ['10.0.0']
    ;(plugin as unknown as { server: unknown }).server = { port: 8747 }

    const sockets: FakeDgramSocket[] = []
    const fakeDgram = {
      createSocket: () => {
        const socket = new FakeDgramSocket()
        sockets.push(socket)
        return socket
      },
    }
    ;(plugin as unknown as { nodeBuiltin: (name: string) => unknown }).nodeBuiltin = () => fakeDgram

    priv(plugin).startDiscovery()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sockets.length).toBeGreaterThanOrEqual(1)

    // UDP 广播解析器会忽略非 JSON 报文；mDNS 解析器提取候选地址
    for (const socket of sockets) {
      socket.emit(buildSamplePacket(), { address: '192.168.1.20', port: 5353 })
    }

    const peers = plugin.discoveredPeers()
    expect(peers.some((item) => item.address === '192.168.1.20:8747')).toBe(true)
    const memory = priv(plugin).discoveryMemory
    expect(memory?.priorityHosts([])[0]).toBe('192.168.1.20')
    expect(memory?.preferredSegments(['10.0.0'])).toContain('10.0.0')
  })
})

class FakeDgramSocket {
  private handlers: Record<string, Array<(...args: unknown[]) => void>> = {}

  on(event: string, cb: (...args: unknown[]) => void): void {
    const list = this.handlers[event] ?? []
    list.push(cb)
    this.handlers[event] = list
  }

  bind(_port: number, cb?: () => void): void {
    cb?.()
  }

  addMembership(): void {
    // 组播加入由测试桩忽略
  }

  send(): void {
    // 发送由测试桩忽略
  }

  close(): void {
    // 关闭由测试桩忽略
  }

  emit(message: Uint8Array, rinfo: { address: string; port: number }): void {
    for (const cb of this.handlers.message ?? []) cb(message, rinfo)
  }
}
