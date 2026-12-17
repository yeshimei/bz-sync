import { describe, expect, it } from 'vitest'

import { discoveryBroadcastTargets, prefixFromNetmask, subnetBroadcastAddress } from '../src/core/broadcast'
import {
  DISCOVERY_TTL_MS,
  DiscoveryRegistry,
  MAX_DISCOVERY_PACKET_BYTES,
  parseDiscoveryPacket,
  type DiscoveredPeer,
} from '../src/core/discovery-registry'
import { startDiscovery } from '../src/platform/discovery'

describe('S7 subnet broadcast pure functions', () => {
  it('/24 and /16 broadcast addresses', () => {
    expect(subnetBroadcastAddress('192.168.1.42', '255.255.255.0')).toBe('192.168.1.255')
    expect(subnetBroadcastAddress('192.168.1.42', 24)).toBe('192.168.1.255')
    expect(subnetBroadcastAddress('192.168.1.42', '/24')).toBe('192.168.1.255')
    expect(subnetBroadcastAddress('172.16.5.9', '255.255.0.0')).toBe('172.16.255.255')
    expect(subnetBroadcastAddress('172.16.5.9', 16)).toBe('172.16.255.255')
  })

  it('/31 point-to-point broadcast targets the peer address for both ends; /32 host route broadcast is itself', () => {
    expect(subnetBroadcastAddress('192.168.1.2', 31)).toBe('192.168.1.3')
    expect(subnetBroadcastAddress('192.168.1.3', '/31')).toBe('192.168.1.2')
    expect(subnetBroadcastAddress('10.2.3.4', 32)).toBe('10.2.3.4')
    expect(subnetBroadcastAddress('10.2.3.4', '255.255.255.255')).toBe('10.2.3.4')
  })

  it('rejects invalid addresses and masks (/0, >32, non-contiguous, malformed)', () => {
    expect(prefixFromNetmask('255.0.255.0')).toBeNull()
    expect(prefixFromNetmask('0.0.0.0')).toBeNull()
    expect(prefixFromNetmask(33)).toBeNull()
    expect(prefixFromNetmask(-1)).toBeNull()
    expect(prefixFromNetmask('abc')).toBeNull()
    expect(prefixFromNetmask(0)).toBeNull()
    for (const mask of [0, 33, '255.0.255.0', '0.0.0.0', 'abc', '']) {
      expect(subnetBroadcastAddress('192.168.1.2', mask), String(mask)).toBeNull()
    }
    expect(subnetBroadcastAddress('999.1.1.1', 24)).toBeNull()
    expect(subnetBroadcastAddress('192.168.1', 24)).toBeNull()
  })

  it('announce target set keeps global + loopback and adds each usable interface subnet broadcast once', () => {
    const targets = discoveryBroadcastTargets({
      WiFi: [
        { address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false },
        { address: 'fe80::1', netmask: 'ffff::', family: 'IPv6', internal: false },
        { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true },
      ],
      Ethernet: [
        { address: '10.0.5.9', netmask: '255.255.0.0', family: 'IPv4', internal: false },
        { address: '10.0.5.9', netmask: '255.255.0.0', family: 'IPv4', internal: false },
      ],
      Broken: [{ address: 'not-ip', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    })
    expect(targets.slice(0, 2)).toEqual(['255.255.255.255', '127.0.0.1'])
    expect(targets).toContain('192.168.1.255')
    expect(targets).toContain('10.0.255.255')
    expect(targets.filter((item) => item === '192.168.1.255')).toHaveLength(1)
    expect(discoveryBroadcastTargets(undefined)).toEqual(['255.255.255.255', '127.0.0.1'])
  })
})

describe('S7 discovery parsing and registry', () => {
  const valid = JSON.stringify({ v: 1, t: 'bz-sync', id: 'other', name: 'Other', port: 8747, platform: 'desktop' })

  it('parses a valid packet and rejects wrong version/type/oversize/self/out-of-range port/platform', () => {
    expect(parseDiscoveryPacket(valid)).toEqual({
      deviceId: 'other',
      deviceName: 'Other',
      port: 8747,
      platform: 'desktop',
    })
    expect(parseDiscoveryPacket(valid, 'other')).toBeNull()
    expect(parseDiscoveryPacket(valid, 'self')).not.toBeNull()
    const bad: Array<Record<string, unknown>> = [
      { v: 2, t: 'bz-sync', id: 'o', name: 'O', port: 8747, platform: 'desktop' },
      { v: 1, t: 'other', id: 'o', name: 'O', port: 8747, platform: 'desktop' },
      { v: 1, t: 'bz-sync', id: '', name: 'O', port: 8747, platform: 'desktop' },
      { v: 1, t: 'bz-sync', id: 'o', name: '', port: 8747, platform: 'desktop' },
      { v: 1, t: 'bz-sync', id: 'o', name: 'O', port: 0, platform: 'desktop' },
      { v: 1, t: 'bz-sync', id: 'o', name: 'O', port: 65536, platform: 'desktop' },
      { v: 1, t: 'bz-sync', id: 'o', name: 'O', port: 8747.5, platform: 'desktop' },
      { v: 1, t: 'bz-sync', id: 'o', name: 'O', port: '8747', platform: 'desktop' },
      { v: 1, t: 'bz-sync', id: 'o', name: 'O', port: 8747, platform: 'windows' },
    ]
    for (const packet of bad) expect(parseDiscoveryPacket(JSON.stringify(packet)), JSON.stringify(packet)).toBeNull()
    expect(parseDiscoveryPacket('x'.repeat(MAX_DISCOVERY_PACKET_BYTES + 1))).toBeNull()
    expect(parseDiscoveryPacket('not json')).toBeNull()
  })

  it('dedupes by deviceId and expires peers after 30s unseen', () => {
    const registry = new DiscoveryRegistry('self')
    const peer = (deviceId: string, lastSeenAt: number, address = '192.168.1.5:8747'): DiscoveredPeer => ({
      deviceId,
      deviceName: `Name-${deviceId}`,
      address,
      port: 8747,
      platform: 'desktop',
      lastSeenAt,
    })
    registry.add(peer('a', 1_000))
    registry.add(peer('a', 2_000, '192.168.1.6:8747'))
    registry.add(peer('b', 1_500))
    registry.add(peer('self', 2_000))
    expect(registry.list(2_000).map((item) => item.deviceId).sort()).toEqual(['a', 'b'])
    expect(registry.list(2_000).find((item) => item.deviceId === 'a')?.address).toBe('192.168.1.6:8747')
    expect(registry.list(3_000).map((item) => item.deviceId).sort()).toEqual(['a', 'b'])
    expect(registry.list(2_000 + DISCOVERY_TTL_MS).map((item) => item.deviceId)).toEqual(['a'])
    expect(registry.list(2_000 + DISCOVERY_TTL_MS + 1)).toEqual([])
  })

  it('L2: close before bind callback does not leak the announce timer/sends; async send errors are logged by code only', () => {
    let binds: Array<() => void> = []
    const sends: string[] = []
    let closes = 0
    const socket = {
      on: () => undefined,
      bind: (_port: number, cb: () => void) => {
        binds.push(cb)
      },
      setBroadcast: () => undefined,
      send: (_buf: Uint8Array, _off: number, _len: number, _port: number, address: string) => {
        sends.push(address)
      },
      close: () => {
        closes += 1
      },
    }
    const handle = startDiscovery({
      dgram: { createSocket: () => socket },
      deviceId: 'me',
      deviceName: 'Me',
      platform: 'desktop',
      serverPort: 8747,
      onPeer: () => undefined,
    })
    handle.close()
    for (const cb of binds) cb()
    expect(sends).toEqual([])
    expect(closes).toBeGreaterThanOrEqual(1)

    const logs: string[] = []
    const asyncSendCbs: Array<(error?: Error & { code?: string }) => void> = []
    const socket2 = {
      on: () => undefined,
      bind: (_port: number, cb: () => void) => cb(),
      setBroadcast: () => undefined,
      send: (_buf: Uint8Array, _off: number, _len: number, _port: number, _address: string, cb?: (error?: Error & { code?: string }) => void) => {
        if (cb) asyncSendCbs.push(cb)
      },
      close: () => undefined,
    }
    const handle2 = startDiscovery({
      dgram: { createSocket: () => socket2 },
      deviceId: 'me',
      deviceName: 'Me',
      platform: 'desktop',
      serverPort: 8747,
      onPeer: () => undefined,
      log: (message) => logs.push(message),
    })
    try {
      for (const cb of asyncSendCbs) cb({ code: 'ENETUNREACH', message: 'secret-payload-must-not-log' } as Error & { code?: string })
      expect(logs.some((line) => line.includes('ENETUNREACH'))).toBe(true)
      expect(logs.join('\n')).not.toContain('secret-payload-must-not-log')
    } finally {
      handle2.close()
    }
  })

  it('startDiscovery announces to global + loopback + subnet broadcasts and a failed send does not stop others', () => {
    const sent: string[] = []
    const binds: Array<() => void> = []
    const fakeSocket = {
      on: () => undefined,
      bind: (_port: number, cb: () => void) => {
        binds.push(cb)
      },
      setBroadcast: () => undefined,
      send: (_buf: Uint8Array, _off: number, _len: number, _port: number, address: string) => {
        if (address === '127.0.0.1') throw new Error('loopback-failed')
        sent.push(address)
      },
      close: () => undefined,
    }
    const dgram = { createSocket: () => fakeSocket }
    const handle = startDiscovery({
      dgram,
      deviceId: 'me',
      deviceName: 'Me',
      platform: 'desktop',
      serverPort: 8747,
      networkInterfaces: () => ({
        WiFi: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
      }),
      onPeer: () => undefined,
    })
    try {
      expect(binds).toHaveLength(1)
      binds[0]!()
      expect(sent).toEqual(['255.255.255.255', '192.168.1.255'])
    } finally {
      handle.close()
    }
  })
})
