import { randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { SyncEngine } from '../src/core/engine'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import { hashRecord } from '../src/core/record'
import { ManualClock } from './helpers/manual-clock'
import { MemoryPort } from './helpers/memory-port'
import { PluginStore } from '../src/platform/storage'
import { startHubServer, type HubServer } from '../hub/src/server'
import {
  HubPeerTransport,
  bootstrapHubVaultMeta,
  createHubPeerConfig,
  hubPeerId,
  type HubPeerTransportOptions,
} from '../src/platform/hub-transport'
import { SyncHttpError, type CommitPayload, type PeerTransport } from '../src/platform/client'
import type { PeerConfig } from '../src/core/types'

const ADMIN = 'H3-sync-admin-token-0123456789-abcdefghij'
const running: HubServer[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const hub of running.splice(0)) await hub.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

function makeClock(start = 1_800_000_000_000): { now: () => number; ref: { t: number }; advance: (ms: number) => void } {
  const ref = { t: start }
  return {
    ref,
    now: () => ref.t,
    advance: (ms) => {
      ref.t += ms
    },
  }
}

interface Env {
  hub: HubServer
  dataDir: string
  baseUrl: string
  vaultId: string
  tokenA: string
  tokenB: string
  vk: Uint8Array
  clock: { now: () => number; ref: { t: number }; advance: (ms: number) => void }
}
async function newEnv(): Promise<Env> {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-h3-sync-'))
  dirs.push(dataDir)
  const clock = makeClock()
  const hub = await startHubServer({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    now: clock.now,
    sweepIntervalMs: 0,
  })
  running.push(hub)
  const vaultId = randomBytes(16).toString('base64url')
  const created = await fetch(`${hub.baseUrl}/bz/v1/admin/vaults`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ vaultId, device: { deviceId: 'device-a', platform: 'desktop' } }),
  })
  expect(created.status).toBe(201)
  const tokenA = ((await created.json()) as { deviceToken: string }).deviceToken
  const reg = await fetch(`${hub.baseUrl}/bz/v1/admin/vaults/${vaultId}/devices`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'device-b', platform: 'mobile' }),
  })
  expect(reg.status).toBe(200)
  const tokenB = ((await reg.json()) as { deviceToken: string }).deviceToken
  return { hub, dataDir, baseUrl: hub.baseUrl, vaultId, tokenA, tokenB, vk: randomBytes(32), clock }
}

async function restartEnv(env: Env): Promise<Env> {
  await env.hub.close()
  const hub = await startHubServer({
    dataDir: env.dataDir,
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    now: env.clock.now,
    sweepIntervalMs: 0,
  })
  running.push(hub)
  return { ...env, hub, baseUrl: hub.baseUrl }
}

interface FetchCounter {
  fetchImpl: typeof fetch
  counts: { blobPost: number; blobPatch: number; blobGet: number; head: number; commit: number }
}
function countingFetch(): FetchCounter {
  const counts = { blobPost: 0, blobPatch: 0, blobGet: 0, head: 0, commit: 0 }
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url.includes('/bz/v1/blobs/')) {
      if (method === 'POST') counts.blobPost += 1
      else if (method === 'PATCH') counts.blobPatch += 1
      else if (method === 'GET') counts.blobGet += 1
    }
    if (url.includes('/bz/v1/head')) counts.head += 1
    if (url.includes('/bz/v1/commit')) counts.commit += 1
    return fetch(input, init)
  }
  return { fetchImpl, counts }
}

function makeTransport(
  env: Env,
  token: string,
  fetchImpl: typeof fetch,
  extra: Partial<HubPeerTransportOptions> = {},
): HubPeerTransport {
  return new HubPeerTransport({
    hubUrl: env.baseUrl,
    vaultId: env.vaultId,
    token,
    vk: env.vk,
    fetchImpl,
    deviceName: 'test-hub',
    platform: 'desktop',
    ...extra,
  })
}

