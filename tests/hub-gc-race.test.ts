import { randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

const gcGate = vi.hoisted(() => ({
  active: false,
  blobId: '',
  reached: [] as Array<() => void>,
  release: null as Promise<void> | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: async (target: unknown, options?: unknown) => {
      const text = String(target)
      if (gcGate.active && gcGate.blobId && text.includes(gcGate.blobId) && text.includes(`${path.sep}blobs${path.sep}`)) {
        gcGate.active = false
        for (const reached of gcGate.reached.splice(0)) reached()
        if (gcGate.release) await gcGate.release
      }
      return (actual.rm as (target: unknown, options?: unknown) => Promise<void>)(target, options)
    },
  }
})

import { HubStore } from '../hub/src/store'
import { startHubServer, type HubServer } from '../hub/src/server'

const ADMIN = 'GC-race-admin-token-0123456789-abcdefghij'
const running: HubServer[] = []
const dirs: string[] = []

afterEach(async () => {
  gcGate.active = false
  gcGate.release = null
  gcGate.reached.length = 0
  for (const hub of running.splice(0)) await hub.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

interface Ctx {
  hub: HubServer
  store: HubStore
  vaultId: string
  token: string
  blobId: string
  blobFile: string
  dataDir: string
  clock: { t: number }
}
async function setupBlob(): Promise<Ctx> {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-gc-race-'))
  dirs.push(dataDir)
  const clock = { t: 1_800_000_000_000 }
  const hub = await startHubServer({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    now: () => clock.t,
    sweepIntervalMs: 0,
  })
  running.push(hub)
  const vaultId = randomBytes(16).toString('base64url')
  const created = await fetch(`${hub.baseUrl}/bz/v1/admin/vaults`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ vaultId, device: { deviceId: 'owner', platform: 'desktop' } }),
  })
  expect(created.status).toBe(201)
  const token = ((await created.json()) as { deviceToken: string }).deviceToken
  const bytes = randomBytes(256)
  const blobId = (await import('node:crypto')).createHash('sha256').update(bytes).digest('base64url')
  const begin = await fetch(`${hub.baseUrl}/bz/v1/blobs/${blobId}/uploads`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ size: bytes.length }),
  })
  expect(begin.status).toBe(201)
  const uploadId = ((await begin.json()) as { uploadId: string }).uploadId
  const done = await fetch(`${hub.baseUrl}/bz/v1/blobs/${blobId}/uploads/${uploadId}`, {
    method: 'PATCH',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'upload-offset': '0',
      'upload-complete': '1',
    },
    body: bytes as unknown as BodyInit,
  })
  expect(done.status).toBe(200)
  const blobFile = path.join(dataDir, 'vaults', vaultId, 'blobs', blobId.slice(0, 2), blobId)
  return { hub, store: hub.store, vaultId, token, blobId, blobFile, dataDir, clock }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await fsp.stat(file)
    return true
  } catch {
    return false
  }
}

function armGate(blobId: string): { reached: Promise<void>; release: () => void } {
  gcGate.active = true
  gcGate.blobId = blobId
  let release!: () => void
  gcGate.release = new Promise<void>((resolve) => {
    release = resolve
  })
  let reachedResolve!: () => void
  const reached = new Promise<void>((resolve) => {
    reachedResolve = resolve
  })
  gcGate.reached.push(reachedResolve)
  return { reached, release }
}

