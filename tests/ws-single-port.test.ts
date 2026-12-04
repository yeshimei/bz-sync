import http from 'node:http'
import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import type { Manifest } from '../src/core/types'
import { MemoryPort } from './helpers/memory-port'
import { keyIdOf, startSyncServer } from '../src/platform/server'
import { attachWsServer } from '../src/platform/ws-server'
import { pairWithPeerWs, WsPeerClient } from '../src/platform/ws-client'

const emptyManifest: Manifest = {
  protocol: 1,
  deviceId: 'server',
  deviceName: 'server',
  platform: 'desktop',
  hasServer: true,
  rev: 1,
  files: {},
  data: {},
  dataDeleted: {},
}

describe('ws attached to the http server', () => {
  it('shares one port between /api and /ws', async () => {
    const port = new MemoryPort({ 'a.md': '# a' })
    const peers: Record<string, { id: string; token: string }> = {}
    const server = await startSyncServer(
      {
        http,
        deviceId: 'server',
        deviceName: () => 'server',
        platform: 'desktop',
        encryption: false,
        getManifest: () => emptyManifest,
        readFile: (path) => port.read(path),
        writeFile: (path, bytes) => port.write(path, bytes),
        deleteFile: (path) => port.remove(path),
        getData: async () => ({}),
        putData: async () => {},
        commit: async () => {},
        getPairCode: () => ({ code: '654321', expiresAt: Date.now() + 60_000 }),
        pair: async (info) => {
          const token = 'cd'.repeat(32)
          peers[info.deviceId] = { id: info.deviceId, token }
          return { token, peerId: info.deviceId }
        },
        findPeerByKey: (key) => {
          for (const peer of Object.values(peers)) if (keyIdOf(peer.token) === key || peer.token === key) return peer
          return null
        },
        acquireLock: () => true,
        releaseLock: () => undefined,
      },
      0,
    )

    const ws = attachWsServer(
      {
        deviceId: 'server',
        deviceName: () => 'server',
        platform: 'desktop',
        encryption: false,
        getManifest: () => emptyManifest,
        readFile: (path) => port.read(path),
        writeFile: (path, bytes) => port.write(path, bytes),
        deleteFile: (path) => port.remove(path),
        getData: async () => ({}),
        putData: async () => {},
        commit: async () => {},
        getPairCode: () => ({ code: '654321', expiresAt: Date.now() + 60_000 }),
        pair: async (info) => {
          const token = 'cd'.repeat(32)
          peers[info.deviceId] = { id: info.deviceId, token }
          return { token, peerId: info.deviceId }
        },
        findPeerByKey: (key) => {
          for (const peer of Object.values(peers)) if (keyIdOf(peer.token) === key || peer.token === key) return peer
          return null
        },
      },
      server.raw,
    )

    const client = new WsPeerClient({
      address: `127.0.0.1:${server.port}`,
      token: '',
      deviceId: 'phone',
      deviceName: 'phone',
      platform: 'mobile',
      encryption: false,
      reconnect: false,
    })

    try {
      const paired = await pairWithPeerWs({
        address: `127.0.0.1:${server.port}`,
        code: '654321',
        deviceId: 'phone',
        deviceName: 'phone',
        platform: 'mobile',
        encryption: false,
      })
      const authed = new WsPeerClient({
        address: `127.0.0.1:${server.port}`,
        token: paired.token,
        deviceId: 'phone',
        deviceName: 'phone',
        platform: 'mobile',
        encryption: false,
        reconnect: false,
      })
      try {
        const data = await authed.download('a.md')
        expect(new TextDecoder().decode(data)).toBe('# a')
      } finally {
        authed.close()
      }
      expect(sha256(new TextEncoder().encode('# a'))).toHaveLength(64)
    } finally {
      client.close()
      ws.close()
      server.close()
    }
  })
})