function peer(env: Env, token: string): PeerConfig {
  return createHubPeerConfig({
    vaultId: env.vaultId,
    hubUrl: env.baseUrl,
    token,
    name: 'Hub',
    platform: 'desktop',
  })
}

interface Device {
  id: string
  port: MemoryPort
  state: ReturnType<typeof emptyState>
  settings: ReturnType<typeof defaultSettings>
  engine: SyncEngine
}
function makeDevice(id: string, seed: Record<string, string> = {}): Device {
  const port = new MemoryPort(seed)
  const state = emptyState(id)
  const settings = defaultSettings(id)
  settings.deviceName = id
  settings.encryption = true
  settings.syncBillData = true
  settings.autoReloadBill = false
  settings.deleteGuardPercent = 0
  const engine = new SyncEngine({
    port,
    store: new PluginStore(port, '.obsidian/plugins/bz-sync'),
    configDir: '.obsidian',
    settings: () => settings,
    state,
    saveState: async () => {},
    saveSettings: async () => {},
    http: async () => ({ status: 0, text: '' }),
    isMobile: false,
    platform: 'desktop',
    deviceName: () => settings.deviceName,
    notify: () => {},
    reloadPlugin: async () => {},
    onStatus: () => {},
    log: () => {},
    clock: new ManualClock(),
  })
  return { id, port, state, settings, engine }
}

async function headJson(env: Env, token: string): Promise<Record<string, any>> {
  const res = await fetch(`${env.baseUrl}/bz/v1/head?since=0&limit=500`, {
    headers: { authorization: `Bearer ${token}` },
  })
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, any>
}

async function setupSynced(seed: Record<string, string>): Promise<{
  env: Env
  A: Device
  B: Device
  aT: HubPeerTransport
  bT: HubPeerTransport
  peerA: PeerConfig
  peerB: PeerConfig
  countsA: FetchCounter['counts']
  countsB: FetchCounter['counts']
}> {
  const env = await newEnv()
  const cA = countingFetch()
  const cB = countingFetch()
  const aT = makeTransport(env, env.tokenA, cA.fetchImpl)
  const bT = makeTransport(env, env.tokenB, cB.fetchImpl)
  const boot = await aT.bootstrapVaultMeta({ name: 'H3 sync vault', createdAt: 1_800_000_000_000 })
  expect(boot.created).toBe(true)
  expect((await aT.bootstrapVaultMeta({ name: 'H3 sync vault' })).created).toBe(false)
  const A = makeDevice('device-a', seed)
  const B = makeDevice('device-b', {})
  await A.engine.init()
  await B.engine.init()
  const peerA = peer(env, env.tokenA)
  const peerB = peer(env, env.tokenB)
  return { env, A, B, aT, bT, peerA, peerB, countsA: cA.counts, countsB: cB.counts }
}

