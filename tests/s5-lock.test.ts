import http from 'node:http'
import { describe, expect, it } from 'vitest'

import { toBase64 } from '../src/core/bytes'
import { sha256 } from '../src/core/hash'
import type { ApiRequest } from '../src/core/protocol'
import type { Manifest } from '../src/core/types'
import { handleApiRequest, type ApiContext, type ApiDeps } from '../src/platform/api'
import { PeerClient, type HttpFn } from '../src/platform/client'
import { startSyncServer } from '../src/platform/server'
import { SyncLock } from '../src/platform/sync-lock'
import { WsPeerClient } from '../src/platform/ws-client'
import { startWsServer } from '../src/platform/ws-server'
import { MemoryPort } from './helpers/memory-port'

const httpFn: HttpFn = async (req) => {
  const res = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body })
  return { status: res.status, text: await res.text() }
}

function makeManifest(): Manifest {
  return {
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
}

function makeDeps(port: MemoryPort) {
  const calls = { write: 0, delete: 0, putData: 0, commit: 0 }
  const deps: ApiDeps = {
    deviceId: 'server',
    deviceName: () => 'server',
    platform: 'desktop',
    encryption: false,
    getManifest: () => makeManifest(),
    readFile: (path) => port.read(path),
    writeFile: async (path, bytes) => {
      calls.write += 1
      await port.write(path, bytes)
    },
    deleteFile: async (path) => {
      calls.delete += 1
      await port.remove(path)
    },
    getData: async () => ({}),
    putData: async () => {
      calls.putData += 1
    },
    commit: async () => {
      calls.commit += 1
    },
    getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
    pair: async () => ({ token: 'x'.repeat(32), peerId: 'p1' }),
    findPeerByKey: () => null,
  }
  return { deps, calls }
}

const fiveBytes = new TextEncoder().encode('hello')
const fiveHash = sha256(fiveBytes)

function filePut(path = 'notes/new.md', data = 'hello', hash = fiveHash): ApiRequest {
  const bytes = new TextEncoder().encode(data)
  return { op: 'file-put', path, offset: 0, total: bytes.length, hash, data: toBase64(bytes) }
}

describe('SyncLock ownership and TTL', () => {
  it('only the owner can renew/release; TTL expiry frees the lock; touch renews only an unexpired owner', () => {
    const lock = new SyncLock(1_000)
    expect(lock.acquire('a', 0)).toBe(true)
    expect(lock.acquire('b', 1)).toBe(false)
    expect(lock.acquire('a', 100)).toBe(true) // owner reacquire renews to 1100
    lock.touch('b', 200) // wrong owner cannot renew
    expect(lock.acquire('b', 1_099)).toBe(false)
    lock.touch('a', 1_099) // renews to 2099
    expect(lock.acquire('b', 1_500)).toBe(false)
    lock.release('b') // wrong owner cannot release
    expect(lock.current(2_098)).toBe('a')
    expect(lock.current(2_099)).toBeNull()
    expect(lock.acquire('b', 2_099)).toBe(true)

    const expired = new SyncLock(100)
    expired.acquire('a', 0)
    expired.touch('a', 100) // expired owner must not be resurrected
    expect(expired.current(100)).toBeNull()
    expect(expired.acquire('b', 100)).toBe(true)
  })

  it('fallback ctx.locks enforces one global owner, wrong-owner release is ineffective', async () => {
    const port = new MemoryPort({ 'notes/a.md': 'original' })
    const { deps, calls } = makeDeps(port)
    const pending = new Map()
    const locks = new Map<string, number>()
    const ctx = (peerId: string): ApiContext => ({ peerId, pending, locks })
    expect(await handleApiRequest(deps, ctx('p1'), { op: 'lock' })).toEqual({ ok: true })
    expect(await handleApiRequest(deps, ctx('p2'), { op: 'lock' })).toEqual({ ok: false, error: 'busy' })
    expect(await handleApiRequest(deps, ctx('p2'), { op: 'unlock' })).toEqual({ ok: true })
    expect(await handleApiRequest(deps, ctx('p1'), { op: 'file-del', path: 'notes/a.md' })).toEqual({ ok: true })
    expect(calls.delete).toBe(1)
    expect(await handleApiRequest(deps, ctx('p1'), { op: 'unlock' })).toEqual({ ok: true })
    expect(await handleApiRequest(deps, ctx('p2'), { op: 'lock' })).toEqual({ ok: true })
  })
})

describe('API write operations require lock ownership', () => {
  it('every write op without a lock or from a wrong owner returns busy without touching data or callbacks', async () => {
    const port = new MemoryPort({ 'notes/a.md': 'original' })
    const { deps, calls } = makeDeps(port)
    const lock = new SyncLock()
    deps.syncLock = lock
    const ctx = (peerId: string): ApiContext => ({ peerId, pending: new Map(), locks: new Map() })
    const bodies: ApiRequest[] = [
      filePut(),
      { op: 'file-del', path: 'notes/a.md' },
      { op: 'data-put', collection: 'c', entries: [{ id: '1', record: { a: 1 } }] },
      { op: 'commit', peerId: 'p1', files: {}, data: {}, dataDeleted: {} },
    ]
    for (const body of bodies) {
      await expect(handleApiRequest(deps, ctx('p1'), body), `no lock ${body.op}`).resolves.toEqual({
        ok: false,
        error: 'busy',
      })
    }
    expect(calls).toEqual({ write: 0, delete: 0, putData: 0, commit: 0 })
    expect(port.text('notes/a.md')).toBe('original')
    expect(port.files.has('notes/new.md')).toBe(false)
    const busyCtx = ctx('p1')
    await expect(handleApiRequest(deps, busyCtx, filePut('notes/pending.md'))).resolves.toEqual({
      ok: false,
      error: 'busy',
    })
    expect(busyCtx.pending.size).toBe(0)

    expect(lock.acquire('p1')).toBe(true)
    const wrong = ctx('p2')
    for (const body of bodies) {
      await expect(handleApiRequest(deps, wrong, body), `wrong owner ${body.op}`).resolves.toEqual({
        ok: false,
        error: 'busy',
      })
    }
    expect(calls).toEqual({ write: 0, delete: 0, putData: 0, commit: 0 })
    expect(port.text('notes/a.md')).toBe('original')
    expect(port.files.has('notes/new.md')).toBe(false)
  })

  it('owner can complete each write op; wrong-owner unlock does not release; reads do not require the lock', async () => {
    const port = new MemoryPort({ 'notes/a.md': 'original' })
    const { deps, calls } = makeDeps(port)
    const lock = new SyncLock()
    deps.syncLock = lock
    const pending = new Map()
    const locks = new Map<string, number>()
    const ctx = (peerId: string): ApiContext => ({ peerId, pending, locks })
    expect(await handleApiRequest(deps, ctx('p1'), { op: 'lock' })).toEqual({ ok: true })
    expect(await handleApiRequest(deps, ctx('p2'), { op: 'unlock' })).toEqual({ ok: true })
    expect(lock.current()).toBe('p1')

    // 只读 op 即使锁被别的 peer 持有也可以读取
    const reader = ctx('p2')
    await expect(handleApiRequest(deps, reader, { op: 'ping' })).resolves.toMatchObject({ ok: true })
    await expect(handleApiRequest(deps, reader, { op: 'state' })).resolves.toMatchObject({ ok: true })
    await expect(handleApiRequest(deps, reader, { op: 'file-get', path: 'notes/a.md', offset: 0, length: 100 })).resolves.toMatchObject({ ok: true })
    await expect(handleApiRequest(deps, reader, { op: 'upload-status', path: 'x', total: 1, hash: 'h' })).resolves.toEqual({ ok: true, received: 0 })
    await expect(handleApiRequest(deps, reader, { op: 'data-get', collection: 'c', ids: [] })).resolves.toEqual({ ok: true, records: {} })

    const owner = ctx('p1')
    await expect(handleApiRequest(deps, owner, filePut())).resolves.toMatchObject({ ok: true, complete: true })
    expect(port.text('notes/new.md')).toBe('hello')
    await expect(handleApiRequest(deps, owner, { op: 'file-del', path: 'notes/a.md' })).resolves.toEqual({ ok: true })
    expect(port.files.has('notes/a.md')).toBe(false)
    await expect(handleApiRequest(deps, owner, { op: 'data-put', collection: 'c', entries: [{ id: '1', record: {} }] })).resolves.toEqual({ ok: true })
    await expect(handleApiRequest(deps, owner, { op: 'commit', peerId: 'p1', files: {}, data: {}, dataDeleted: {} })).resolves.toEqual({ ok: true })
    expect(calls).toEqual({ write: 1, delete: 1, putData: 1, commit: 1 })
  })

  it('maps local engine busy from write callbacks to ok:false busy instead of throwing/500', async () => {
    const { deps } = makeDeps(new MemoryPort())
    const busy = async (): Promise<never> => {
      const error = new Error('busy')
      ;(error as Error & { code?: string }).code = 'busy'
      throw error
    }
    deps.syncLock = new SyncLock()
    deps.syncLock.acquire('p1')
    deps.writeFile = busy
    deps.deleteFile = busy
    deps.putData = busy
    deps.commit = busy
    const ctx: ApiContext = { peerId: 'p1', pending: new Map(), locks: new Map() }
    await expect(handleApiRequest(deps, ctx, filePut())).resolves.toEqual({ ok: false, error: 'busy' })
    await expect(handleApiRequest(deps, ctx, { op: 'file-del', path: 'x' })).resolves.toEqual({ ok: false, error: 'busy' })
    await expect(handleApiRequest(deps, ctx, { op: 'data-put', collection: 'c', entries: [] })).resolves.toEqual({ ok: false, error: 'busy' })
    await expect(handleApiRequest(deps, ctx, { op: 'commit', peerId: 'p1', files: {}, data: {}, dataDeleted: {} })).resolves.toEqual({ ok: false, error: 'busy' })
    expect(ctx.pending.size).toBe(0)
  })

  it('expired lock denies writes until reacquired; any owner request touches and renews the TTL', async () => {
    const port = new MemoryPort({ 'notes/a.md': 'original' })
    const { deps, calls } = makeDeps(port)
    const lock = new SyncLock(200)
    deps.syncLock = lock
    const ctx = (peerId: string): ApiContext => ({ peerId, pending: new Map(), locks: new Map() })
    expect(await handleApiRequest(deps, ctx('p1'), { op: 'lock' })).toEqual({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, 120))
    // read request touches/renews the owner lock (expires 200ms from now, original expiry was 200ms from lock)
    await expect(handleApiRequest(deps, ctx('p1'), { op: 'ping' })).resolves.toMatchObject({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, 120))
    // total 240ms > original 200ms, but < renewed ~320ms
    await expect(handleApiRequest(deps, ctx('p1'), { op: 'file-del', path: 'notes/a.md' })).resolves.toEqual({ ok: true })
    expect(calls.delete).toBe(1)
    // let it expire: a new owner can lock and the old owner's write is busy
    await new Promise((resolve) => setTimeout(resolve, 260))
    await expect(handleApiRequest(deps, ctx('p2'), { op: 'lock' })).resolves.toEqual({ ok: true })
    await expect(handleApiRequest(deps, ctx('p1'), { op: 'file-del', path: 'notes/new.md' })).resolves.toEqual({
      ok: false,
      error: 'busy',
    })
    expect(calls.delete).toBe(1)
  })
})

describe('HTTP and WS share the injected SyncLock', () => {
  it('a lock held through HTTP makes a WS peer busy for lock and writes; wrong-owner unlock does not release', async () => {
    const token1 = 'token-one'
    const token2 = 'token-two'
    const port = new MemoryPort({ 'notes/a.md': 'original' })
    const base = {
      http,
      deviceId: 'server',
      deviceName: () => 'server',
      platform: 'desktop' as const,
      encryption: false,
      getManifest: () => makeManifest(),
      readFile: (path: string) => port.read(path),
      writeFile: (path: string, bytes: Uint8Array) => port.write(path, bytes),
      deleteFile: (path: string) => port.remove(path),
      getData: async () => ({}),
      putData: async () => {},
      commit: async () => {},
      getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
      pair: async () => ({ token: token1, peerId: 'p2' }),
      syncLock: new SyncLock(),
      findPeerByKey: (key: string) => {
        if (key === token1) return { id: 'p1', token: token1 }
        if (key === token2) return { id: 'p2', token: token2 }
        return null
      },
    }
    const httpServer = await startSyncServer(base, 0)
    const wsServer = await startWsServer(base, 0)
    const makeOpts = (portNum: number, token: string, deviceId: string) => ({
      address: `127.0.0.1:${portNum}`,
      token,
      deviceId,
      deviceName: deviceId,
      platform: 'mobile' as const,
      encryption: false,
      timeoutMs: 2_000,
    })
    const httpClient = new PeerClient({ ...makeOpts(httpServer.port, token1, 'p1'), http: httpFn })
    const wsClient = new WsPeerClient({ ...makeOpts(wsServer.port, token2, 'p2'), reconnect: false })
    try {
      await expect(httpClient.lock()).resolves.toBe(true)
      await expect(wsClient.lock()).resolves.toBe(false)
      await wsClient.unlock()
      await expect(wsClient.deleteFile('notes/a.md')).rejects.toMatchObject({ code: 'busy' })
      expect(port.text('notes/a.md')).toBe('original')
      await expect(httpClient.deleteFile('notes/a.md')).resolves.toBeUndefined()
      expect(port.files.has('notes/a.md')).toBe(false)
      await httpClient.unlock()
      await expect(wsClient.lock()).resolves.toBe(true)
      await wsClient.unlock()
    } finally {
      wsClient.close()
      httpServer.close()
      wsServer.close()
    }
  })
})
