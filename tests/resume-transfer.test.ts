import { describe, expect, it } from 'vitest'

import { fromBase64, toBase64 } from '../src/core/bytes'
import { sha256 } from '../src/core/hash'
import { BasePeerClient, SyncHttpError, type BaseClientOptions } from '../src/platform/client'
import { DOWNLOAD_SESSION_TTL_MS } from '../src/platform/download-resume'

interface RecordedRequest {
  op: string
  path?: string
  offset?: number
  total?: number
  hash?: string
}

class FakeServer {
  files = new Map<string, Uint8Array>()
  uploads = new Map<string, { parts: Uint8Array[]; received: number; total: number; hash: string }>()
  requests: RecordedRequest[] = []
  failGetAtOffset: number | null = null
  failPutAtCount: number | null = null
  putCount = 0
  staleStatusReceived: number | null = null
}

class FakeClient extends BasePeerClient<BaseClientOptions> {
  private readonly server: FakeServer

  constructor(server: FakeServer, opts: Partial<BaseClientOptions> = {}) {
    super({
      address: '127.0.0.1:8747',
      token: 'test-token',
      deviceId: 'client',
      deviceName: '客户端',
      platform: 'desktop',
      encryption: false,
      ...opts,
    })
    this.server = server
  }

  protected async call<T>(payload: Record<string, unknown>): Promise<T> {
    const server = this.server
    const op = String(payload.op)
    const path = typeof payload.path === 'string' ? payload.path : undefined
    server.requests.push({
      op,
      path,
      offset: typeof payload.offset === 'number' ? payload.offset : undefined,
      total: typeof payload.total === 'number' ? payload.total : undefined,
      hash: typeof payload.hash === 'string' ? payload.hash : undefined,
    })
    if (op === 'file-get') {
      const offset = Number(payload.offset) || 0
      const length = Number(payload.length) || 0
      if (server.failGetAtOffset === offset) {
        server.failGetAtOffset = null
        throw new SyncHttpError('network')
      }
      const bytes = path ? server.files.get(path) : undefined
      if (!bytes) throw new SyncHttpError('http-404', 404)
      return {
        ok: true,
        data: toBase64(bytes.subarray(offset, Math.min(bytes.length, offset + length))),
        total: bytes.length,
        hash: sha256(bytes),
      } as T
    }
    if (op === 'upload-status') {
      if (server.staleStatusReceived !== null) {
        const received = server.staleStatusReceived
        server.staleStatusReceived = null
        return { ok: true, received } as T
      }
      const upload = path ? server.uploads.get(path) : undefined
      if (!upload || upload.total !== Number(payload.total) || upload.hash !== String(payload.hash)) {
        return { ok: true, received: 0 } as T
      }
      return { ok: true, received: upload.received } as T
    }
    if (op === 'file-put') {
      server.putCount += 1
      if (server.failPutAtCount === server.putCount) {
        server.failPutAtCount = null
        throw new SyncHttpError('network')
      }
      const offset = Number(payload.offset)
      const total = Number(payload.total)
      const hash = String(payload.hash)
      const data = fromBase64(String(payload.data || ''))
      let upload = path ? server.uploads.get(path) : undefined
      if (upload && (upload.total !== total || upload.hash !== hash)) {
        server.uploads.delete(path!)
        upload = undefined
      }
      const received = upload?.received ?? 0
      if (!Number.isInteger(offset) || offset !== received) {
        throw new SyncHttpError('offset-mismatch', 200, { received })
      }
      if (!upload) {
        upload = { parts: [], received: 0, total, hash }
        server.uploads.set(path!, upload)
      }
      upload.parts.push(data)
      upload.received += data.length
      if (upload.received === total) {
        const all = new Uint8Array(upload.received)
        let at = 0
        for (const part of upload.parts) {
          all.set(part, at)
          at += part.length
        }
        server.uploads.delete(path!)
        if (sha256(all) !== hash) throw new SyncHttpError('hash-mismatch')
        server.files.set(path!, all)
        return { ok: true, complete: true, hash } as T
      }
      return { ok: true, complete: false, received: upload.received } as T
    }
    throw new SyncHttpError('unknown-op')
  }
}

function sample(size: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(size)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * seed + 17) % 251
  return bytes
}