describe('H2 review: GC vs upload/reference races', () => {
  it('GC-first interleaving: while GC is deleting the file, a concurrent beginUpload must not return exists if the file ends up gone', async () => {
    const ctx = await setupBlob()
    const now = ctx.clock.t + 24 * 60 * 60 * 1000 + 1
    const gate = armGate(ctx.blobId)
    const gcPromise = ctx.store.gcBlobs(ctx.vaultId, { now })
    await gate.reached
    // GC has decided to delete and is at the final-file rm. A client uploads the same content concurrently.
    const beginPromise = ctx.store.beginUpload(ctx.vaultId, 'owner', ctx.blobId, 256, now)
    await new Promise((resolve) => setTimeout(resolve, 20))
    gate.release()
    const [, beginResult] = await Promise.all([gcPromise, beginPromise])
    const exists = await fileExists(ctx.blobFile)
    const vault = ctx.store.getVault(ctx.vaultId)!
    if (beginResult.kind === 'exists') {
      // Never: "exists" returned while the final file is deleted / metadata is gone.
      expect(exists).toBe(true)
      expect(vault.blobs?.[ctx.blobId]).toBeDefined()
    } else if (beginResult.kind === 'created' || beginResult.kind === 'resume') {
      // GC finished first; the client must start a real upload session (offset 0, not exists).
      expect(exists).toBe(false)
      expect(vault.blobs?.[ctx.blobId]).toBeUndefined()
      expect(beginResult.offset).toBe(0)
    } else {
      throw new Error(`unexpected begin result: ${beginResult.kind}`)
    }
  })

  it('GC-first interleaving: a concurrent setBlobRefs must either protect the blob or fail if GC already deleted it — never succeed on a deleted blob', async () => {
    const ctx = await setupBlob()
    const now = ctx.clock.t + 24 * 60 * 60 * 1000 + 1
    const gate = armGate(ctx.blobId)
    const gcPromise = ctx.store.gcBlobs(ctx.vaultId, { now })
    await gate.reached
    const refPromise = ctx.store
      .setBlobRefs(ctx.vaultId, ctx.blobId, ['history:test:1'])
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ ok: false as const, error }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    gate.release()
    const [, refResult] = await Promise.all([gcPromise, refPromise])
    const exists = await fileExists(ctx.blobFile)
    const vault = ctx.store.getVault(ctx.vaultId)!
    const hasRef = (vault.blobRefs?.[ctx.blobId] ?? []).includes('history:test:1')
    if (refResult.ok) {
      expect(exists).toBe(true)
      expect(vault.blobs?.[ctx.blobId]).toBeDefined()
      expect(hasRef).toBe(true)
    } else {
      expect(exists).toBe(false)
      expect(hasRef).toBe(false)
    }
  })

  it('after an exists answer for an old unreferenced blob, GC must not delete it out from under that answer (grace is refreshed)', async () => {
    const ctx = await setupBlob()
    const now = ctx.clock.t + 24 * 60 * 60 * 1000 + 1
    const begin = await ctx.store.beginUpload(ctx.vaultId, 'owner', ctx.blobId, 256, now)
    expect(begin.kind).toBe('exists')
    const gc = await ctx.store.gcBlobs(ctx.vaultId, { now })
    expect(gc.deleted).toEqual([])
    expect(await fileExists(ctx.blobFile)).toBe(true)
    expect(ctx.store.getVault(ctx.vaultId)?.blobs?.[ctx.blobId]).toBeDefined()
  })

  it('if final-file deletion fails, metadata is kept and the blob is not reported deleted', async () => {
    const ctx = await setupBlob()
    const now = ctx.clock.t + 24 * 60 * 60 * 1000 + 1
    const realRm = fsp.rm
    let failedOnce = false
    const spy = vi.spyOn(fsp, 'rm').mockImplementation((async (target: unknown, options?: unknown) => {
      if (!failedOnce && String(target) === ctx.blobFile) {
        failedOnce = true
        throw new Error('simulated rm failure')
      }
      return (realRm as (target: unknown, options?: unknown) => Promise<void>)(target, options)
    }) as typeof fsp.rm)
    try {
      const gc = await ctx.store.gcBlobs(ctx.vaultId, { now })
      expect(gc.deleted).toEqual([])
      expect(await fileExists(ctx.blobFile)).toBe(true)
      expect(ctx.store.getVault(ctx.vaultId)?.blobs?.[ctx.blobId]).toBeDefined()
    } finally {
      spy.mockRestore()
    }
  })
})
