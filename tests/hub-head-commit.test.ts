import { randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  hubBlobId,
  hubEntryKey,
  sealHubBlob,
  sealHubMeta,
  sealHubVaultMeta,
} from '../src/core/hub-crypto'
import { sha256 } from '../src/core/hash'
import {
  HUB_FORMAT,
  HUB_VAULT_META_KEY,
  hubFileLogicalKey,
  hubVaultMetaEntryMeta,
  type HubPutOp,
  type HubVaultMeta,
} from '../src/core/hub-protocol'
import { startHubServer, type HubLoggerEntry, type HubServer, type HubServerOptions } from '../hub/src/server'
import { applyHubCommit, COMMIT_MAX_RECORDS } from '../hub/src/commit'

const ADMIN = 'H3-admin-token-0123456789-abcdefghijkl'
const running: HubServer[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const hub of running.splice(0)) await hub.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

interface TestClock {
  ref: { t: number }
  now: () => number
  advance: (ms: number) => void
}
function makeClock(start = 1_800_000_000_000): TestClock {
  const ref = { t: start }
  return {
    ref,
    now: () => ref.t,
    advance: (ms) => {
      ref.t += ms
    },
  }
}

interface HubCtx {
  hub: HubServer
  baseUrl: string
  dataDir: string
  clock: TestClock
  logs: HubLoggerEntry[]
}
async function startHub(
  extra: Partial<HubServerOptions> = {},
  existing?: { dataDir: string; clock: TestClock },
): Promise<HubCtx> {
  let dataDir: string
  let clock: TestClock
  if (existing) {
    dataDir = existing.dataDir
    clock = existing.clock
  } else {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-h3-'))
    dirs.push(dataDir)
    clock = makeClock()
  }
  const logs: HubLoggerEntry[] = []
  const hub = await startHubServer({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    now: clock.now,
    logger: (entry) => logs.push(entry),
    sweepIntervalMs: 0,
    ...extra,
  })
  running.push(hub)
  return { hub, baseUrl: hub.baseUrl, dataDir, clock, logs }
}

