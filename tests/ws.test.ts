import http from 'node:http'
import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import type { CommitRequest } from '../src/core/protocol'
import type { Manifest } from '../src/core/types'
import { MemoryPort } from './helpers/memory-port'
import { keyIdOf } from '../src/platform/server'
import { startWsServer } from '../src/platform/ws-server'
import { pairWithPeerWs, WsPeerClient } from '../src/platform/ws-client'

function manifestOf(files: Record<string, { data: string; mtime: number }>): Manifest {
  const out: Record<string, { hash: string; size: number; mtime: number }> = {}
  for (const [path, entry] of Object.entries(files)) {
    const bytes = new TextEncoder().encode(entry.data)
    out[path] = { hash: sha256(bytes), size: bytes.length, mtime: entry.mtime }
  }
  return {
    protocol: 1,
    deviceId: 'server',
    deviceName: 'server',
    platform: 'desktop',
    hasServer: true,
    rev: 1,
    files: out,
    data: {},
    dataDeleted: {},
  }
}

describe('websocket server + client', () => {
  it('pairs and syncs files over one connection', async () => {
    const port = new MemoryPort({ 'notes/a.md': '# hello' })
    const peers: Record<string, { id: string; token: string }> = {}
    const committed: CommitRequest[] = []
    const server = await startWsServer(
      {
        http,
        deviceId: 'server',
        deviceName: () => '我的电脑',
        platform: 'desktop',
        encryption: true,
        getManifest: () => manifestOf({ 'notes/a.md': { data: '# hello', mtime: 1 } }),
        readFile: (path) => port.read(path),
        writeFile: (path, bytes) => port.write(path, bytes),
        deleteFile: (path) => port.remove(path),
        getData: async () => ({}),
        putData: async () => {},
        commit: async (_peerId, req) => {
          committed.push(req)
        },
        getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
        pair: async (info) => {
          const token = 'ab'.repeat(32)
          peers[info.deviceId] = { id: info.deviceId, token }
          return { token, peerId: info.deviceId }
        },
        findPeerByKey: (key, encrypted) => {
          for (const peer of Object.values(peers)) {
            if (encrypted ? keyIdOf(peer.token) === key : peer.token === key) return peer
          }
          return null
        },
      },
      0,
    )

    const client = new WsPeerClient({
      address: `127.0.0.1:${server.port}`,
      token: '',
      deviceId: 'client',
      deviceName: '我的手机',
      platform: 'mobile',
      encryption: true,
      reconnect: false,
    })

    try {
      const paired = await pairWithPeerWs({
        address: `127.0.0.1:${server.port}`,
        code: '123456',
        deviceId: 'client',
        deviceName: '我的手机',
        platform: 'mobile',
        encryption: true,
      })
      expect(paired.token).toHaveLength(64)

      const authed = new WsPeerClient({
        address: `127.0.0.1:${server.port}`,
        token: paired.token,
        deviceId: 'client',
        deviceName: '我的手机',
        platform: 'mobile',
        encryption: true,
        reconnect: false,
      })

      try {
        const manifest = await authed.state()
        expect(manifest.files['notes/a.md']).toBeTruthy()

        const downloaded = await authed.download('notes/a.md')
        expect(new TextDecoder().decode(downloaded)).toBe('# hello')

        const payload = new TextEncoder().encode('from phone over ws')
        await expect(authed.lock()).resolves.toBe(true)
        await authed.putFile('notes/b.md', payload)
        expect(port.text('notes/b.md')).toBe('from phone over ws')

        await authed.commit({
          peerId: 'client',
          files: { 'notes/b.md': sha256(payload) },
          data: {},
          dataDeleted: {},
        })
        expect(committed).toHaveLength(1)
        expect(committed[0]!.files['notes/b.md']).toBe(sha256(payload))

        // 超过 64KB 的帧会走 64 位长度分支，必须也能过
        const big = new Uint8Array(300 * 1024)
        for (let i = 0; i < big.length; i += 1) big[i] = i % 251
        await authed.putFile('notes/big.bin', big)
        await expect(port.read('notes/big.bin')).resolves.toHaveLength(big.length)
        await authed.unlock()
      } finally {
        authed.close()
      }

      const bad = new WsPeerClient({
        address: `127.0.0.1:${server.port}`,
        token: 'deadbeef'.repeat(8),
        deviceId: 'client',
        deviceName: 'x',
        platform: 'mobile',
        encryption: true,
        reconnect: false,
        timeoutMs: 2_000,
      })
      try {
        await expect(bad.state()).rejects.toThrow(/unauthorized|closed/)
      } finally {
        bad.close()
      }
    } finally {
      client.close()
      server.close()
    }
  })

  it('rejects a wrong pairing code', async () => {
    const server = await startWsServer(
      {
        http,
        deviceId: 'server',
        deviceName: () => 'server',
        platform: 'desktop',
        encryption: false,
        getManifest: () => manifestOf({}),
        readFile: async () => new Uint8Array(),
        writeFile: async () => {},
        deleteFile: async () => {},
        getData: async () => ({}),
        putData: async () => {},
        commit: async () => {},
        getPairCode: () => ({ code: '111111', expiresAt: Date.now() + 60_000 }),
        pair: async () => ({ token: 'x'.repeat(64), peerId: 'p' }),
        findPeerByKey: () => null,
      },
      0,
    )
    try {
      await expect(
        pairWithPeerWs({
          address: `127.0.0.1:${server.port}`,
          code: '000000',
          deviceId: 'c',
          deviceName: 'c',
          platform: 'mobile',
          encryption: false,
        }),
      ).rejects.toThrow(/pair-code-wrong/)
    } finally {
      server.close()
    }
  })
})