describe('H3 hub peer sync via engine seam', () => {
  it('A pushes 100 files to hub; empty B pulls all of them; _vaultmeta is invisible and baselines/cursors update', async () => {
    const env = await newEnv()
    const seed: Record<string, string> = {}
    for (let i = 0; i < 100; i++) seed[`notes/f${String(i).padStart(3, '0')}.md`] = `file ${i} content\n`
    const cA = countingFetch()
    const cB = countingFetch()
    const aT = makeTransport(env, env.tokenA, cA.fetchImpl)
    const bT = makeTransport(env, env.tokenB, cB.fetchImpl, { headLimit: 1 }) // force multi-page head fetch
    expect((await aT.bootstrapVaultMeta({ name: 'H3 vault', createdAt: 1_800_000_000_000 })).created).toBe(true)
    const A = makeDevice('device-a', seed)
    const B = makeDevice('device-b', {})
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    expect(peerA.id).toBe(hubPeerId(env.vaultId))

    const rA = await A.engine.syncHubPeer(peerA, aT, true)
    expect(rA.ok, rA.error).toBe(true)
    expect(rA.pushed).toBe(100)
    expect(rA.conflicts).toBe(0)
    expect((await headJson(env, env.tokenA)).seq).toBe(2)
    expect(Object.keys(A.state.peers[peerA.id]?.files ?? {})).toHaveLength(100)

    const rB = await B.engine.syncHubPeer(peerB, bT, true)
    expect(rB.ok, rB.error).toBe(true)
    expect(rB.pulled).toBe(100)
    expect(rB.conflicts).toBe(0)
    expect(cB.counts.head).toBeGreaterThanOrEqual(2) // limit=1 pagination across rev1 + rev2 group
    for (let i = 0; i < 100; i++) {
      const p = `notes/f${String(i).padStart(3, '0')}.md`
      expect(B.port.text(p)).toBe(`file ${i} content\n`)
      expect(B.state.peers[peerB.id]?.files[p]).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(Object.keys(B.state.peers[peerB.id]?.files ?? {})).toHaveLength(100)
    // Manifest view: _vaultmeta is not a file; deviceId/rev match peer.
    const man = await bT.state()
    expect(man.deviceId).toBe(peerB.id)
    expect(man.rev).toBe(2)
    expect(Object.keys(man.files)).toHaveLength(100)
    expect(man.files['_vaultmeta']).toBeUndefined()
    // admin status cursor reflects commit seq.
    const st = await (
      await fetch(`${env.baseUrl}/bz/v1/admin/vaults/${env.vaultId}/status`, {
        headers: { authorization: `Bearer ${ADMIN}` },
      })
    ).json() as { seq: number; bytes: number; devices: Array<{ deviceId: string; cursor: number }> }
    expect(st.seq).toBe(2)
    expect(st.devices.find((d) => d.deviceId === 'device-a')?.cursor).toBe(2)
    expect(st.bytes).toBeGreaterThan(0)
    expect(await (await fetch(`${env.baseUrl}/bz/v1/head?since=0&limit=500`, {
      headers: { authorization: `Bearer ${env.tokenA}` },
    })).text()).not.toContain('notes/f000.md')
  }, 30_000)

  it('incremental new file, no-op re-sync (0 ops/no blob re-upload), and deletion tombstone propagated to the other device', async () => {
    const setup = await setupSynced({ 'notes/a.md': 'alpha', 'notes/b.md': 'beta' })
    const { env, A, B, aT, bT, peerA, peerB, countsA, countsB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    let hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(2) // seq 1 bootstrap + A's 2-file commit; B's pull is a 0-op commit

    // No changes: B sync must not commit and must not re-upload any blob (seq stays).
    countsB.blobPost = 0
    countsB.blobPatch = 0
    countsB.commit = 0
    const noop = await B.engine.syncHubPeer(peerB, bT, true)
    expect(noop.ok, noop.error).toBe(true)
    expect(noop.pulled + noop.pushed + noop.merged).toBe(0)
    expect((await headJson(env, env.tokenA)).seq).toBe(2)
    expect(countsB.blobPost).toBe(0)
    expect(countsB.blobPatch).toBe(0)
    expect(countsB.commit).toBe(0)

    // B creates a new local file → pushes → seq/rev advance; A pulls it.
    B.port.set('notes/new.md', new TextEncoder().encode('from B'))
    countsB.blobPatch = 0
    const pushed = await B.engine.syncHubPeer(peerB, bT, true)
    expect(pushed.ok, pushed.error).toBe(true)
    expect(pushed.pushed).toBe(1)
    expect(countsB.blobPatch).toBeGreaterThan(0)
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(3)
    const newKey = hd.entries.find((e: { rev: number; v: number; deleted: boolean }) => e.rev === 3 && e.v === 1 && !e.deleted)
    expect(newKey).toBeTruthy()
    const pulledA = await A.engine.syncHubPeer(peerA, aT, true)
    expect(pulledA.ok, pulledA.error).toBe(true)
    expect(A.port.text('notes/new.md')).toBe('from B')

    // A deletes notes/a.md → tombstone commit; blob file is not deleted immediately; B pulls the delete.
    const beforeDelete = (await headJson(env, env.tokenA)).entries as Array<{ key: string; blobId: string | null; deleted: boolean }>
    A.port.files.delete('notes/a.md')
    const delA = await A.engine.syncHubPeer(peerA, aT, true)
    expect(delA.ok, delA.error).toBe(true)
    expect(delA.deletedRemote).toBe(1)
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(4)
    const tomb = hd.entries.find((e: { rev: number; deleted: boolean }) => e.rev === 4)
    expect(tomb).toMatchObject({ deleted: true, blobId: null, ctSize: 0 })
    const oldBlob = beforeDelete.find((e) => e.blobId !== null)?.blobId as string
    expect(oldBlob).toBeTruthy()
    // old blob file still exists after commit (H2 GC not run; history/GC protection is H7).
    await fsp.access(path.join(env.dataDir, 'vaults', env.vaultId, 'blobs', oldBlob.slice(0, 2), oldBlob))

    const delB = await B.engine.syncHubPeer(peerB, bT, true)
    expect(delB.ok, delB.error).toBe(true)
    expect(delB.deletedLocal).toBe(1)
    await expect(B.port.exists('notes/a.md')).resolves.toBe(false)
    // The tombstone's meta is decryptable and surfaces as a deleted Manifest file.
    const manB = await bT.state()
    expect(manB.files['notes/a.md']).toMatchObject({ deleted: true, hash: '' })
    expect((await bT.state()).files['notes/b.md']?.hash).toMatch(/^[0-9a-f]{64}$/)
    // A and B converged; B no-op sync again does not commit or upload.
    countsB.blobPatch = 0
    countsB.commit = 0
    const finalNoop = await B.engine.syncHubPeer(peerB, bT, true)
    expect(finalNoop.ok, finalNoop.error).toBe(true)
    expect(countsB.blobPatch).toBe(0)
    expect(countsB.commit).toBe(0)
  })

  it('409 stale after a concurrent same-file edit: B fails, baseline and local content stay; a retry re-plans and merges cleanly', async () => {
    const base = 'line one\nline two\nline three\n'
    const setup = await setupSynced({ 'notes/s.md': base })
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    const seqBefore = (await headJson(env, env.tokenA)).seq

    const aText = 'A-edit one\nline two\nline three\n'
    const bText = 'line one\nline two\nB-edit three\n'
    A.port.set('notes/s.md', new TextEncoder().encode(aText))
    B.port.set('notes/s.md', new TextEncoder().encode(bText))
    const baselineB = JSON.stringify(B.state.peers[peerB.id])

    const originalCommit = bT.commit.bind(bT)
    let signalCommit!: () => void
    const reachedCommit = new Promise<void>((resolve) => {
      signalCommit = resolve
    })
    let releaseB!: () => void
    const aDone = new Promise<void>((resolve) => {
      releaseB = resolve
    })
    bT.commit = async (payload: CommitPayload): Promise<void> => {
      signalCommit()
      await aDone
      return originalCommit(payload)
    }
    const bSync = B.engine.syncHubPeer(peerB, bT, true)
    await reachedCommit
    // A commits the same key while B has already planned/uploaded against the old head.
    const aReport = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aReport.ok, aReport.error).toBe(true)
    releaseB()
    const bReport = await bSync
    expect(bReport.ok).toBe(false)
    expect(bReport.error).toBe('stale')
    expect(JSON.stringify(B.state.peers[peerB.id])).toBe(baselineB)
    expect(B.port.text('notes/s.md')).toBe(bText)
    expect((await headJson(env, env.tokenA)).seq).toBe(seqBefore + 1)

    // Next round: fresh state + re-plan; clean 3-way merge (both edits survive) and A catches up.
    bT.commit = originalCommit
    const bRetry = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bRetry.ok, bRetry.error).toBe(true)
    const aRetry = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aRetry.ok, aRetry.error).toBe(true)
    expect(B.port.text('notes/s.md')).toBe(aText.replace('line three', 'B-edit three'))
    expect(A.port.text('notes/s.md')).toBe(B.port.text('notes/s.md'))
    expect(B.port.text('notes/s.md')).toContain('A-edit one')
    expect(B.port.text('notes/s.md')).toContain('B-edit three')
  })

  it('401 revoked token, network failure and wrong VK fail explicitly without advancing the baseline or losing local changes', async () => {
    const setup = await setupSynced({ 'notes/c.md': 'base' })
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    // Wrong VK cannot decrypt head (fails before writing anything).
    const wrongT = makeTransport(env, env.tokenA, fetch, { vk: randomBytes(32) })
    const wrongErr = await wrongT.state().catch((e: unknown) => e)
    expect(wrongErr).toBeInstanceOf(SyncHttpError)
    expect(wrongErr).toMatchObject({ code: 'decrypt-failed' })
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true) // nothing was damaged

    const originalB = JSON.stringify(B.state.peers[peerB.id])
    // Revoke B's token. Local edit must remain, report must fail, baseline must not move.
    const rev = await fetch(`${env.baseUrl}/bz/v1/admin/vaults/${env.vaultId}/devices/device-b/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    expect(rev.status).toBe(200)
    B.port.set('notes/c.md', new TextEncoder().encode('local after revoke'))
    const revokedReport = await B.engine.syncHubPeer(peerB, bT, true)
    expect(revokedReport.ok).toBe(false)
    expect(revokedReport.error).toBe('device-revoked')
    expect(JSON.stringify(B.state.peers[peerB.id])).toBe(originalB)
    expect(B.port.text('notes/c.md')).toBe('local after revoke')

    // Network failure (transport cannot reach hub): explicit SyncHttpError('network'), no baseline move.
    const offline = makeTransport(env, env.tokenB, async () => {
      throw new Error('offline')
    })
    B.port.set('notes/c.md', new TextEncoder().encode('local while offline'))
    const offlineReport = await B.engine.syncHubPeer(peerB, offline, true)
    expect(offlineReport.ok).toBe(false)
    expect(offlineReport.error).toBe('network')
    expect(JSON.stringify(B.state.peers[peerB.id])).toBe(originalB)
    expect(B.port.text('notes/c.md')).toBe('local while offline')
  })

  it('a non-empty device with the same path/different content on hub reports add-add conflict and keeps local bytes', async () => {
    const env = await newEnv()
    const cA = countingFetch()
    const aT = makeTransport(env, env.tokenA, cA.fetchImpl)
    expect((await aT.bootstrapVaultMeta({ name: 'conflict vault', createdAt: 1_800_000_000_000 })).created).toBe(true)
    const A = makeDevice('device-a', { 'notes/x.md': 'remote content' })
    const B = makeDevice('device-b', { 'notes/x.md': 'local content' })
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    const cB = countingFetch()
    const bT = makeTransport(env, env.tokenB, cB.fetchImpl)
    const rB = await B.engine.syncHubPeer(peerB, bT, true)
    expect(rB.ok, rB.error).toBe(true)
    expect(rB.conflicts).toBeGreaterThan(0)
    expect(B.port.text('notes/x.md')).toBe('local content') // never overwritten
    expect(A.port.text('notes/x.md')).toBe('remote content')
    const conflicts = B.engine.listConflicts()
    expect(conflicts.some((c) => c.path === 'notes/x.md' && c.reason === 'add-add' && c.peerId === peerB.id)).toBe(true)
    const man = await bT.state()
    // hub still holds A's remote version; B's conflict is local and was not pushed.
    expect(man.files['notes/x.md']?.hash).toBeDefined()
    expect(man.files['notes/x.md']?.hash).not.toBe(B.state.files['notes/x.md']?.hash)
    expect((await headJson(env, env.tokenA)).seq).toBe(2) // no extra commit from conflict
  })

  it('record put/get via transport: one device commits a record, another fetches it and sees a propagated deletion', async () => {
    const env = await newEnv()
    const cA = countingFetch()
    const cB = countingFetch()
    const aT = makeTransport(env, env.tokenA, cA.fetchImpl)
    const bT = makeTransport(env, env.tokenB, cB.fetchImpl)
    expect((await bootstrapHubVaultMeta({
      hubUrl: env.baseUrl,
      vaultId: env.vaultId,
      token: env.tokenA,
      vk: env.vk,
      fetchImpl: cA.fetchImpl,
    }, { name: 'records vault', createdAt: 1_800_000_000_000 })).created).toBe(true)
    const record = { id: 'rec-1', amount: 123, tags: ['a', 'b'] }
    const hash = hashRecord(record)
    await aT.state()
    await aT.putData('bz-bill:test', [{ id: 'rec-1', record }])
    await aT.commit({ peerId: 'device-a', files: {}, data: { 'bz-bill:test': { 'rec-1': hash } }, dataDeleted: {} })
    const sB = await bT.state()
    expect(sB.data['bz-bill:test']?.['rec-1']).toBe(hash)
    const got = await bT.getData('bz-bill:test', ['rec-1', 'missing'])
    expect(got['rec-1']).toEqual(record)
    expect('missing' in got).toBe(false)

    await bT.putData('bz-bill:test', [{ id: 'rec-1', record: null }])
    await bT.commit({ peerId: 'device-b', files: {}, data: {}, dataDeleted: { 'bz-bill:test': { 'rec-1': 123 } } })
    const sA = await aT.state()
    expect(sA.data['bz-bill:test']?.['rec-1']).toBeUndefined()
    expect(sA.dataDeleted['bz-bill:test']?.['rec-1']).toBeGreaterThan(0)
    expect(await aT.getData('bz-bill:test', ['rec-1'])).toEqual({})
    const hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(3)
  })

  it('survives hub restart: head/seq persist, unchanged sync does not re-upload blobs, and a later push still works', async () => {
    const setup = await setupSynced({ 'notes/r.md': 'restart base' })
    let { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    const seqBefore = (await headJson(env, env.tokenA)).seq

    env = await restartEnv(env)
    const cA2 = countingFetch()
    const cB2 = countingFetch()
    const aT2 = makeTransport(env, env.tokenA, cA2.fetchImpl, { headLimit: 1 })
    const bT2 = makeTransport(env, env.tokenB, cB2.fetchImpl, { headLimit: 1 })
    const peerA2 = peer(env, env.tokenA)
    const peerB2 = peer(env, env.tokenB)
    expect(peerA2.id).toBe(peerA.id)
    const noopA = await A.engine.syncHubPeer(peerA2, aT2, true)
    expect(noopA.ok, noopA.error).toBe(true)
    expect((await headJson(env, env.tokenA)).seq).toBe(seqBefore)
    expect(cA2.counts.blobPatch).toBe(0)
    expect(cA2.counts.blobPost).toBe(0)
    expect(cA2.counts.commit).toBe(0)
    const noopB = await B.engine.syncHubPeer(peerB2, bT2, true)
    expect(noopB.ok, noopB.error).toBe(true)
    expect(cB2.counts.commit).toBe(0)

    B.port.set('notes/r.md', new TextEncoder().encode('restart changed'))
    const pushed = await B.engine.syncHubPeer(peerB2, bT2, true)
    expect(pushed.ok, pushed.error).toBe(true)
    expect(pushed.pushed).toBe(1)
    const pulled = await A.engine.syncHubPeer(peerA2, aT2, true)
    expect(pulled.ok, pulled.error).toBe(true)
    expect(A.port.text('notes/r.md')).toBe('restart changed')
  })
})
