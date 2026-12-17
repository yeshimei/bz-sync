import http from 'node:http'
import { describe, expect, it } from 'vitest'

import { toBase64 } from '../src/core/bytes'
import { sha256 } from '../src/core/hash'
import type { Manifest } from '../src/core/types'
import { PeerClient, SyncHttpError, type HttpFn } from '../src/platform/client'
import { startSyncServer } from '../src/platform/server'
import { startWsServer } from '../src/platform/ws-server'
import { WsPeerClient } from '../src/platform/ws-client'
import { MemoryPort } from './helpers/memory-port'

const TOKEN = 'resume-test-token'
const OTHER_TOKEN = 'resume-test-token-other'
const PEER = { id: 'phone', token: TOKEN }
const OTHER_PEER = { id: 'phone-other', token: OTHER_TOKEN }

const httpFn: HttpFn = async (req) => {
  const res = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body })
  return { status: res.status, text: await res.text() }
}

function makeDeps(port: MemoryPort) {
  const manifest: Manifest = {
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
  return {
    http,
    deviceId: 'server',
    deviceName: () => 'server',
    platform: 'desktop' as const,
    encryption: false,
    getManifest: () => manifest,
    readFile: (path: string) => port.read(path),
    writeFile: (path: string, bytes: Uint8Array) => port.write(path, bytes),
    deleteFile: (path: string) => port.remove(path),
    getData: async () => ({}),
    putData: async () => {},
    commit: async () => {},
    getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
    pair: async () => ({ token: TOKEN, peerId: 'phone' }),
    findPeerByKey: (key: string) => (key === TOKEN ? PEER : key === OTHER_TOKEN ? OTHER_PEER : null),
  }
}

class RawHttpClient extends PeerClient {
  rawCall<T = Record<string, unknown>>(payload: Record<string, unknown>): Promise<T> {
    return this.call<T>(payload)
  }
}

class RawWsClient extends WsPeerClient {
  rawCall<T = Record<string, unknown>>(payload: Record<string, unknown>): Promise<T> {
    return this.call<T>(payload)
  }
}

async function rejected(promise: Promise<unknown>): Promise<SyncHttpError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(SyncHttpError)
  return error as SyncHttpError
}

describe('HTTP/WS resume transport error mapping', () => {
  it('HTTP wraps ok:false offset-mismatch with received so putFile can resume', async () => {
    const port = new MemoryPort()
    const server = await startSyncServer(makeDeps(port), 0)
    const client = new RawHttpClient({
      address: `127.0.0.1:${server.port}`,
      token: TOKEN,
      deviceId: 'phone',
      deviceName: 'phone',
      platform: 'mobile',
      encryption: false,
      http: httpFn,
      timeoutMs: 2_000,
    })
    try {
      await expect(client.rawCall({ op: 'lock' })).resolves.toEqual({ ok: true })
      const error = await rejected(
        client.rawCall({ op: 'file-put', path: 'x.md', offset: 5, total: 10, hash: 'h', data: '' }),
      )
      expect(error.code).toBe('offset-mismatch')
      expect(error.received).toBe(0)
      expect(error.data).toMatchObject({ error: 'offset-mismatch', received: 0 })
    } finally {
      server.close()
    }
  })

  it('WS rejects ok:false payloads like HTTP and keeps received / busy semantics', async () => {
    const port = new MemoryPort()
    const server = await startWsServer(makeDeps(port), 0)
    const options = {
      address: `127.0.0.1:${server.port}`,
      token: TOKEN,
      deviceId: 'phone',
      deviceName: 'phone',
      platform: 'mobile' as const,
      encryption: false,
      reconnect: false,
      timeoutMs: 2_000,
    }
    const raw = new RawWsClient(options)
    const first = new WsPeerClient(options)
    const second = new WsPeerClient({ ...options, token: OTHER_TOKEN, deviceId: 'phone-other', deviceName: 'phone-other' })
    try {
      await expect(raw.rawCall({ op: 'lock' })).resolves.toEqual({ ok: true })
      const error = await rejected(
        raw.rawCall({ op: 'file-put', path: 'x.md', offset: 5, total: 10, hash: 'h', data: '' }),
      )
      expect(error.code).toBe('offset-mismatch')
      expect(error.received).toBe(0)
      expect(error.data).toMatchObject({ error: 'offset-mismatch', received: 0 })

      await expect(first.lock()).resolves.toBe(true)
      await expect(second.lock()).resolves.toBe(false)
      await first.unlock()
    } finally {
      raw.close()
      first.close()
      second.close()
      server.close()
    }
  })

  it('a restarted HTTP server has empty pending upload state and accepts the file from offset 0', async () => {
    const port1 = new MemoryPort()
    const first = await startSyncServer(makeDeps(port1), 0)
    const bytes = new TextEncoder().encode('0123456789')
    const hash = sha256(bytes)
    const firstClient = new RawHttpClient({
      address: `127.0.0.1:${first.port}`,
      token: TOKEN,
      deviceId: 'phone',
      deviceName: 'phone',
      platform: 'mobile',
      encryption: false,
      http: httpFn,
      timeoutMs: 2_000,
    })
    try {
      await expect(firstClient.rawCall({ op: 'lock' })).resolves.toEqual({ ok: true })
      const partial = await firstClient.rawCall<{ ok: boolean; received?: number }>({
        op: 'file-put', path: 'f.txt', offset: 0, total: 10, hash, data: toBase64(bytes.subarray(0, 5)),
      })
      expect(partial).toMatchObject({ ok: true, complete: false, received: 5 })
    } finally {
      first.close()
    }

    const port2 = new MemoryPort()
    const second = await startSyncServer(makeDeps(port2), 0)
    const client = new PeerClient({
      address: `127.0.0.1:${second.port}`,
      token: TOKEN,
      deviceId: 'phone',
      deviceName: 'phone',
      platform: 'mobile',
      encryption: false,
      http: httpFn,
      timeoutMs: 2_000,
      maxChunk: 5,
    })
    try {
      await expect(client.lock()).resolves.toBe(true)
      await client.putFile('f.txt', bytes)
      expect(port2.text('f.txt')).toBe('0123456789')
    } finally {
      second.close()
    }
  })
})
