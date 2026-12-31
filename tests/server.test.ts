import http from 'node:http'
import { describe, expect, it } from 'vitest'

import { keyFromToken } from '../src/core/crypto'
import { sha256 } from '../src/core/hash'
import type { CommitRequest } from '../src/core/protocol'
import type { Manifest } from '../src/core/types'
import { MemoryPort } from './helpers/memory-port'
import { pairWithPeer, PeerClient, type HttpFn } from '../src/platform/client'
import { keyIdOf, startSyncServer } from '../src/platform/server'

const httpFn: HttpFn = async (req) => {
  const res = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body })
  return { status: res.status, text: await res.text() }
}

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

describe('sync server + client', () => {
  it('pairs and syncs files encrypted end to end', async () => {
    const port = new MemoryPort({ 'notes/a.md': '# hello' })
    const peers: Record<string, { id: string; token: string }> = {}
    let code = '123456'
    const committed: CommitRequest[] = []
    const server = await startSyncServer(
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
        getPairCode: () => ({ code, expiresAt: Date.now() + 60_000 }),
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

    try {
      const paired = await pairWithPeer({
        address: `127.0.0.1:${server.port}`,
        code,
        deviceId: 'client',
        deviceName: '我的手机',
        platform: 'mobile',
        encryption: true,
        http: httpFn,
      })
      expect(paired.token).toHaveLength(64)

      const client = new PeerClient({
        address: `127.0.0.1:${server.port}`,
        token: paired.token,
        deviceId: 'client',
        deviceName: '我的手机',
        platform: 'mobile',
        encryption: true,
        http: httpFn,
      })
      const manifest = await client.state()
      expect(manifest.files['notes/a.md']).toBeTruthy()

      const downloaded = await client.download('notes/a.md')
      expect(new TextDecoder().decode(downloaded)).toBe('# hello')

      const payload = new TextEncoder().encode('from phone')
      await expect(client.lock()).resolves.toBe(true)
      await client.putFile('notes/b.md', payload)
      expect(port.text('notes/b.md')).toBe('from phone')

      await client.commit({
        peerId: 'client',
        files: { 'notes/b.md': sha256(payload) },
        data: {},
        dataDeleted: {},
      })
      expect(committed).toHaveLength(1)
      expect(committed[0]!.files['notes/b.md']).toBe(sha256(payload))
      await expect(client.unlock()).resolves.toBeUndefined()

      // 错误令牌被拒
      const bad = new PeerClient({
        address: `127.0.0.1:${server.port}`,
        token: 'deadbeef'.repeat(8),
        deviceId: 'client',
        deviceName: 'x',
        platform: 'mobile',
        encryption: true,
        http: httpFn,
      })
      await expect(bad.state()).rejects.toThrow(/unauthorized/)
    } finally {
      server.close()
    }
  })

  it('rejects a wrong pairing code', async () => {
    const server = await startSyncServer(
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
        pairWithPeer({
          address: `127.0.0.1:${server.port}`,
          code: '000000',
          deviceId: 'c',
          deviceName: 'c',
          platform: 'mobile',
          encryption: false,
          http: httpFn,
        }),
      ).rejects.toThrow(/pair-code-wrong/)
    } finally {
      server.close()
    }
  })

  it('answers CORS preflight and lets the Obsidian page fetch hello for fast LAN discovery', async () => {
    const server = await startSyncServer(
      {
        http,
        deviceId: 'server-cors',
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
        getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
        pair: async () => ({ token: 'x'.repeat(64), peerId: 'p' }),
        findPeerByKey: () => null,
      },
      0,
    )
    try {
      const base = `http://127.0.0.1:${server.port}/api`
      const pre = await fetch(base, {
        method: 'OPTIONS',
        headers: {
          Origin: 'capacitor://localhost',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
        },
      })
      expect(pre.status).toBe(204)
      expect(pre.headers.get('access-control-allow-origin')).toBe('*')
      expect(pre.headers.get('access-control-allow-methods')).toContain('POST')
      expect(pre.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('content-type')

      const res = await fetch(base, {
        method: 'POST',
        headers: { Origin: 'capacitor://localhost', 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({ op: 'hello', protocol: 1 }),
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      const json = (await res.json()) as { ok?: boolean; deviceId?: string }
      expect(json.ok).toBe(true)
      expect(json.deviceId).toBe('server-cors')
    } finally {
      server.close()
    }
  })
})
