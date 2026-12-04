import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import { toBase64 } from '../src/core/bytes'
import type { Manifest } from '../src/core/types'
import { handleApiRequest, type ApiContext, type ApiDeps } from '../src/platform/api'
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
  return {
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
})
