import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import { toBase64 } from '../src/core/bytes'
import type { Manifest } from '../src/core/types'
import { handleApiRequest, PENDING_TTL_MS, sweepApiState, type ApiContext, type ApiDeps } from '../src/platform/api'
import { SyncLock } from '../src/platform/sync-lock'
import { MemoryPort } from './helpers/memory-port'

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

function depsOf(port: MemoryPort): ApiDeps {
  const syncLock = new SyncLock()
  syncLock.acquire('phone')
  return {
    syncLock,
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
    getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
    pair: async () => ({ token: 'x'.repeat(64), peerId: 'p' }),
    findPeerByKey: () => null,
  }
}

describe('chunked upload resume', () => {
  it('reports received bytes and continues from the offset', async () => {
    const port = new MemoryPort({})
    const deps = depsOf(port)
    const ctx: ApiContext = { peerId: 'phone', pending: new Map(), locks: new Map() }
    const bytes = new Uint8Array(600 * 1024)
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251
    const hash = sha256(bytes)
    const chunk = 256 * 1024

    const first = (await handleApiRequest(deps, ctx, {
      op: 'file-put',
      path: 'big.bin',
      offset: 0,
      total: bytes.length,
      hash,
      data: toBase64(bytes.subarray(0, chunk)),
    })) as { ok: boolean; complete?: boolean; received?: number }
    expect(first.ok).toBe(true)
    expect(first.complete).toBe(false)
    expect(first.received).toBe(chunk)

    const status = (await handleApiRequest(deps, ctx, {
      op: 'upload-status',
      path: 'big.bin',
      total: bytes.length,
      hash,
    })) as { ok: boolean; received: number }
    expect(status.received).toBe(chunk)

    const second = (await handleApiRequest(deps, ctx, {
      op: 'file-put',
      path: 'big.bin',
      offset: chunk,
      total: bytes.length,
      hash,
      data: toBase64(bytes.subarray(chunk, chunk * 2)),
    })) as { ok: boolean; complete?: boolean }
    expect(second.complete).toBe(false)

    const third = (await handleApiRequest(deps, ctx, {
      op: 'file-put',
      path: 'big.bin',
      offset: chunk * 2,
      total: bytes.length,
      hash,
      data: toBase64(bytes.subarray(chunk * 2)),
    })) as { ok: boolean; complete?: boolean; hash?: string }
    expect(third.complete).toBe(true)
    expect(third.hash).toBe(hash)
    expect(sha256(await port.read('big.bin'))).toBe(hash)
  })

  it('rejects invalid totals, negative/fractional offsets, empty chunks and size overruns without changing session state or at', async () => {
    const port = new MemoryPort({})
    const deps = depsOf(port)
    const ctx: ApiContext = { peerId: 'phone', pending: new Map(), locks: new Map() }
    const bytes = new Uint8Array(10).fill(7)
    const hash = sha256(bytes)
    for (const total of [-1, 1.5, Number.NaN]) {
      const res = await handleApiRequest(deps, ctx, {
        op: 'file-put', path: 'bad.bin', offset: 0, total, hash, data: '',
      })
      expect(res, String(total)).toEqual({ ok: false, error: 'invalid-total' })
      expect(ctx.pending.size).toBe(0)
    }
    for (const offset of [-1, 0.5]) {
      const res = await handleApiRequest(deps, ctx, {
        op: 'file-put', path: 'bad.bin', offset, total: 10, hash, data: toBase64(bytes.subarray(0, 5)),
      })
      expect(res, String(offset)).toEqual({ ok: false, error: 'offset-mismatch', received: 0 })
      expect(ctx.pending.size).toBe(0)
    }
    const first = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'p.bin', offset: 0, total: 10, hash, data: toBase64(bytes.subarray(0, 5)),
    })) as { ok: boolean; received?: number }
    expect(first).toMatchObject({ ok: true, complete: false, received: 5 })
    const entry = ctx.pending.get('phone:p.bin')!
    const fixedAt = Date.now() - 1_000
    entry.at = fixedAt

    for (const offset of [-1, 5.5, 0]) {
      const res = await handleApiRequest(deps, ctx, {
        op: 'file-put', path: 'p.bin', offset, total: 10, hash, data: toBase64(bytes.subarray(5)),
      })
      expect(res, String(offset)).toEqual({ ok: false, error: 'offset-mismatch', received: 5 })
      expect(entry.at, String(offset)).toBe(fixedAt)
      expect(entry.received, String(offset)).toBe(5)
    }
    const emptyChunk = await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'p.bin', offset: 5, total: 10, hash, data: '',
    })
    expect(emptyChunk).toEqual({ ok: false, error: 'size-mismatch' })
    expect(entry.at).toBe(fixedAt)
    expect(entry.received).toBe(5)
    expect(entry.parts).toHaveLength(1)
    const overrun = await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'p.bin', offset: 5, total: 10, hash, data: toBase64(new Uint8Array(6).fill(8)),
    })
    expect(overrun).toEqual({ ok: false, error: 'size-mismatch' })
    expect(entry.at).toBe(fixedAt)
    expect(entry.received).toBe(5)
    const done = await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'p.bin', offset: 5, total: 10, hash, data: toBase64(bytes.subarray(5)),
    })
    expect(done).toMatchObject({ ok: true, complete: true, hash })
    expect(await port.read('p.bin')).toEqual(bytes)
  })

  it('rejects duplicate first/duplicate/skipped offsets with received and never appends them', async () => {
    const port = new MemoryPort({})
    const deps = depsOf(port)
    const ctx: ApiContext = { peerId: 'phone', pending: new Map(), locks: new Map() }
    const bytes = new Uint8Array(600 * 1024)
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7) % 251
    const hash = sha256(bytes)
    const chunk = 256 * 1024
    const put = (offset: number, data: Uint8Array) =>
      handleApiRequest(deps, ctx, { op: 'file-put', path: 'big.bin', offset, total: bytes.length, hash, data: toBase64(data) }) as Promise<{ ok: boolean; error?: string; received?: number; complete?: boolean }>

    const first = await put(0, bytes.subarray(0, chunk))
    expect(first).toMatchObject({ ok: true, complete: false, received: chunk })
    const beforeMismatch = ctx.pending.get('phone:big.bin')?.received
    const duplicateFirst = await put(0, bytes.subarray(0, chunk))
    expect(duplicateFirst).toEqual({ ok: false, error: 'offset-mismatch', received: chunk })
    expect(ctx.pending.get('phone:big.bin')?.received).toBe(beforeMismatch)
    const skipped = await put(chunk * 2, bytes.subarray(chunk * 2))
    expect(skipped).toEqual({ ok: false, error: 'offset-mismatch', received: chunk })
    expect(ctx.pending.get('phone:big.bin')?.received).toBe(chunk)

    const second = await put(chunk, bytes.subarray(chunk, chunk * 2))
    expect(second).toMatchObject({ ok: true, complete: false, received: chunk * 2 })
    const duplicateSecond = await put(chunk, bytes.subarray(chunk, chunk * 2))
    expect(duplicateSecond).toEqual({ ok: false, error: 'offset-mismatch', received: chunk * 2 })
    expect(ctx.pending.get('phone:big.bin')?.received).toBe(chunk * 2)
    const third = await put(chunk * 2, bytes.subarray(chunk * 2))
    expect(third).toMatchObject({ ok: true, complete: true, hash })
    expect(sha256(await port.read('big.bin'))).toBe(hash)
  })

  it('handles zero-byte files, hash mismatch cleanup without write, and >64MB rejection', async () => {
    const port = new MemoryPort({ 'keep.md': 'original' })
    let writes = 0
    const base = depsOf(port)
    const deps: ApiDeps = {
      ...base,
      writeFile: async (path, bytes) => {
        writes += 1
        await port.write(path, bytes)
      },
    }
    const ctx: ApiContext = { peerId: 'phone', pending: new Map(), locks: new Map() }
    const emptyHash = sha256(new Uint8Array())
    const empty = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'empty.md', offset: 0, total: 0, hash: emptyHash, data: '',
    })) as { ok: boolean; complete?: boolean; hash?: string }
    expect(empty).toMatchObject({ ok: true, complete: true, hash: emptyHash })
    expect((await port.read('empty.md')).length).toBe(0)
    expect(writes).toBe(1)

    const badEmpty = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'keep.md', offset: 0, total: 0, hash: '0'.repeat(64), data: '',
    })) as { ok: boolean; error?: string }
    expect(badEmpty).toEqual({ ok: false, error: 'hash-mismatch' })
    expect(port.text('keep.md')).toBe('original')
    expect(writes).toBe(1)
    expect(ctx.pending.size).toBe(0)

    // 收齐后 hash 不符：不调用 writeFile、原文件保留、会话清理
    const wrongData = new TextEncoder().encode('corrupted')
    const wrongHash = sha256(new TextEncoder().encode('expected'))
    const bad = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'keep.md', offset: 0, total: wrongData.length, hash: wrongHash, data: toBase64(wrongData),
    })) as { ok: boolean; error?: string }
    expect(bad).toEqual({ ok: false, error: 'hash-mismatch' })
    expect(writes).toBe(1)
    expect(port.text('keep.md')).toBe('original')
    expect(ctx.pending.size).toBe(0)
    const status = (await handleApiRequest(deps, ctx, {
      op: 'upload-status', path: 'keep.md', total: wrongData.length, hash: wrongHash,
    })) as { received: number }
    expect(status.received).toBe(0)

    const tooLarge = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'huge.bin', offset: 0, total: 64 * 1024 * 1024 + 1, hash: 'x', data: '',
    })) as { ok: boolean; error?: string }
    expect(tooLarge).toEqual({ ok: false, error: 'file-too-large' })
    expect(ctx.pending.size).toBe(0)
    expect(writes).toBe(1)
  })

  it('resets a session when total or whole-file hash changes, and expires pending sessions after TTL', async () => {
    const port = new MemoryPort({})
    const deps = depsOf(port)
    const ctx: ApiContext = { peerId: 'phone', pending: new Map(), locks: new Map() }
    const firstBytes = new TextEncoder().encode('abcdefghij')
    const secondBytes = new TextEncoder().encode('0123456789')
    const firstHash = sha256(firstBytes)
    const secondHash = sha256(secondBytes)
    const a = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'f.txt', offset: 0, total: 10, hash: firstHash, data: toBase64(firstBytes.subarray(0, 5)),
    })) as { ok: boolean; received?: number }
    expect(a).toMatchObject({ ok: true, complete: false, received: 5 })

    // hash 改变：upload-status 不匹配回 0，并清旧会话；offset>0 得 received 0；offset 0 重新开始
    const statusOld = (await handleApiRequest(deps, ctx, {
      op: 'upload-status', path: 'f.txt', total: 10, hash: firstHash,
    })) as { received: number }
    expect(statusOld.received).toBe(5)
    const statusNew = (await handleApiRequest(deps, ctx, {
      op: 'upload-status', path: 'f.txt', total: 10, hash: secondHash,
    })) as { received: number }
    expect(statusNew.received).toBe(0)
    const staleOffset = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'f.txt', offset: 5, total: 10, hash: secondHash, data: toBase64(secondBytes.subarray(5)),
    })) as { ok: boolean; error?: string; received?: number }
    expect(staleOffset).toEqual({ ok: false, error: 'offset-mismatch', received: 0 })
    const whole = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'f.txt', offset: 0, total: 10, hash: secondHash, data: toBase64(secondBytes),
    })) as { ok: boolean; complete?: boolean }
    expect(whole).toMatchObject({ ok: true, complete: true })
    expect(port.text('f.txt')).toBe('0123456789')

    // 同 hash 下 total 改变：重置后 offset 0 接受
    const totalA = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'g.txt', offset: 0, total: 20, hash: firstHash, data: toBase64(firstBytes),
    })) as { received?: number }
    expect(totalA.received).toBe(10)
    const short = firstBytes.subarray(0, 5)
    const shortHash = sha256(short)
    const totalStale = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'g.txt', offset: 5, total: 5, hash: shortHash, data: toBase64(short.subarray(5)),
    })) as { ok: boolean; error?: string; received?: number }
    expect(totalStale).toEqual({ ok: false, error: 'offset-mismatch', received: 0 })
    const totalReset = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'g.txt', offset: 0, total: 5, hash: shortHash, data: toBase64(short),
    })) as { ok: boolean; complete?: boolean; hash?: string }
    expect(totalReset).toMatchObject({ ok: true, complete: true, hash: shortHash })
    expect(port.text('g.txt')).toBe('abcde')

    // TTL：访问时惰性清理 + sweep 清理
    const t = (await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'ttl.txt', offset: 0, total: 10, hash: firstHash, data: toBase64(firstBytes.subarray(0, 5)),
    })) as { ok: boolean }
    expect(t.ok).toBe(true)
    const entry = ctx.pending.get('phone:ttl.txt')!
    entry.at = Date.now() - PENDING_TTL_MS - 1
    const expiredStatus = (await handleApiRequest(deps, ctx, {
      op: 'upload-status', path: 'ttl.txt', total: 10, hash: firstHash,
    })) as { received: number }
    expect(expiredStatus.received).toBe(0)
    expect(ctx.pending.has('phone:ttl.txt')).toBe(false)

    await handleApiRequest(deps, ctx, {
      op: 'file-put', path: 'sweep.txt', offset: 0, total: 10, hash: firstHash, data: toBase64(firstBytes.subarray(0, 5)),
    })
    ctx.pending.get('phone:sweep.txt')!.at = Date.now() - PENDING_TTL_MS - 1
    sweepApiState(ctx.pending, ctx.locks, Date.now())
    expect(ctx.pending.has('phone:sweep.txt')).toBe(false)
  })
})