interface Res {
  status: number
  headers: Headers
  json: any
  text: string
}
async function call(
  h: HubCtx,
  method: string,
  pathname: string,
  opts: { admin?: boolean; token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> } = {},
): Promise<Res> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (opts.admin) headers.authorization = `Bearer ${ADMIN}`
  else if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`
  let body: string | undefined
  if (opts.rawBody !== undefined) body = opts.rawBody
  else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body)
    headers['content-type'] ??= 'application/json'
  }
  const res = await fetch(`${h.baseUrl}${pathname}`, { method, headers, body })
  const text = await res.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, headers: res.headers, json, text }
}

async function createVault(
  h: HubCtx,
  deviceId = 'owner',
): Promise<{ vaultId: string; token: string }> {
  const vaultId = randomBytes(16).toString('base64url')
  const res = await call(h, 'POST', '/bz/v1/admin/vaults', {
    admin: true,
    body: { vaultId, device: { deviceId, platform: 'desktop' } },
  })
  expect(res.status).toBe(201)
  return { vaultId, token: res.json.deviceToken as string }
}

async function uploadBlob(h: HubCtx, token: string, bytes: Uint8Array): Promise<string> {
  const blobId = hubBlobId(bytes)
  const begin = await call(h, 'POST', `/bz/v1/blobs/${blobId}/uploads`, { token, body: { size: bytes.length } })
  expect(begin.status, begin.text).toBe(201)
  const uploadId = begin.json.uploadId as string
  const done = await fetch(`${h.baseUrl}/bz/v1/blobs/${blobId}/uploads/${uploadId}`, {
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
  return blobId
}

async function newCommitId(): Promise<string> {
  return randomBytes(16).toString('hex')
}

async function bootstrapOp(
  h: HubCtx,
  token: string,
  vk: Uint8Array,
  vaultId: string,
): Promise<HubPutOp> {
  const meta: HubVaultMeta = {
    name: 'H3 test vault',
    createdAt: 1_800_000_000_000,
    format: HUB_FORMAT,
    minClient: '0.1.0',
  }
  const sealed = await sealHubVaultMeta(vk, vaultId, meta)
  expect(sealed.blobId).toBe(hubBlobId(sealed.bytes))
  await uploadBlob(h, token, sealed.bytes)
  const metaC = await sealHubMeta(vk, {
    vaultId,
    key: HUB_VAULT_META_KEY,
    v: 1,
    meta: hubVaultMetaEntryMeta(meta, 1_800_000_000_000),
  })
  return {
    op: 'put',
    key: HUB_VAULT_META_KEY,
    expectRev: 0,
    v: 1,
    blobId: sealed.blobId,
    ctSize: sealed.bytes.length,
    metaC,
  }
}

async function filePutOp(
  h: HubCtx,
  token: string,
  vk: Uint8Array,
  vaultId: string,
  filePath: string,
  content: Uint8Array,
  expectRev: number,
  v = expectRev + 1,
  metaOverrides: { p?: string; h?: string; s?: number; m?: number } = {},
): Promise<{ op: HubPutOp; blobId: string; key: string; ctSize: number; hash: string }> {
  const sealed = await sealHubBlob(vk, vaultId, content)
  await uploadBlob(h, token, sealed.bytes)
  const key = await hubEntryKey(vk, hubFileLogicalKey(filePath))
  const hash = sha256(content)
  const metaC = await sealHubMeta(vk, {
    vaultId,
    key,
    v,
    meta: {
      k: 'f',
      p: metaOverrides.p ?? filePath,
      h: metaOverrides.h ?? hash,
      s: metaOverrides.s ?? content.length,
      m: metaOverrides.m ?? 1_800_000_000_000,
    },
  })
  return {
    op: { op: 'put', key, expectRev, v, blobId: sealed.blobId, ctSize: sealed.bytes.length, metaC },
    blobId: sealed.blobId,
    key,
    ctSize: sealed.bytes.length,
    hash,
  }
}

async function commit(
  h: HubCtx,
  token: string,
  ops: unknown[],
  commitId?: string,
): Promise<Res> {
  const id = commitId ?? (await newCommitId())
  return call(h, 'POST', '/bz/v1/commit', { token, body: { commitId: id, ops } })
}

async function head(
  h: HubCtx,
  token: string,
  query = '',
): Promise<Res> {
  return call(h, 'GET', `/bz/v1/head${query}`, { token })
}

async function initVault(
  h: HubCtx,
  token: string,
  vaultId: string,
  vk: Uint8Array,
): Promise<{ boot: HubPutOp; seq: number }> {
  const boot = await bootstrapOp(h, token, vk, vaultId)
  const res = await commit(h, token, [boot])
  expect(res.status, res.text).toBe(200)
  expect(res.json).toEqual({ ok: true, seq: 1, applied: 1 })
  return { boot, seq: 1 }
}

function blobFile(h: HubCtx, vaultId: string, blobId: string): string {
  return path.join(h.dataDir, 'vaults', vaultId, 'blobs', blobId.slice(0, 2), blobId)
}

describe('hub H3 head/commit basic', () => {
  it('creates _vaultmeta + files in the first commit, serves head/since, and advances rev/seq on update', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const a = Buffer.from('alpha')
    const b = Buffer.from('beta')
    const boot = await bootstrapOp(h, token, vk, vaultId)
    const fa = await filePutOp(h, token, vk, vaultId, 'a.md', a, 0)
    const fb = await filePutOp(h, token, vk, vaultId, 'b.md', b, 0)

    const c1 = await commit(h, token, [boot, fa.op, fb.op])
    expect(c1.status, c1.text).toBe(200)
    expect(c1.json).toEqual({ ok: true, seq: 1, applied: 3 })

    const hd = await head(h, token)
    expect(hd.status).toBe(200)
    expect(hd.json.ok).toBe(true)
    expect(hd.json.seq).toBe(1)
    expect(hd.json.hasMore).toBe(false)
    expect(hd.json.nextSince).toBe(1)
    expect(hd.json.tombstoneFloor).toBe(0)
    expect(hd.json.entries).toHaveLength(3)
    for (const e of hd.json.entries) {
      expect(e.rev).toBe(1)
      expect(e.v).toBe(1)
      expect(e.deleted).toBe(false)
      expect(typeof e.blobId).toBe('string')
      expect(e.blobId).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(typeof e.metaC).toBe('string')
      expect(typeof e.ctSize).toBe('number')
      expect(e.key).toMatch(/^_vaultmeta$|^[A-Za-z0-9_-]{22}$/)
    }
    expect(hd.json.entries.map((e: { key: string }) => e.key).sort()).toEqual(
      [HUB_VAULT_META_KEY, fa.key, fb.key].sort(),
    )
    // Head must not include plaintext path or meta.
    expect(hd.text).not.toContain('"p":"a.md"')
    expect(hd.text).not.toContain('"h":')

    h.clock.advance(1000)
    const a2 = Buffer.from('alpha v2')
    const fa2 = await filePutOp(h, token, vk, vaultId, 'a.md', a2, 1)
    const c2 = await commit(h, token, [fa2.op])
    expect(c2.status, c2.text).toBe(200)
    expect(c2.json).toEqual({ ok: true, seq: 2, applied: 1 })

    const all = await head(h, token)
    expect(all.json.seq).toBe(2)
    expect(all.json.entries).toHaveLength(3)
    const ea = all.json.entries.find((e: { key: string }) => e.key === fa.key)
    expect(ea).toMatchObject({ rev: 2, v: 2, deleted: false, blobId: fa2.blobId, ctSize: fa2.ctSize })
    const eb = all.json.entries.find((e: { key: string }) => e.key === fb.key)
    expect(eb).toMatchObject({ rev: 1, v: 1, blobId: fb.blobId })
    const meta = await call(h, 'GET', `/bz/v1/head?since=0&limit=500`, { token })
    expect(meta.json.entries.map((e: { rev: number }) => e.rev)).toEqual([1, 1, 2])

    const since1 = await head(h, token, '?since=1')
    expect(since1.json.entries).toHaveLength(1)
    expect(since1.json.entries[0]).toMatchObject({ key: fa.key, rev: 2, v: 2 })
    expect(since1.json.nextSince).toBe(2)
    expect(since1.json.hasMore).toBe(false)
    const since2 = await head(h, token, '?since=2')
    expect(since2.json.entries).toEqual([])
    expect(since2.json.nextSince).toBe(2)
    expect(since2.json.hasMore).toBe(false)

    // Device cursor/lastSeenAt updated by commit, status seq reflects commit seq, bytes include blobs.
    const st = await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(st.json.seq).toBe(2)
    const owner = st.json.devices.find((d: { deviceId: string }) => d.deviceId === 'owner')
    expect(owner.cursor).toBe(2)
    expect(owner.lastSeenAt).toBe(h.clock.now())
    expect(st.json.bytes).toBeGreaterThan(0)
  })
})

describe('hub H3 head pagination', () => {
  it('paginates by rev without splitting a commit group and walks since/hasMore/nextSince without loss or duplicates', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const boot = await bootstrapOp(h, token, vk, vaultId)
    const p0 = await filePutOp(h, token, vk, vaultId, 'p0.md', Buffer.from('p0'), 0)
    const first = await commit(h, token, [boot, p0.op])
    expect(first.status, first.text).toBe(200)
    expect(first.json.seq).toBe(1)
    let seq = 1
    for (let i = 1; i <= 5; i++) {
      const op = await filePutOp(h, token, vk, vaultId, `p${i}.md`, Buffer.from(`p${i}`), 0)
      const res = await commit(h, token, [op.op])
      expect(res.status, res.text).toBe(200)
      seq += 1
      expect(res.json.seq).toBe(seq)
    }
    const seen: string[] = []
    const revs: number[] = []
    let since = 0
    let pages = 0
    let more = true
    while (more) {
      pages += 1
      const res = await head(h, token, `?since=${since}&limit=2`)
      expect(res.status, res.text).toBe(200)
      expect(res.json.seq).toBe(seq)
      for (const entry of res.json.entries) {
        seen.push(entry.key)
        revs.push(entry.rev)
      }
      more = res.json.hasMore
      if (more) {
        expect(res.json.nextSince).toBeGreaterThan(since)
        since = res.json.nextSince
      }
    }
    expect(pages).toBeGreaterThan(1)
    expect(revs).toEqual([...revs].sort((a, b) => a - b))
    expect(new Set(seen).size).toBe(7) // _vaultmeta + p0..p5
    expect(seen).toHaveLength(7)
    expect(seen).toContain(HUB_VAULT_META_KEY)
    expect(seen).toContain(p0.key)

    // limit is a soft lower bound: one commit's rev group is returned whole even if it exceeds limit.
    const h2 = await startHub()
    const v2 = await createVault(h2)
    const vk2 = randomBytes(32)
    await initVault(h2, v2.token, v2.vaultId, vk2)
    const batch: unknown[] = []
    for (let i = 0; i < 5; i++) {
      const op = await filePutOp(h2, v2.token, vk2, v2.vaultId, `batch-${i}.md`, Buffer.from(`batch-${i}`), 0)
      batch.push(op.op)
    }
    const bcommit = await commit(h2, v2.token, batch)
    expect(bcommit.status, bcommit.text).toBe(200)
    expect(bcommit.json.seq).toBe(2)
    const page = await head(h2, v2.token, '?since=0&limit=2')
    expect(page.status, page.text).toBe(200)
    expect(page.json.entries).toHaveLength(6) // rev1 vaultmeta + all 5 rev2 entries
    expect(page.json.entries.filter((e: { rev: number }) => e.rev === 2)).toHaveLength(5)
    expect(page.json.hasMore).toBe(false)
    expect(page.json.nextSince).toBe(2)
  })

  it('rejects invalid since/limit query values and does not change cursor/lastSeenAt on GET head', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    await initVault(h, token, vaultId, vk)
    for (const q of [
      '?since=-1', '?since=abc', '?since=1.5', '?limit=0', '?limit=501', '?limit=abc', '?since=', '?limit=',
      '?since=1&since=0', '?since=0&since=0', '?limit=10&limit=20', '?limit=1&limit=1',
    ]) {
      const res = await head(h, token, q)
      expect(res.status, q).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }
    const before = await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    const b = before.json.devices.find((d: { deviceId: string }) => d.deviceId === 'owner')
    h.clock.advance(5000)
    expect((await head(h, token, '?since=0&limit=500')).status).toBe(200)
    expect((await head(h, token)).status).toBe(200)
    const after = await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    const a = after.json.devices.find((d: { deviceId: string }) => d.deviceId === 'owner')
    expect(a.cursor).toBe(b.cursor)
    expect(a.lastSeenAt).toBe(b.lastSeenAt)
  })
})

describe('hub H3 review low-item fixes', () => {
  it('rejects invalid maxCommitBodyBytes option values instead of letting NaN/Infinity bypass the commit body limit', async () => {
    for (const bad of [NaN, Infinity, -Infinity, -1, 0, 1.5]) {
      await expect(startHub({ maxCommitBodyBytes: bad }), `bad=${String(bad)}`).rejects.toThrow('bad-max-commit-body-bytes')
    }
  })

  it('keeps the commit idempotency table at <=10000 records: adding the 10001st evicts the oldest and keeps the new record', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    await initVault(h, token, vaultId, vk)
    const base = structuredClone(h.hub.store.getVault(vaultId)!) as any
    const oldestId = `cap-${'0'.repeat(20)}`
    const newId = `cap-new-${'0'.repeat(17)}1`
    base.commits = {}
    for (let i = 0; i < COMMIT_MAX_RECORDS; i++) {
      const id = `cap-${String(i).padStart(20, '0')}`
      base.commits[id] = {
        commitId: id,
        deviceId: 'owner',
        seq: 1,
        applied: 0,
        opsHash: 'a'.repeat(64),
        at: h.clock.now() - 100_000 + i,
      }
    }
    expect(Object.keys(base.commits)).toHaveLength(COMMIT_MAX_RECORDS)
    const devices = base.devices as Record<string, { deviceId: string; tokenHash: string }>
    const tokenHash = Object.values(devices).find((d) => d.deviceId === 'owner')!.tokenHash
    const applied = await applyHubCommit(base, { commitId: newId, ops: [] }, {
      now: h.clock.now(),
      tokenHash,
      statBlob: async () => null,
    })
    expect(applied).toEqual({ seq: 1, applied: 0 })
    const ids = Object.keys(base.commits)
    expect(ids.length).toBeLessThanOrEqual(COMMIT_MAX_RECORDS)
    expect(ids).toHaveLength(COMMIT_MAX_RECORDS)
    expect(base.commits[oldestId]).toBeUndefined()
    expect(base.commits[newId]).toBeDefined()
    expect(base.commits[`cap-${String(1).padStart(20, '0')}`]).toBeDefined()
  })
})

describe('hub H3 commit validation and atomicity', () => {
  it('rejects a stale batch atomically with conflicts and does not consume the commitId', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    await initVault(h, token, vaultId, vk)
    const a1 = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a v1'), 0)
    const c1 = await commit(h, token, [a1.op])
    expect(c1.status, c1.text).toBe(200)
    expect(c1.json.seq).toBe(2)

    // A stale op (expectRev 0 but a.md exists) + a valid new file in the same batch → whole batch rejected.
    const aStale = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a stale'), 0)
    const bNew = await filePutOp(h, token, vk, vaultId, 'b.md', Buffer.from('b new'), 0)
    const id = await newCommitId()
    const stale = await commit(h, token, [aStale.op, bNew.op], id)
    expect(stale.status).toBe(409)
    expect(stale.json.ok).toBe(false)
    expect(stale.json.error.code).toBe('stale')
    expect(Array.isArray(stale.json.conflicts)).toBe(true)
    expect(stale.json.conflicts).toHaveLength(1)
    expect(stale.json.conflicts[0]).toMatchObject({
      key: a1.key,
      rev: 2,
      v: 1,
      deleted: false,
      blobId: a1.blobId,
      ctSize: a1.ctSize,
    })
    let hd = await head(h, token)
    expect(hd.json.seq).toBe(2)
    expect(hd.json.entries).toHaveLength(2) // vaultmeta + a.md, no b.md, no stale overwrite
    expect(hd.json.entries.map((e: { key: string }) => e.key)).not.toContain(bNew.key)
    expect(hd.json.entries.find((e: { key: string }) => e.key === a1.key).v).toBe(1)

    // Same commitId was not recorded: corrected ops with the same id are accepted.
    const a2 = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a v2'), 2)
    const retry = await commit(h, token, [a2.op, bNew.op], id)
    expect(retry.status, retry.text).toBe(200)
    expect(retry.json).toEqual({ ok: true, seq: 3, applied: 2 })
    hd = await head(h, token)
    expect(hd.json.seq).toBe(3)
    expect(hd.json.entries).toHaveLength(3)

    // A stale op referencing an updated rev reports the current entry.
    const oldA = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a old'), 1)
    const old = await commit(h, token, [oldA.op])
    expect(old.status).toBe(409)
    expect(old.json.conflicts[0]).toMatchObject({ key: a1.key, rev: 3, v: 3, blobId: a2.blobId })

    // put with expectRev>0 but no current entry → stale with empty conflicts.
    const ghost = await filePutOp(h, token, vk, vaultId, 'ghost.md', Buffer.from('ghost'), 1)
    const ghostRes = await commit(h, token, [ghost.op])
    expect(ghostRes.status).toBe(409)
    expect(ghostRes.json.error.code).toBe('stale')
    expect(ghostRes.json.conflicts).toEqual([])
    expect((await head(h, token)).json.seq).toBe(3)
  })

  it('validates op shape, duplicate keys, unknown-key, _vaultmeta rules and first-commit bootstrap', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)

    // Before bootstrap, a file-only first commit is rejected (must create _vaultmeta first).
    const onlyFile = await filePutOp(h, token, vk, vaultId, 'x.md', Buffer.from('x'), 0)
    const noBoot = await commit(h, token, [onlyFile.op])
    expect(noBoot.status).toBe(400)
    expect(noBoot.json.error.code).toBe('bad-request')
    expect((await head(h, token)).json.seq).toBe(0)

    const boot = await bootstrapOp(h, token, vk, vaultId)
    for (const badBoot of [
      { ...boot, v: 2 },
      { ...boot, expectRev: 1, v: 2 },
      { ...boot, op: 'del' },
    ]) {
      const res = await commit(h, token, [badBoot])
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }
    expect((await head(h, token)).json.seq).toBe(0)
    // Failed attempts did not record the commit: same id can still be used for a corrected first commit.
    const first = await commit(h, token, [boot], await newCommitId())
    expect(first.status, first.text).toBe(200)
    expect(first.json).toEqual({ ok: true, seq: 1, applied: 1 })

    // After the first commit, _vaultmeta cannot be updated or deleted.
    for (const badBoot of [
      { ...boot, expectRev: 1, v: 2 },
      { op: 'del', key: HUB_VAULT_META_KEY, expectRev: 1, v: 2, metaC: boot.metaC },
    ]) {
      const res = await commit(h, token, [badBoot])
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }

    const a = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a'), 0)
    // Invalid commitIds.
    for (const id of ['', 'short', '__proto__', 'propertyIsEnumerable', 'a'.repeat(129), 'bad id with spaces']) {
      const res = await commit(h, token, [], id)
      expect(res.status, id).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }
    // ops shape errors.
    for (const ops of [
      'not-array',
      [null],
      [{ ...a.op, op: 'bogus' }],
      [{ ...a.op, key: '__proto__' }],
      [{ ...a.op, key: 'short' }],
      [{ ...a.op, key: 'constructor' }],
      [{ ...a.op, expectRev: -1, v: 0 }],
      [{ ...a.op, v: 3 }],
      [{ ...a.op, expectRev: 1.5 }],
      [{ ...a.op, ctSize: -1 }],
      [{ ...a.op, blobId: 'not-a-blob' }],
      [{ ...a.op, metaC: 'not-base64!' }],
      [a.op, a.op],
      [{ op: 'del', key: randomBytes(16).toString('base64url'), expectRev: 1, v: 2, metaC: a.op.metaC }],
      [{ ...a.op, op: 'del', expectRev: 0, v: 1 }],
    ]) {
      const res = await commit(h, token, ops as unknown[])
      expect(res.status, JSON.stringify(ops).slice(0, 120)).toBe(400)
    }
    // shape errors must not change head/seq
    expect((await head(h, token)).json.seq).toBe(1)

    // duplicate-key has its own code
    const dup = await commit(h, token, [a.op, a.op])
    expect(dup.status).toBe(400)
    expect(dup.json.error.code).toBe('conflict-key')
    // unknown-key for del on unknown
    const unknown = await commit(h, token, [
      { op: 'del', key: randomBytes(16).toString('base64url'), expectRev: 1, v: 2, metaC: a.op.metaC },
    ])
    expect(unknown.status).toBe(400)
    expect(unknown.json.error.code).toBe('unknown-key')

    // metaC too large → 413 too-large; non-M1 base64url → 400.
    const tooLongMeta = await commit(h, token, [{ ...a.op, metaC: 'A'.repeat(16 * 1024 + 4) }])
    expect(tooLongMeta.status).toBe(413)
    expect(tooLongMeta.json.error.code).toBe('too-large')
    const notM1 = await commit(h, token, [
      { ...a.op, metaC: Buffer.from('not-an-m1-envelope').toString('base64url') },
    ])
    expect(notM1.status).toBe(400)

    // missing blob → blob-missing; ctSize mismatch → blob-mismatch.
    const missingBlobId = hubBlobId(randomBytes(40))
    const missing = await commit(h, token, [{ ...a.op, blobId: missingBlobId }])
    expect(missing.status).toBe(400)
    expect(missing.json.error.code).toBe('blob-missing')
    const sizeMismatch = await commit(h, token, [{ ...a.op, ctSize: a.op.ctSize + 1 }])
    expect(sizeMismatch.status).toBe(400)
    expect(sizeMismatch.json.error.code).toBe('blob-mismatch')
    expect((await head(h, token)).json.seq).toBe(1)

    // too many ops
    const tooMany = await commit(h, token, Array.from({ length: 10001 }, () => ({})))
    expect(tooMany.status).toBe(400)
    expect(tooMany.json.error.code).toBe('too-many-ops')
    expect((await head(h, token)).json.seq).toBe(1)

    // The valid op still applies after all rejected attempts.
    const ok = await commit(h, token, [a.op])
    expect(ok.status, ok.text).toBe(200)
    expect(ok.json).toEqual({ ok: true, seq: 2, applied: 1 })
  })

  it('accepts a commit body larger than 256KiB (up to 8MiB) and rejects bodies over the 8MiB commit limit', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    await initVault(h, token, vaultId, vk)
    const real = await filePutOp(h, token, vk, vaultId, 'seed.md', Buffer.from('seed'), 0)
    const largeMeta = Buffer.concat([Buffer.from('M1'), randomBytes(10_000)]).toString('base64url')
    const ops: unknown[] = []
    for (let i = 0; i < 30; i++) {
      ops.push({
        op: 'put',
        key: randomBytes(16).toString('base64url'),
        expectRev: 0,
        v: 1,
        blobId: real.blobId,
        ctSize: real.ctSize,
        metaC: largeMeta,
      })
    }
    const body = JSON.stringify({ commitId: await newCommitId(), ops })
    expect(Buffer.byteLength(body)).toBeGreaterThan(256 * 1024)
    const res = await commit(h, token, ops)
    expect(res.status, res.text.slice(0, 200)).toBe(200)
    expect(res.json).toEqual({ ok: true, seq: 2, applied: 30 })
    expect((await head(h, token)).json.entries).toHaveLength(31)

    const huge = JSON.stringify({
      commitId: await newCommitId(),
      ops: [],
      pad: 'x'.repeat(8 * 1024 * 1024),
    })
    const over = await call(h, 'POST', '/bz/v1/commit', {
      token,
      rawBody: huge,
      headers: { 'content-type': 'application/json' },
    })
    expect(over.status).toBe(413)
    expect(over.json.error.code).toBe('too-large')
    // H1's 256KiB restriction still applies to other JSON routes.
    const enrollTooBig = await call(h, 'POST', '/bz/v1/enroll', {
      rawBody: JSON.stringify({ x: 'y'.repeat(300 * 1024) }),
      headers: { 'content-type': 'application/json' },
    })
    expect(enrollTooBig.status).toBe(413)
  })

  it('treats re-creating an existing _vaultmeta with expectRev=0 as 409 stale (concurrent bootstrap), not 400', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const { boot } = await initVault(h, token, vaultId, vk)
    const before = await head(h, token)
    expect(before.json.seq).toBe(1)
    const vmEntry = before.json.entries.find((e: { key: string }) => e.key === HUB_VAULT_META_KEY)
    // Same valid create op (expectRev=0, v=1) sent again — e.g. a concurrent bootstrap loser.
    const res = await commit(h, token, [boot])
    expect(res.status).toBe(409)
    expect(res.json.ok).toBe(false)
    expect(res.json.error.code).toBe('stale')
    expect(res.json.conflicts?.[0]).toMatchObject({
      key: HUB_VAULT_META_KEY,
      rev: 1,
      v: 1,
      deleted: false,
      blobId: vmEntry.blobId,
    })
    // Whole batch rejected; seq/head unchanged.
    const after = await head(h, token)
    expect(after.json.seq).toBe(1)
    expect(after.json.entries).toHaveLength(1)
    expect(after.json.entries[0]).toMatchObject({ key: HUB_VAULT_META_KEY, rev: 1, v: 1, blobId: vmEntry.blobId, metaC: vmEntry.metaC })
    // A later real update to _vaultmeta (expectRev>0) is still 400 bad-request, not stale.
    const update = await commit(h, token, [{ ...boot, expectRev: 1, v: 2 }])
    expect(update.status).toBe(400)
    expect(update.json.error.code).toBe('bad-request')
  })

  it('replays the first _vaultmeta commit by commitId before state rules: same id/ops → 200 seq1 applied1 after restart; different ops → 409 replay-mismatch', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const boot = await bootstrapOp(h, token, vk, vaultId)
    const id = await newCommitId()
    const first = await commit(h, token, [boot], id)
    expect(first.status, first.text).toBe(200)
    expect(first.json).toEqual({ ok: true, seq: 1, applied: 1 })

    // Response lost: same commitId + same ops is a replay, not a state-rule violation (first _vaultmeta put).
    const replay = await commit(h, token, [boot], id)
    expect(replay.status, replay.text).toBe(200)
    expect(replay.json).toEqual({ ok: true, seq: 1, applied: 1 })
    let hd = await head(h, token)
    expect(hd.json.seq).toBe(1)
    expect(hd.json.entries).toHaveLength(1)

    // Same commitId with different (structurally valid) ops → replay mismatch, before any state checks.
    const mismatch = await commit(h, token, [], id)
    expect(mismatch.status).toBe(409)
    expect(mismatch.json.error.code).toBe('commit-replay-mismatch')
    hd = await head(h, token)
    expect(hd.json.seq).toBe(1)

    // Restart: idempotency table is persisted; the first-commit replay still returns the original result.
    await h.hub.close()
    const h2 = await startHub({}, { dataDir: h.dataDir, clock: h.clock })
    const replayAfterRestart = await commit(h2, token, [boot], id)
    expect(replayAfterRestart.status, replayAfterRestart.text).toBe(200)
    expect(replayAfterRestart.json).toEqual({ ok: true, seq: 1, applied: 1 })
    const mismatchAfterRestart = await commit(h2, token, [], id)
    expect(mismatchAfterRestart.status).toBe(409)
    expect(mismatchAfterRestart.json.error.code).toBe('commit-replay-mismatch')
    hd = await head(h2, token)
    expect(hd.json.seq).toBe(1)
    expect(hd.json.entries).toHaveLength(1)
  })
})

describe('hub H3 commit idempotency, concurrency and GC refs', () => {
  it('handles empty ops as a no-op, replays identical commitIds after restart, rejects mismatches, and expires after 24h', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    // Empty ops on a fresh vault is allowed and does not create seq/vaultmeta.
    const emptyId = await newCommitId()
    const e1 = await commit(h, token, [], emptyId)
    expect(e1.status, e1.text).toBe(200)
    expect(e1.json).toEqual({ ok: true, seq: 0, applied: 0 })
    const e1again = await commit(h, token, [], emptyId)
    expect(e1again.json).toEqual({ ok: true, seq: 0, applied: 0 })
    expect((await head(h, token)).json).toEqual({
      ok: true,
      seq: 0,
      entries: [],
      hasMore: false,
      nextSince: 0,
      tombstoneFloor: 0,
    })

    await initVault(h, token, vaultId, vk)
    const a = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a v1'), 0)
    const id = await newCommitId()
    const c1 = await commit(h, token, [a.op], id)
    expect(c1.status, c1.text).toBe(200)
    expect(c1.json).toEqual({ ok: true, seq: 2, applied: 1 })
    // identical replay
    const replay = await commit(h, token, [a.op], id)
    expect(replay.status, replay.text).toBe(200)
    expect(replay.json).toEqual({ ok: true, seq: 2, applied: 1 })
    expect((await head(h, token)).json.seq).toBe(2)
    // same commitId, different ops
    const other = await filePutOp(h, token, vk, vaultId, 'b.md', Buffer.from('b'), 0)
    const mismatch = await commit(h, token, [other.op], id)
    expect(mismatch.status).toBe(409)
    expect(mismatch.json.error.code).toBe('commit-replay-mismatch')
    expect((await head(h, token)).json.seq).toBe(2)

    // Restart: same commitId+ops still returns the persisted first result.
    await h.hub.close()
    const h2 = await startHub({}, { dataDir: h.dataDir, clock: h.clock })
    const afterRestart = await commit(h2, token, [a.op], id)
    expect(afterRestart.status, afterRestart.text).toBe(200)
    expect(afterRestart.json).toEqual({ ok: true, seq: 2, applied: 1 })
    const hd = await head(h2, token)
    expect(hd.json.seq).toBe(2)
    expect(hd.json.entries).toHaveLength(2)

    // After the 24h idempotency window the record is pruned: same id/ops is treated as new and is stale now.
    h2.clock.advance(24 * 60 * 60 * 1000 + 1)
    const expiredReplay = await commit(h2, token, [a.op], id)
    expect(expiredReplay.status).toBe(409)
    expect(expiredReplay.json.error.code).toBe('stale')
    expect((await head(h2, token)).json.seq).toBe(2)
  })

  it('serializes concurrent commits: same key one wins/one stale, different keys both succeed, same commitId applied once', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    await initVault(h, token, vaultId, vk)
    const a = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a1'), 0)
    expect((await commit(h, token, [a.op])).json.seq).toBe(2)

    const a2a = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a2-first'), 2)
    const a2b = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a2-second'), 2)
    const [r1, r2] = await Promise.all([commit(h, token, [a2a.op]), commit(h, token, [a2b.op])])
    expect([r1.status, r2.status].sort()).toEqual([200, 409])
    const winner = r1.status === 200 ? r1 : r2
    const loser = r1.status === 200 ? r2 : r1
    expect(winner.json).toEqual({ ok: true, seq: 3, applied: 1 })
    expect(loser.json.error.code).toBe('stale')
    const hd3 = await head(h, token)
    expect(hd3.json.seq).toBe(3)
    const aEntry = hd3.json.entries.find((e: { key: string }) => e.key === a.key)
    expect([a2a.blobId, a2b.blobId]).toContain(aEntry.blobId)

    const b = await filePutOp(h, token, vk, vaultId, 'b.md', Buffer.from('b'), 0)
    const c = await filePutOp(h, token, vk, vaultId, 'c.md', Buffer.from('c'), 0)
    const [rb, rc] = await Promise.all([commit(h, token, [b.op]), commit(h, token, [c.op])])
    expect(rb.status, rb.text).toBe(200)
    expect(rc.status, rc.text).toBe(200)
    expect([rb.json.seq, rc.json.seq].sort((x, y) => x - y)).toEqual([4, 5])
    const hd5 = await head(h, token)
    expect(hd5.json.seq).toBe(5)
    expect(hd5.json.entries.map((e: { key: string }) => e.key)).toEqual(expect.arrayContaining([b.key, c.key]))

    // same commitId concurrently → exactly one application, both callers get the same result
    const d = await filePutOp(h, token, vk, vaultId, 'd.md', Buffer.from('d'), 0)
    const sameId = await newCommitId()
    const [rd1, rd2] = await Promise.all([commit(h, token, [d.op], sameId), commit(h, token, [d.op], sameId)])
    expect(rd1.status, rd1.text).toBe(200)
    expect(rd2.status, rd2.text).toBe(200)
    expect([rd1.json.seq, rd2.json.seq]).toEqual([6, 6])
    expect([rd1.json.applied, rd2.json.applied]).toEqual([1, 1])
    expect((await head(h, token)).json.seq).toBe(6)
  })

  it('updates blobRefs for head entries, protects referenced blobs past 24h, and leaves old blobs after deletion until GC grace', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const { boot } = await initVault(h, token, vaultId, vk)
    const a = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a v1'), 0)
    expect((await commit(h, token, [a.op])).json.seq).toBe(2)

    let vault = h.hub.store.getVault(vaultId)!
    expect(vault.blobRefs?.[boot.blobId]).toContain(`head:${HUB_VAULT_META_KEY}`)
    expect(vault.blobRefs?.[a.blobId]).toContain(`head:${a.key}`)

    // Add a non-head (history-like) ref; commit must preserve it when rebuilding head refs.
    await h.hub.store.setBlobRefs(vaultId, a.blobId, [`history:${a.key}:1`])
    h.clock.advance(60 * 60 * 1000)
    const a2 = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a v2'), 2)
    const upd = await commit(h, token, [a2.op])
    expect(upd.status, upd.text).toBe(200)
    vault = h.hub.store.getVault(vaultId)!
    expect(vault.blobRefs?.[a.blobId]).toEqual([`history:${a.key}:1`]) // head ref removed, history ref kept
    expect(vault.blobRefs?.[a2.blobId]).toContain(`head:${a.key}`)
    expect(vault.blobRefs?.[boot.blobId]).toContain(`head:${HUB_VAULT_META_KEY}`)

    // Past 24h, referenced blobs (including the history-protected old one) survive GC.
    h.clock.advance(25 * 60 * 60 * 1000)
    const sweep = await h.hub.sweepStorage()
    expect(sweep.deletedBlobs).toBe(0)
    await fsp.access(blobFile(h, vaultId, a.blobId))
    await fsp.access(blobFile(h, vaultId, a2.blobId))
    await fsp.access(blobFile(h, vaultId, boot.blobId))
    const status = await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    const expectedBytes = Object.values(vault.blobs ?? {}).reduce((sum, blob) => sum + blob.ctSize, 0)
    expect(status.json.bytes).toBe(expectedBytes) // status is all finalized blobs

    // Deletion before 24h grace: ref removed, but file remains until grace passes.
    const h2 = await startHub()
    const v2 = await createVault(h2)
    const vk2 = randomBytes(32)
    await initVault(h2, v2.token, v2.vaultId, vk2)
    const x = await filePutOp(h2, v2.token, vk2, v2.vaultId, 'x.md', Buffer.from('x'), 0)
    expect((await commit(h2, v2.token, [x.op])).json.seq).toBe(2)
    h2.clock.advance(60 * 60 * 1000)
    const delMetaC = await sealHubMeta(vk2, {
      vaultId: v2.vaultId,
      key: x.key,
      v: 3,
      meta: { k: 'f', p: 'x.md', h: sha256(new Uint8Array(0)), s: 0, m: 1_800_000_000_000, t: 1_800_000_000_000 },
    })
    const del = await commit(h2, v2.token, [{ op: 'del', key: x.key, expectRev: 2, v: 3, metaC: delMetaC }])
    expect(del.status, del.text).toBe(200)
    expect(del.json).toEqual({ ok: true, seq: 3, applied: 1 })
    let v2rec = h2.hub.store.getVault(v2.vaultId)!
    expect(v2rec.blobRefs?.[x.blobId]).toBeUndefined()
    expect(v2rec.entries?.[x.key]).toMatchObject({ rev: 3, v: 3, deleted: true, blobId: null, ctSize: 0 })
    const tomb = await head(h2, v2.token)
    const te = tomb.json.entries.find((e: { key: string }) => e.key === x.key)
    expect(te).toMatchObject({ deleted: true, blobId: null, ctSize: 0 })
    // Commit itself never deletes the blob; sweep before grace keeps it too.
    await fsp.access(blobFile(h2, v2.vaultId, x.blobId))
    expect((await h2.hub.sweepStorage()).deletedBlobs).toBe(0)
    await fsp.access(blobFile(h2, v2.vaultId, x.blobId))
    // After grace, the unreferenced old blob is GC'd; referenced _vaultmeta blob stays.
    h2.clock.advance(24 * 60 * 60 * 1000)
    const cleanup = await h2.hub.sweepStorage()
    expect(cleanup.deletedBlobs).toBe(1)
    await expect(fsp.access(blobFile(h2, v2.vaultId, x.blobId))).rejects.toThrow()
    await fsp.access(blobFile(h2, v2.vaultId, (await bootstrapBlobIdFromStore(h2, v2.vaultId))!))
    v2rec = h2.hub.store.getVault(v2.vaultId)!
    expect(v2rec.entries?.[x.key]?.deleted).toBe(true) // tombstone remains in head
  })

  async function bootstrapBlobIdFromStore(h: HubCtx, vaultId: string): Promise<string | undefined> {
    return h.hub.store.getVault(vaultId)?.entries?.[HUB_VAULT_META_KEY]?.blobId ?? undefined
  }
})

describe('hub H3 auth, cross-vault isolation and logging', () => {
  it('requires a non-revoked device token for head/commit, isolates vaults, and never logs tokens/metaC/paths/query', async () => {
    const h = await startHub()
    const a = await createVault(h, 'alice')
    const b = await createVault(h, 'bob')
    const vkA = randomBytes(32)
    const vkB = randomBytes(32)
    await initVault(h, a.token, a.vaultId, vkA)
    const fa = await filePutOp(h, a.token, vkA, a.vaultId, 'secret-note.md', Buffer.from('hello'), 0)
    expect((await commit(h, a.token, [fa.op])).status).toBe(200)
    const headA = await head(h, a.token, '?since=0&limit=500')
    expect(headA.json.entries).toHaveLength(2)

    // admin/wrong/missing token → 401
    for (const [method, pathname, body] of [
      ['GET', '/bz/v1/head?since=0', undefined],
      ['POST', '/bz/v1/commit', { commitId: await newCommitId(), ops: [] }],
    ] as const) {
      const adminCall = await call(h, method, pathname, { admin: true, body })
      expect(adminCall.status).toBe(401)
      const wrong = await call(h, method, pathname, { token: 'wrong-token', body })
      expect(wrong.status).toBe(401)
      const none = await call(h, method, pathname, body ? { body } : {})
      expect(none.status).toBe(401)
    }

    // Vault B's token is isolated: empty head, and its first commit needs its own _vaultmeta.
    expect((await head(h, b.token)).json).toMatchObject({ seq: 0, entries: [] })
    const bNoBoot = await commit(h, b.token, [fa.op])
    expect(bNoBoot.status).toBe(400)
    expect(bNoBoot.json.error.code).toBe('bad-request')
    expect((await head(h, a.token)).json.seq).toBe(2)
    const bootB = await bootstrapOp(h, b.token, vkB, b.vaultId)
    const fb = await filePutOp(h, b.token, vkB, b.vaultId, 'b-note.md', Buffer.from('b'), 0)
    const commitB = await commit(h, b.token, [bootB, fb.op])
    expect(commitB.status, commitB.text).toBe(200)
    expect(commitB.json.seq).toBe(1)
    expect((await head(h, a.token)).json.seq).toBe(2)
    expect((await head(h, a.token)).json.entries).toHaveLength(2)

    // Revoked token → 401 device-revoked on both endpoints.
    const revoked = await call(h, 'POST', `/bz/v1/admin/vaults/${a.vaultId}/devices/alice/revoke`, { admin: true })
    expect(revoked.status).toBe(200)
    const headRev = await head(h, a.token)
    expect(headRev.status).toBe(401)
    expect(headRev.json.error.code).toBe('device-revoked')
    const commitRev = await commit(h, a.token, [])
    expect(commitRev.status).toBe(401)
    expect(commitRev.json.error.code).toBe('device-revoked')

    // Logs: route templates only; no query string/token/token metaC/path.
    const logs = JSON.stringify(h.logs)
    expect(logs).toContain('GET /bz/v1/head')
    expect(logs).toContain('POST /bz/v1/commit')
    expect(logs).not.toContain(a.token)
    expect(logs).not.toContain('secret-note.md')
    expect(logs).not.toContain(fa.op.metaC.slice(0, 30))
    expect(logs).not.toContain('since=')
    expect(h.logs.every((entry) => !/metaC|token|path/i.test(JSON.stringify(entry)))).toBe(true)
  })
})

describe('H4 cursor endpoint', () => {
  async function status(h: HubCtx, vaultId: string): Promise<any> {
    const res = await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(res.status).toBe(200)
    return res.json
  }
  function cursor(h: HubCtx, token: string | undefined, body: unknown): Promise<Res> {
    return call(h, 'POST', '/bz/v1/cursor', token === undefined ? { body } : { token, body })
  }
  async function register(h: HubCtx, vaultId: string, deviceId: string): Promise<string> {
    const res = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId, platform: 'desktop' },
    })
    expect(res.status, res.text).toBe(200)
    return res.json.deviceToken as string
  }

  it('advances monotonically, is idempotent/read-only for head, validates seq/body, persists across restart', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    await initVault(h, token, vaultId, vk) // seq 1; owner cursor 1
    const reader = await register(h, vaultId, 'reader')
    let st = await status(h, vaultId)
    expect(st.seq).toBe(1)
    expect(st.devices.find((d: any) => d.deviceId === 'reader').cursor).toBe(0)
    const c1 = await cursor(h, reader, { seq: 1 })
    expect(c1.status, c1.text).toBe(200)
    expect(c1.json).toEqual({ ok: true, cursor: 1 })
    st = await status(h, vaultId)
    expect(st.devices.find((d: any) => d.deviceId === 'reader').cursor).toBe(1)
    const lastAfterC1 = st.devices.find((d: any) => d.deviceId === 'reader').lastSeenAt
    h.clock.advance(5000)
    // A lower/zero seq does not regress cursor, but refreshes lastSeenAt.
    const c0 = await cursor(h, reader, { seq: 0 })
    expect(c0.status, c0.text).toBe(200)
    expect(c0.json).toEqual({ ok: true, cursor: 1 })
    st = await status(h, vaultId)
    expect(st.devices.find((d: any) => d.deviceId === 'reader').cursor).toBe(1)
    expect(st.devices.find((d: any) => d.deviceId === 'reader').lastSeenAt).toBeGreaterThan(lastAfterC1)

    // Invalid bodies / unknown field / ahead-of-vault are all 400 bad-request and change nothing.
    const badBodies: unknown[] = [
      { seq: -1 }, { seq: 1.5 }, { seq: '1' }, {}, { seq: null }, { seq: true },
      { seq: 2 }, { seq: 1, extra: true }, [1], { seq: 1, seq2: 0 },
    ]
    for (const body of badBodies) {
      const res = await cursor(h, reader, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }
    st = await status(h, vaultId)
    expect(st.devices.find((d: any) => d.deviceId === 'reader').cursor).toBe(1)
    expect(st.seq).toBe(1)
    const hd = await head(h, reader)
    expect(hd.json.seq).toBe(1)
    expect(hd.json.entries).toHaveLength(1)

    // A commit by owner grows vault.seq and owner cursor; reader stays at 1 until it confirms 2.
    const fa = await filePutOp(h, token, vk, vaultId, 'a.md', Buffer.from('a'), 0)
    const cmp = await commit(h, token, [fa.op])
    expect(cmp.status, cmp.text).toBe(200)
    expect(cmp.json.seq).toBe(2)
    st = await status(h, vaultId)
    expect(st.devices.find((d: any) => d.deviceId === 'owner').cursor).toBe(2)
    expect(st.devices.find((d: any) => d.deviceId === 'reader').cursor).toBe(1)
    const c2 = await cursor(h, reader, { seq: 2 })
    expect(c2.status, c2.text).toBe(200)
    expect(c2.json).toEqual({ ok: true, cursor: 2 })
    const c1again = await cursor(h, reader, { seq: 1 })
    expect(c1again.json).toEqual({ ok: true, cursor: 2 })
    const seqAfter = (await head(h, reader)).json.seq
    expect(seqAfter).toBe(2)

    // Restart: cursor persists; the same seq remains idempotent.
    await h.hub.close()
    const h2 = await startHub({}, { dataDir: h.dataDir, clock: h.clock })
    st = await status(h2, vaultId)
    expect(st.devices.find((d: any) => d.deviceId === 'reader').cursor).toBe(2)
    const replay = await cursor(h2, reader, { seq: 2 })
    expect(replay.status, replay.text).toBe(200)
    expect(replay.json).toEqual({ ok: true, cursor: 2 })
    expect((await head(h2, reader)).json.seq).toBe(2)
  })

  it('authenticates/isolates devices and serializes cursor with commits/other cursors (no regression)', async () => {
    const h = await startHub()
    const v1 = await createVault(h, 'owner1')
    const vk = randomBytes(32)
    await initVault(h, v1.token, v1.vaultId, vk)
    const reader = await register(h, v1.vaultId, 'reader')
    const v2 = await createVault(h, 'owner2')
    await initVault(h, v2.token, v2.vaultId, randomBytes(32))

    // No token / wrong token / admin token on a device route → 401.
    expect((await cursor(h, undefined, { seq: 1 })).status).toBe(401)
    expect((await cursor(h, 'not-a-real-token', { seq: 1 })).status).toBe(401)
    expect((await call(h, 'POST', '/bz/v1/cursor', { admin: true, body: { seq: 1 } })).status).toBe(401)
    // v2 token updates only v2's own device, never v1 reader.
    const cross = await cursor(h, v2.token, { seq: 1 })
    expect(cross.status, cross.text).toBe(200)
    const st1 = await status(h, v1.vaultId)
    expect(st1.devices.find((d: any) => d.deviceId === 'reader').cursor).toBe(0)
    expect(st1.seq).toBe(1)

    // Revoked token cannot confirm.
    const revoke = await call(h, 'POST', `/bz/v1/admin/vaults/${v1.vaultId}/devices/reader/revoke`, { admin: true })
    expect(revoke.status).toBe(200)
    const revoked = await cursor(h, reader, { seq: 1 })
    expect(revoked.status).toBe(401)
    expect(revoked.json.error.code).toBe('device-revoked')

    // Concurrent cursor(seq=2) + a commit by a new writer device: vault lock serializes; cursor never regresses.
    const writer = await register(h, v1.vaultId, 'writer')
    const fa = await filePutOp(h, v1.token, vk, v1.vaultId, 'a.md', Buffer.from('a'), 0)
    expect((await commit(h, v1.token, [fa.op])).status).toBe(200) // seq 2
    const fb = await filePutOp(h, writer, vk, v1.vaultId, 'b.md', Buffer.from('b'), 0)
    const [commitRes, cursorRes] = await Promise.all([
      commit(h, writer, [fb.op]), // writer cursor → 3
      cursor(h, writer, { seq: 2 }), // if first: cursor 2 then commit → 3; if after: max(3,2)=3
    ])
    expect(commitRes.status, commitRes.text).toBe(200)
    expect(commitRes.json.seq).toBe(3)
    expect(cursorRes.status, cursorRes.text).toBe(200)
    let st = await status(h, v1.vaultId)
    expect(st.seq).toBe(3)
    expect(st.devices.find((d: any) => d.deviceId === 'writer').cursor).toBe(3)

    // Concurrent independent cursor calls for another device converge to max, never regress.
    const racer = await register(h, v1.vaultId, 'racer')
    const results = await Promise.all([cursor(h, racer, { seq: 1 }), cursor(h, racer, { seq: 3 })])
    for (const r of results) expect(r.status, r.text).toBe(200)
    st = await status(h, v1.vaultId)
    expect(st.devices.find((d: any) => d.deviceId === 'racer').cursor).toBe(3)

    // Logs contain only the route template, never tokens/body.
    const logText = JSON.stringify(h.logs)
    expect(logText).toContain('POST /bz/v1/cursor')
    expect(logText).not.toContain(reader)
    expect(logText).not.toContain(writer)
    expect(logText).not.toContain(v1.token)
  })
})