describe('download resume and idempotent upload', () => {
  it('download resumes from received offset after a middle chunk fails, same client instance', async () => {
    const server = new FakeServer()
    const bytes = sample(1024)
    const hash = sha256(bytes)
    server.files.set('notes/big.bin', bytes)
    server.failGetAtOffset = 512
    const client = new FakeClient(server, { maxChunk: 256 })

    await expect(client.download('notes/big.bin', hash)).rejects.toMatchObject({ code: 'network' })
    expect(server.requests.filter((r) => r.op === 'file-get').map((r) => r.offset)).toEqual([0, 256, 512])

    server.requests.length = 0
    const out = await client.download('notes/big.bin', hash)
    expect(server.requests.filter((r) => r.op === 'file-get')[0]).toMatchObject({ offset: 512 })
    expect(out).toEqual(bytes)
    expect(sha256(out)).toBe(hash)
  })

  it('download cache expires after 10 minutes and restarts from offset 0', async () => {
    const server = new FakeServer()
    const bytes = sample(1024, 3)
    const hash = sha256(bytes)
    server.files.set('notes/big.bin', bytes)
    server.failGetAtOffset = 512
    let now = 1_000_000
    const client = new FakeClient(server, { maxChunk: 256, now: () => now })

    await expect(client.download('notes/big.bin', hash)).rejects.toMatchObject({ code: 'network' })
    now += DOWNLOAD_SESSION_TTL_MS + 1
    server.requests.length = 0
    const out = await client.download('notes/big.bin', hash)
    const offsets = server.requests.filter((r) => r.op === 'file-get').map((r) => r.offset)
    expect(offsets[0]).toBe(0)
    expect(out).toEqual(bytes)
  })

  it('download verifies the final hash, clears bad cache, and does not cache hash-mismatch bytes', async () => {
    const server = new FakeServer()
    const bytes = sample(1024, 5)
    const hash = sha256(bytes)
    server.files.set('notes/big.bin', bytes)
    const client = new FakeClient(server, { maxChunk: 256 })
    await expect(client.download('notes/big.bin', '0'.repeat(64))).rejects.toMatchObject({ code: 'hash-mismatch' })

    server.requests.length = 0
    const out = await client.download('notes/big.bin', hash)
    expect(server.requests.filter((r) => r.op === 'file-get')[0]).toMatchObject({ offset: 0 })
    expect(sha256(out)).toBe(hash)
  })

  it('upload resumes from the server received offset on a later putFile call after a chunk failure', async () => {
    const server = new FakeServer()
    const bytes = sample(1024, 7)
    const hash = sha256(bytes)
    server.failPutAtCount = 2
    const firstClient = new FakeClient(server, { maxChunk: 256 })
    await expect(firstClient.putFile('notes/big.bin', bytes)).rejects.toMatchObject({ code: 'network' })
    expect(server.uploads.get('notes/big.bin')?.received).toBe(256)

    server.requests.length = 0
    const secondClient = new FakeClient(server, { maxChunk: 256 })
    await secondClient.putFile('notes/big.bin', bytes)
    const offsets = server.requests.filter((r) => r.op === 'file-put').map((r) => r.offset)
    expect(offsets).toEqual([256, 512, 768])
    expect(sha256(server.files.get('notes/big.bin')!)).toBe(hash)
  })

  it('upload offset-mismatch with received>0 resumes from received without corrupting bytes', async () => {
    const server = new FakeServer()
    const bytes = sample(1024, 9)
    const hash = sha256(bytes)
    server.uploads.set('notes/big.bin', { parts: [bytes.subarray(0, 256)], received: 256, total: bytes.length, hash })
    server.staleStatusReceived = 0
    const client = new FakeClient(server, { maxChunk: 256 })
    await client.putFile('notes/big.bin', bytes)
    const offsets = server.requests.filter((r) => r.op === 'file-put').map((r) => r.offset)
    expect(offsets).toEqual([0, 256, 512, 768])
    expect(server.files.get('notes/big.bin')).toEqual(bytes)
  })

  it('upload offset-mismatch with received=0 restarts from 0 when the server lost pending state', async () => {
    const server = new FakeServer()
    const bytes = sample(1024, 11)
    const hash = sha256(bytes)
    server.staleStatusReceived = 512
    const client = new FakeClient(server, { maxChunk: 256 })
    await client.putFile('notes/big.bin', bytes)
    const offsets = server.requests.filter((r) => r.op === 'file-put').map((r) => r.offset)
    expect(offsets).toEqual([512, 0, 256, 512, 768])
    expect(sha256(server.files.get('notes/big.bin')!)).toBe(hash)
  })

  it('uploads zero-byte files in one request and keeps total/hash reset semantics', async () => {
    const server = new FakeServer()
    const client = new FakeClient(server, { maxChunk: 256 })
    await client.putFile('notes/empty.md', new Uint8Array())
    expect(server.requests.filter((r) => r.op === 'file-put')).toHaveLength(1)
    expect(server.requests.find((r) => r.op === 'file-put')).toMatchObject({ offset: 0, total: 0 })
    expect(server.files.get('notes/empty.md')?.length).toBe(0)
  })
})
