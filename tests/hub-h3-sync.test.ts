import { randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { SyncEngine } from '../src/core/engine'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import { hashRecord } from '../src/core/record'
import { sha256 } from '../src/core/hash'
import { hubEntryKey } from '../src/core/hub-crypto'
import { hubFileLogicalKey, hubRecordLogicalKey } from '../src/core/hub-protocol'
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
  counts: { blobPost: number; blobPatch: number; blobGet: number; head: number; commit: number; cursor: number }
}
function countingFetch(): FetchCounter {
  const counts = { blobPost: 0, blobPatch: 0, blobGet: 0, head: 0, commit: 0, cursor: 0 }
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
    if (url.includes('/bz/v1/cursor')) counts.cursor += 1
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

describe('H3 review A/B regressions: payload authority, pendingPush, concurrent bootstrap', () => {
  it('a flushed pendingPush that hits a remote conflict is NOT committed: head/seq stay, remote content stays, local conflict stays', async () => {
    const setup = await setupSynced({ 'notes/x.md': 'base line\n' })
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    A.port.set('notes/x.md', new TextEncoder().encode('A change\n'))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)

    B.port.set('notes/x.md', new TextEncoder().encode('B change\n'))
    B.state.pendingPush.push({ peerId: peerB.id, kind: 'file', path: 'notes/x.md' })
    const before = await headJson(env, env.tokenA)
    const xKey = await hubEntryKey(env.vk, hubFileLogicalKey('notes/x.md'))
    const beforeEntry = before.entries.find((e: { key: string }) => e.key === xKey)
    expect(beforeEntry).toBeTruthy()
    let captured: CommitPayload | undefined
    const originalCommit = bT.commit.bind(bT)
    bT.commit = async (payload: CommitPayload): Promise<void> => {
      captured = payload
      return originalCommit(payload)
    }
    const report = await B.engine.syncHubPeer(peerB, bT, true)
    bT.commit = originalCommit
    expect(report.ok, report.error).toBe(true)
    expect(report.conflicts).toBe(1)
    // The engine does not include the conflicted path in its agreed payload.
    expect(captured).toBeDefined()
    expect(captured!.files['notes/x.md']).toBeUndefined()
    // Unlike the buggy transport, the staged B blob must not leak into ops/head.
    const after = await headJson(env, env.tokenA)
    expect(after.seq).toBe(before.seq)
    const afterEntry = after.entries.find((e: { key: string }) => e.key === xKey)
    expect(afterEntry).toMatchObject({
      blobId: beforeEntry.blobId,
      ctSize: beforeEntry.ctSize,
      rev: beforeEntry.rev,
      v: beforeEntry.v,
      metaC: beforeEntry.metaC,
    })
    expect(B.port.text('notes/x.md')).toBe('B change\n')
    expect(B.engine.listConflicts().some((c) => c.path === 'notes/x.md' && c.peerId === peerB.id)).toBe(true)
    // Hub still serves A's version (transport download reads the head, not B's local conflicted file).
    expect(new TextDecoder().decode(await bT.download('notes/x.md'))).toBe('A change\n')
  })

  it('a flushed pendingPush that IS agreed (new local file) still commits and reaches the other device', async () => {
    const setup = await setupSynced({ 'notes/base.md': 'base' })
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    B.port.set('notes/pending-new.md', new TextEncoder().encode('pending new'))
    B.state.pendingPush.push({ peerId: peerB.id, kind: 'file', path: 'notes/pending-new.md' })
    const before = await headJson(env, env.tokenA)
    const report = await B.engine.syncHubPeer(peerB, bT, true)
    expect(report.ok, report.error).toBe(true)
    expect(report.pushed).toBe(1)
    const after = await headJson(env, env.tokenA)
    expect(after.seq).toBe(before.seq + 1)
    const key = await hubEntryKey(env.vk, hubFileLogicalKey('notes/pending-new.md'))
    expect(after.entries.some((e: { key: string; deleted: boolean }) => e.key === key && !e.deleted)).toBe(true)
    const aReport = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aReport.ok, aReport.error).toBe(true)
    expect(A.port.text('notes/pending-new.md')).toBe('pending new')
  })

  it('commit only submits keys explicitly listed in payload; unreferenced staged file/data puts and deletes never leak', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, fetch)
    expect((await aT.bootstrapVaultMeta({ name: 'payload authority vault', createdAt: 1_800_000_000_000 })).created).toBe(true)
    const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
    const emptyPayload = { peerId: 'device-a', files: {}, data: {}, dataDeleted: {} }
    let hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(1)

    // Staged file put, payload does not list it → ignored and cleared.
    const ghost = enc('ghost')
    await aT.putFile('ghost.md', ghost)
    await aT.commit({ ...emptyPayload })
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(1)
    const ghostKey = await hubEntryKey(env.vk, hubFileLogicalKey('ghost.md'))
    expect(hd.entries.some((e: { key: string }) => e.key === ghostKey)).toBe(false)

    // Explicitly listed file put → commits (payload authority positive path).
    const xBytes = enc('x')
    const xHash = sha256(xBytes)
    const xKey = await hubEntryKey(env.vk, hubFileLogicalKey('x.md'))
    await aT.putFile('x.md', xBytes)
    await aT.commit({ ...emptyPayload, files: { 'x.md': xHash } })
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(2)
    expect(hd.entries.find((e: { key: string }) => e.key === xKey)).toMatchObject({ rev: 2, v: 1, deleted: false })

    // Staged file delete, payload files does not mention it → ignored; x stays live.
    await aT.state()
    await aT.deleteFile('x.md')
    await aT.commit({ ...emptyPayload })
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(2)
    expect(hd.entries.find((e: { key: string }) => e.key === xKey)).toMatchObject({ deleted: false, rev: 2 })

    // Explicitly listed file delete (agreed '') → tombstone commits.
    await aT.state()
    await aT.deleteFile('x.md')
    await aT.commit({ ...emptyPayload, files: { 'x.md': '' } })
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(3)
    expect(hd.entries.find((e: { key: string }) => e.key === xKey)).toMatchObject({ deleted: true, rev: 3, blobId: null, ctSize: 0 })

    // Staged data put, payload does not list it → ignored; state has no record.
    const rec = { id: 'r1', amount: 42 }
    const recHash = hashRecord(rec)
    await aT.state()
    await aT.putData('bz-bill:test', [{ id: 'r1', record: rec }])
    await aT.commit({ ...emptyPayload })
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(3)
    expect((await aT.state()).data['bz-bill:test']).toBeUndefined()

    // Explicitly listed data put → commits.
    await aT.state()
    await aT.putData('bz-bill:test', [{ id: 'r1', record: rec }])
    await aT.commit({ ...emptyPayload, data: { 'bz-bill:test': { r1: recHash } } })
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(4)
    expect((await aT.state()).data['bz-bill:test']?.['r1']).toBe(recHash)

    // Staged data delete (record:null), payload dataDeleted does not list it → ignored; record stays.
    await aT.state()
    await aT.putData('bz-bill:test', [{ id: 'r1', record: null }])
    await aT.commit({ ...emptyPayload })
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(4)
    const still = await aT.state()
    expect(still.data['bz-bill:test']?.['r1']).toBe(recHash)
    expect(still.dataDeleted['bz-bill:test']?.['r1']).toBeUndefined()

    // Explicitly listed dataDeleted → tombstone commits.
    await aT.state()
    await aT.putData('bz-bill:test', [{ id: 'r1', record: null }])
    await aT.commit({ ...emptyPayload, dataDeleted: { 'bz-bill:test': { r1: 123 } } })
    hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(5)
    const afterDel = await aT.state()
    expect(afterDel.data['bz-bill:test']?.['r1']).toBeUndefined()
    expect(afterDel.dataDeleted['bz-bill:test']?.['r1']).toBeGreaterThan(0)
    expect(await aT.getData('bz-bill:test', ['r1'])).toEqual({})
  })

  it('concurrent bootstrapVaultMeta: one creates, the stale loser re-reads/validates, both expose the right vaultMeta; state works after', async () => {
    const env = await newEnv()
    // Deterministic barrier: both bootstraps must have read the empty head and staged their blob before
    // either create commit is forwarded — then send both commits concurrently.
    let createCommits = 0
    let releaseBoth!: () => void
    const bothReached = new Promise<void>((resolve) => {
      releaseBoth = resolve
    })
    const barrierFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const body = init?.body
      const text = typeof body === 'string' ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : ''
      if (url.endsWith('/bz/v1/commit') && text.includes('"_vaultmeta"')) {
        createCommits += 1
        if (createCommits === 2) releaseBoth()
        await bothReached
      }
      return fetch(input, init)
    }
    const t1 = makeTransport(env, env.tokenA, barrierFetch)
    const t2 = makeTransport(env, env.tokenB, barrierFetch)
    const results = await Promise.all([
      t1.bootstrapVaultMeta({ name: 'Race Vault', createdAt: 1_800_000_000_000 }),
      t2.bootstrapVaultMeta({ name: 'Race Vault', createdAt: 1_800_000_000_000 }),
    ])
    expect(results.map((r) => r.created).sort()).toEqual([false, true])
    // Both the creator and the stale loser set the vaultMeta getter and return the real existing meta.
    expect(t1.vaultMeta).toMatchObject({ name: 'Race Vault', format: 'bz-hub/1' })
    expect(t2.vaultMeta).toMatchObject({ name: 'Race Vault', format: 'bz-hub/1' })
    expect(results[0]!.meta).toEqual(t1.vaultMeta)
    expect(results[1]!.meta).toEqual(t2.vaultMeta)
    expect(t1.vaultMeta).toEqual(t2.vaultMeta)
    const m1 = await t1.state()
    const m2 = await t2.state()
    expect(m1.rev).toBe(1)
    expect(m2.rev).toBe(1)
    expect(Object.keys(m1.files)).toHaveLength(0)
    expect(Object.keys(m2.files)).toHaveLength(0)
    const hd = await headJson(env, env.tokenA)
    expect(hd.seq).toBe(1)
    expect(hd.entries.filter((e: { key: string }) => e.key === '_vaultmeta')).toHaveLength(1)
  }, 15_000)
})

  it('a flushed pendingPush delete that conflicts with a remote modification does not delete the remote file', async () => {
    const setup = await setupSynced({ 'notes/d.md': 'base' })
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    A.port.set('notes/d.md', new TextEncoder().encode('A edit'))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    B.port.files.delete('notes/d.md')
    B.state.pendingPush.push({ peerId: peerB.id, kind: 'file', path: 'notes/d.md' })
    const before = await headJson(env, env.tokenA)
    const dKey = await hubEntryKey(env.vk, hubFileLogicalKey('notes/d.md'))
    const beforeEntry = before.entries.find((e: { key: string }) => e.key === dKey)
    expect(beforeEntry).toBeTruthy()
    let capturedDel: CommitPayload | undefined
    const originalDelCommit = bT.commit.bind(bT)
    bT.commit = async (payload: CommitPayload): Promise<void> => {
      capturedDel = payload
      return originalDelCommit(payload)
    }
    const report = await B.engine.syncHubPeer(peerB, bT, true)
    bT.commit = originalDelCommit
    expect(report.ok, report.error).toBe(true)
    expect(report.conflicts).toBeGreaterThan(0)
    // The engine's agreed payload must not list the conflicted tombstone (it was the old engine bug).
    expect(capturedDel).toBeDefined()
    expect(capturedDel!.files['notes/d.md']).toBeUndefined()
    const after = await headJson(env, env.tokenA)
    expect(after.seq).toBe(before.seq)
    expect(after.entries.find((e: { key: string }) => e.key === dKey)).toMatchObject({
      deleted: false,
      blobId: beforeEntry.blobId,
      rev: beforeEntry.rev,
      metaC: beforeEntry.metaC,
    })
    expect(B.port.files.has('notes/d.md')).toBe(false)
    const conflict = B.engine.listConflicts().find((c) => c.path === 'notes/d.md' && c.peerId === peerB.id)
    expect(conflict).toMatchObject({ reason: 'delete-modify' })
    expect(new TextDecoder().decode(await bT.download('notes/d.md'))).toBe('A edit')

    // Resolve by keeping the remote edit: local file becomes A's content, pendingPush is flushed/agreed,
    // resync succeeds and the hub head stays on A's edit (no resurrection of the local deletion).
    await B.engine.resolveFileConflict(conflict!.id, 'remote')
    const resync = await B.engine.syncHubPeer(peerB, bT, true)
    expect(resync.ok, resync.error).toBe(true)
    expect(resync.error).toBeUndefined()
    expect(B.port.text('notes/d.md')).toBe('A edit')
    expect(B.engine.listConflicts().find((c) => c.id === conflict!.id)?.status).toBe('resolved')
    const afterResolve = await headJson(env, env.tokenA)
    expect(afterResolve.seq).toBe(before.seq)
    expect(afterResolve.entries.find((e: { key: string }) => e.key === dKey)).toMatchObject({
      deleted: false,
      blobId: beforeEntry.blobId,
    })
  })

  it('reverse delete-modify (local edit + remote delete + pendingPush put) stays a conflict: no resurrection, local bytes kept', async () => {
    const setup = await setupSynced({ 'notes/r.md': 'base' })
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    A.port.files.delete('notes/r.md')
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    B.port.set('notes/r.md', new TextEncoder().encode('B edit'))
    B.state.pendingPush.push({ peerId: peerB.id, kind: 'file', path: 'notes/r.md' })
    const before = await headJson(env, env.tokenA)
    const rKey = await hubEntryKey(env.vk, hubFileLogicalKey('notes/r.md'))
    const beforeEntry = before.entries.find((e: { key: string }) => e.key === rKey)
    expect(beforeEntry).toMatchObject({ deleted: true, blobId: null })
    const report = await B.engine.syncHubPeer(peerB, bT, true)
    expect(report.ok, report.error).toBe(true)
    expect(report.conflicts).toBeGreaterThan(0)
    const after = await headJson(env, env.tokenA)
    expect(after.seq).toBe(before.seq)
    expect(after.entries.find((e: { key: string }) => e.key === rKey)).toMatchObject({
      deleted: true,
      blobId: null,
      rev: beforeEntry.rev,
    })
    expect(B.port.text('notes/r.md')).toBe('B edit')
    expect(B.engine.listConflicts().some((c) => c.path === 'notes/r.md' && c.reason === 'delete-modify' && c.peerId === peerB.id)).toBe(true)
  })

  it('pendingPush record delete + remote modification: conflict is recorded, the record is not deleted on the hub, and remote data stays', async () => {
    const ledger = 'bz-bill/txns/2026-12.jsonl'
    const row = (note: string, updatedAt: number): string =>
      JSON.stringify({ id: 't1', amount: -2350, note, updatedAt }) + '\n'
    const collection = 'bz-bill:txns/2026-12.jsonl'
    // Both devices already know this bill collection (so ensureDataSet can resolve its local dataFile).
    const env = await newEnv()
    const cA = countingFetch()
    const cB = countingFetch()
    const aT = makeTransport(env, env.tokenA, cA.fetchImpl)
    const bT = makeTransport(env, env.tokenB, cB.fetchImpl)
    expect((await aT.bootstrapVaultMeta({ name: 'record conflict vault', createdAt: 1_800_000_000_000 })).created).toBe(true)
    const A = makeDevice('device-a', { [ledger]: row('base', 1) })
    const B = makeDevice('device-b', { [ledger]: row('base', 1) })
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    const firstA = await A.engine.syncHubPeer(peerA, aT, true)
    expect(firstA.ok, firstA.error).toBe(true)
    const firstB = await B.engine.syncHubPeer(peerB, bT, true)
    expect(firstB.ok, firstB.error).toBe(true)
    expect(B.state.data[collection]?.['t1']).toBeTruthy()
    A.port.set(ledger, new TextEncoder().encode(row('A edit', 2)))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    B.port.files.delete(ledger)
    B.state.pendingPush.push({ peerId: peerB.id, kind: 'record', path: collection, collection, id: 't1' })
    const before = await headJson(env, env.tokenA)
    const recKey = await hubEntryKey(env.vk, hubRecordLogicalKey(collection, 't1'))
    const beforeEntry = before.entries.find((e: { key: string }) => e.key === recKey)
    expect(beforeEntry).toMatchObject({ deleted: false })
    const report = await B.engine.syncHubPeer(peerB, bT, true)
    expect(report.ok, report.error).toBe(true)
    expect(report.conflicts).toBeGreaterThan(0)
    const conflict = B.engine.listConflicts().find((c) => c.kind === 'record' && c.recordId === 't1')
    expect(conflict).toMatchObject({ reason: 'delete-modify' })
    const after = await headJson(env, env.tokenA)
    expect(after.seq).toBe(before.seq)
    expect(after.entries.find((e: { key: string }) => e.key === recKey)).toMatchObject({
      deleted: false,
      rev: beforeEntry.rev,
      blobId: beforeEntry.blobId,
    })
    const remote = await bT.getData(collection, ['t1'])
    expect(remote['t1']).toMatchObject({ id: 't1', note: 'A edit', updatedAt: 2 })
    // Resolve record delete-modify by keeping remote: pending record put equals head → commitPending skips (no seq bump).
    await B.engine.resolveRecordConflict(conflict!.id, {}, 'remote')
    const resolved = await B.engine.syncHubPeer(peerB, bT, true)
    expect(resolved.ok, resolved.error).toBe(true)
    expect(resolved.conflicts).toBe(0)
    expect(B.port.text(ledger)).toContain('"note":"A edit"')
    expect(B.engine.listConflicts().find((c) => c.id === conflict!.id)?.status).toBe('resolved')
    expect((await headJson(env, env.tokenA)).seq).toBe(before.seq)
    expect(B.state.pendingPush.filter((p) => p.peerId === peerB.id)).toHaveLength(0)
  })

  it('getFile clamps negative/out-of-range offsets and returns total + full sha256', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, fetch)
    expect((await aT.bootstrapVaultMeta({ name: 'getfile vault', createdAt: 1_800_000_000_000 })).created).toBe(true)
    const bytes = new TextEncoder().encode('abcdef')
    const hash = sha256(bytes)
    await aT.putFile('g.md', bytes)
    await aT.commit({ peerId: 'device-a', files: { 'g.md': hash }, data: {}, dataDeleted: {} })
    const mid = await aT.getFile('g.md', 2, 3)
    expect(new TextDecoder().decode(mid.data)).toBe('cde')
    expect(mid.total).toBe(6)
    expect(mid.hash).toBe(hash)
    const neg = await aT.getFile('g.md', -5, 2)
    expect(new TextDecoder().decode(neg.data)).toBe('ab')
    expect(neg.total).toBe(6)
    const zero = await aT.getFile('g.md', 0, 0)
    expect(zero.data.length).toBe(0)
    expect(zero.total).toBe(6)
    const past = await aT.getFile('g.md', 99, 5)
    expect(past.data.length).toBe(0)
    expect(past.total).toBe(6)
    expect(past.hash).toBe(hash)
  })

describe('H3 review C: conflict resolution via pending flush converges on hub', () => {
  it('resolving a both-modified file conflict by local / remote / merge converges (local and merge advance seq; remote is a no-op)', async () => {
    const base = 'base line\n'
    const aText = 'A change\n'
    const bText = 'B change\n'
    const enc = (s: string): Uint8Array => new TextEncoder().encode(s)

    // local wins
    {
      const { env, A, B, aT, bT, peerA, peerB } = await setupSynced({ 'notes/c.md': base })
      expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
      expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
      A.port.set('notes/c.md', enc(aText))
      expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
      B.port.set('notes/c.md', enc(bText))
      const first = await B.engine.syncHubPeer(peerB, bT, true)
      expect(first.conflicts).toBe(1)
      const conflict = B.engine.listConflicts().find((c) => c.path === 'notes/c.md' && c.status === 'open')!
      expect(conflict).toBeTruthy()
      const before = await headJson(env, env.tokenA)
      await B.engine.resolveFileConflict(conflict.id, 'local')
      // The resolver marks its queue entry as trusted; the optional field survives state serialization.
      expect(B.state.pendingPush.find((p) => p.peerId === peerB.id && p.path === 'notes/c.md')).toMatchObject({ resolved: true })
      const roundTripped = JSON.parse(JSON.stringify(B.state)) as typeof B.state
      expect(roundTripped.pendingPush.find((p) => p.peerId === peerB.id && p.path === 'notes/c.md')).toMatchObject({ resolved: true })
      const res = await B.engine.syncHubPeer(peerB, bT, true)
      expect(res.ok, res.error).toBe(true)
      expect(res.conflicts).toBe(0)
      const after = await headJson(env, env.tokenA)
      expect(after.seq).toBe(before.seq + 1)
      expect(B.port.text('notes/c.md')).toBe(bText)
      const cList = B.engine.listConflicts().filter((c) => c.path === 'notes/c.md')
      expect(cList).toHaveLength(1)
      expect(cList[0]!.status).toBe('resolved')
      const aRes = await A.engine.syncHubPeer(peerA, aT, true)
      expect(aRes.ok, aRes.error).toBe(true)
      expect(A.port.text('notes/c.md')).toBe(bText)
    }

    // remote wins: pending flush puts identical content → commitPending must skip (no seq bump)
    {
      const { env, A, B, aT, bT, peerA, peerB } = await setupSynced({ 'notes/c.md': base })
      expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
      expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
      A.port.set('notes/c.md', enc(aText))
      expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
      B.port.set('notes/c.md', enc(bText))
      expect((await B.engine.syncHubPeer(peerB, bT, true)).conflicts).toBe(1)
      const conflict = B.engine.listConflicts().find((c) => c.path === 'notes/c.md' && c.status === 'open')!
      const before = await headJson(env, env.tokenA)
      await B.engine.resolveFileConflict(conflict.id, 'remote')
      const res = await B.engine.syncHubPeer(peerB, bT, true)
      expect(res.ok, res.error).toBe(true)
      expect(res.conflicts).toBe(0)
      const after = await headJson(env, env.tokenA)
      expect(after.seq).toBe(before.seq)
      expect(B.port.text('notes/c.md')).toBe(aText)
      expect(B.engine.listConflicts().find((c) => c.id === conflict.id)?.status).toBe('resolved')
      expect(B.engine.listConflicts().filter((c) => c.path === 'notes/c.md' && c.status === 'open')).toHaveLength(0)
    }

    // custom merge: commit merged bytes as a normal new rev
    {
      const { env, A, B, aT, bT, peerA, peerB } = await setupSynced({ 'notes/c.md': base })
      expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
      expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
      A.port.set('notes/c.md', enc(aText))
      expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
      B.port.set('notes/c.md', enc(bText))
      expect((await B.engine.syncHubPeer(peerB, bT, true)).conflicts).toBe(1)
      const conflict = B.engine.listConflicts().find((c) => c.path === 'notes/c.md' && c.status === 'open')!
      const before = await headJson(env, env.tokenA)
      const merged = 'A change\nB change\n'
      await B.engine.resolveFileConflict(conflict.id, 'merge', enc(merged))
      const res = await B.engine.syncHubPeer(peerB, bT, true)
      expect(res.ok, res.error).toBe(true)
      expect(res.conflicts).toBe(0)
      const after = await headJson(env, env.tokenA)
      expect(after.seq).toBe(before.seq + 1)
      expect(B.port.text('notes/c.md')).toBe(merged)
      expect(B.engine.listConflicts().find((c) => c.path === 'notes/c.md')?.status).toBe('resolved')
      const aRes = await A.engine.syncHubPeer(peerA, aT, true)
      expect(aRes.ok, aRes.error).toBe(true)
      expect(A.port.text('notes/c.md')).toBe(merged)
    }
  })

  it('mixed resolved + unresolved pending for the same peer does not invoke commitPending (untrusted pending never force-overwrites remote)', async () => {
    const { env, A, B, aT, bT, peerA, peerB } = await setupSynced({ 'notes/x.md': 'base x\n', 'notes/y.md': 'base y\n' })
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    A.port.set('notes/x.md', new TextEncoder().encode('A x\n'))
    A.port.set('notes/y.md', new TextEncoder().encode('A y\n'))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    B.port.set('notes/x.md', new TextEncoder().encode('B x\n'))
    B.port.set('notes/y.md', new TextEncoder().encode('B y\n'))
    const first = await B.engine.syncHubPeer(peerB, bT, true)
    expect(first.conflicts).toBe(2)
    const xConflict = B.engine.listConflicts().find((c) => c.path === 'notes/x.md' && c.status === 'open')!
    await B.engine.resolveFileConflict(xConflict.id, 'local') // trusted pending for x
    // Untrusted/legacy pending for y (no resolved marker) mixed into the same peer queue → whole queue must not force-commit.
    B.state.pendingPush.push({ peerId: peerB.id, kind: 'file', path: 'notes/y.md' })
    const before = await headJson(env, env.tokenA)
    const xKey = await hubEntryKey(env.vk, hubFileLogicalKey('notes/x.md'))
    const yKey = await hubEntryKey(env.vk, hubFileLogicalKey('notes/y.md'))
    const beforeX = before.entries.find((e: { key: string }) => e.key === xKey)
    const beforeY = before.entries.find((e: { key: string }) => e.key === yKey)
    const report = await B.engine.syncHubPeer(peerB, bT, true)
    expect(report.ok, report.error).toBe(true)
    expect(report.conflicts).toBeGreaterThan(0)
    const after = await headJson(env, env.tokenA)
    expect(after.seq).toBe(before.seq)
    expect(after.entries.find((e: { key: string }) => e.key === xKey)).toMatchObject({
      blobId: beforeX.blobId,
      rev: beforeX.rev,
      metaC: beforeX.metaC,
    })
    expect(after.entries.find((e: { key: string }) => e.key === yKey)).toMatchObject({
      blobId: beforeY.blobId,
      rev: beforeY.rev,
      metaC: beforeY.metaC,
    })
    expect(B.port.text('notes/x.md')).toBe('B x\n')
    expect(B.port.text('notes/y.md')).toBe('B y\n')
  })

  it('a delete-modify conflict resolved by choosing local deletion commits the tombstone and the other device pulls the deletion', async () => {
    const { env, A, B, aT, bT, peerA, peerB } = await setupSynced({ 'notes/d.md': 'base' })
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    A.port.set('notes/d.md', new TextEncoder().encode('A edit'))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    B.port.files.delete('notes/d.md')
    const first = await B.engine.syncHubPeer(peerB, bT, true)
    expect(first.conflicts).toBeGreaterThan(0)
    const conflict = B.engine.listConflicts().find((c) => c.path === 'notes/d.md' && c.status === 'open')!
    expect(conflict).toMatchObject({ reason: 'delete-modify' })
    const before = await headJson(env, env.tokenA)
    const dKey = await hubEntryKey(env.vk, hubFileLogicalKey('notes/d.md'))
    const beforeEntry = before.entries.find((e: { key: string }) => e.key === dKey)
    await B.engine.resolveFileConflict(conflict.id, 'local')
    const res = await B.engine.syncHubPeer(peerB, bT, true)
    expect(res.ok, res.error).toBe(true)
    expect(res.conflicts).toBe(0)
    const after = await headJson(env, env.tokenA)
    expect(after.seq).toBe(before.seq + 1)
    expect(after.entries.find((e: { key: string }) => e.key === dKey)).toMatchObject({
      deleted: true,
      blobId: null,
      ctSize: 0,
      rev: beforeEntry.rev + 1,
    })
    expect(B.port.files.has('notes/d.md')).toBe(false)
    expect(B.engine.listConflicts().filter((c) => c.path === 'notes/d.md' && c.status === 'open')).toHaveLength(0)
    expect(B.engine.listConflicts().find((c) => c.id === conflict.id)?.status).toBe('resolved')
    const aRes = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aRes.ok, aRes.error).toBe(true)
    expect(A.port.files.has('notes/d.md')).toBe(false)
  })

  it('a record field-conflict resolved by local / remote converges: local commits a new record rev, remote skips unnecessary commit', async () => {
    const ledger = 'bz-bill/txns/2026-12.jsonl'
    const collection = 'bz-bill:txns/2026-12.jsonl'
    const row = (note: string, updatedAt: number): string =>
      JSON.stringify({ id: 't1', amount: -2350, note, updatedAt }) + '\n'
    for (const choice of ['local', 'remote'] as const) {
      const env = await newEnv()
      const cA = countingFetch()
      const cB = countingFetch()
      const aT = makeTransport(env, env.tokenA, cA.fetchImpl)
      const bT = makeTransport(env, env.tokenB, cB.fetchImpl)
      expect((await aT.bootstrapVaultMeta({ name: `record resolve ${choice}`, createdAt: 1_800_000_000_000 })).created).toBe(true)
      const A = makeDevice('device-a', { [ledger]: row('base', 1) })
      const B = makeDevice('device-b', { [ledger]: row('base', 1) })
      await A.engine.init()
      await B.engine.init()
      const peerA = peer(env, env.tokenA)
      const peerB = peer(env, env.tokenB)
      expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
      expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
      A.port.set(ledger, new TextEncoder().encode(row('A edit', 2)))
      expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
      // Same updatedAt on both sides → mergeRecord cannot pick LWW; note is a real field conflict.
      B.port.set(ledger, new TextEncoder().encode(row('B edit', 2)))
      const first = await B.engine.syncHubPeer(peerB, bT, true)
      expect(first.conflicts).toBeGreaterThan(0)
      const conflict = B.engine.listConflicts().find((c) => c.kind === 'record' && c.recordId === 't1' && c.status === 'open')!
      expect(conflict).toBeTruthy()
      expect(conflict.reason).toBe('field-conflict')
      const field = conflict.fields?.[0] ?? 'note'
      const before = await headJson(env, env.tokenA)
      await B.engine.resolveRecordConflict(conflict.id, { [field]: choice })
      const res = await B.engine.syncHubPeer(peerB, bT, true)
      expect(res.ok, res.error).toBe(true)
      expect(res.conflicts).toBe(0)
      const after = await headJson(env, env.tokenA)
      expect(after.seq).toBe(before.seq + (choice === 'local' ? 1 : 0))
      const expectedNote = choice === 'local' ? 'B edit' : 'A edit'
      expect(B.port.text(ledger)).toContain(expectedNote)
      expect(B.engine.listConflicts().find((c) => c.id === conflict.id)?.status).toBe('resolved')
      expect(B.engine.listConflicts().filter((c) => c.kind === 'record' && c.recordId === 't1' && c.status === 'open')).toHaveLength(0)
      if (choice === 'local') {
        const aRes = await A.engine.syncHubPeer(peerA, aT, true)
        expect(aRes.ok, aRes.error).toBe(true)
        expect(A.port.text(ledger)).toContain('B edit')
      } else {
        expect(A.port.text(ledger)).toContain('A edit')
      }
    }
  })
})

describe('H4 cursor confirmation from engine', () => {
  async function deviceStatus(env: Env): Promise<{ seq: number; devices: Array<{ deviceId: string; cursor: number }> }> {
    const res = await fetch(`${env.baseUrl}/bz/v1/admin/vaults/${env.vaultId}/status`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    expect(res.status).toBe(200)
    return (await res.json()) as { seq: number; devices: Array<{ deviceId: string; cursor: number }> }
  }
  function cursorOf(st: { devices: Array<{ deviceId: string; cursor: number }> }, deviceId: string): number {
    return st.devices.find((d) => d.deviceId === deviceId)!.cursor
  }

  it('read-only pull confirms server cursor via /cursor without /commit; writes are confirmed by commit itself; repeat is local no-op', async () => {
    const setup = await setupSynced({ 'notes/a.md': 'alpha' })
    const { env, A, B, aT, bT, peerA, peerB, countsA, countsB } = setup
    let st = await deviceStatus(env)
    expect(cursorOf(st, 'device-b')).toBe(0)

    // A has local files: its commit updates device-a cursor, so no /cursor POST is needed.
    countsA.cursor = 0
    const rA = await A.engine.syncHubPeer(peerA, aT, true)
    expect(rA.ok, rA.error).toBe(true)
    expect(countsA.commit).toBeGreaterThan(0)
    expect(countsA.cursor).toBe(0)
    st = await deviceStatus(env)
    expect(st.seq).toBe(2)
    expect(cursorOf(st, 'device-a')).toBe(2)
    expect(cursorOf(st, 'device-b')).toBe(0)

    // B is a pure reader (0 ops): no /commit POST, but /cursor confirms seq 2.
    countsB.commit = 0
    countsB.cursor = 0
    const rB = await B.engine.syncHubPeer(peerB, bT, true)
    expect(rB.ok, rB.error).toBe(true)
    expect(rB.pulled).toBe(1)
    expect(countsB.commit).toBe(0)
    expect(countsB.cursor).toBe(1)
    st = await deviceStatus(env)
    expect(st.seq).toBe(2)
    expect(cursorOf(st, 'device-b')).toBe(2)
    expect(bT.lastConfirmedSeq).toBe(2)

    // Same transport, same seq, no changes: lastConfirmedSeq short-circuits the extra POST.
    countsB.commit = 0
    countsB.cursor = 0
    const rB2 = await B.engine.syncHubPeer(peerB, bT, true)
    expect(rB2.ok, rB2.error).toBe(true)
    expect(countsB.commit).toBe(0)
    expect(countsB.cursor).toBe(0)
    expect((await deviceStatus(env)).seq).toBe(2)

    // A writes another file: commit sets device-a cursor 3; A still sends no /cursor.
    A.port.set('notes/b.md', new TextEncoder().encode('beta'))
    countsA.commit = 0
    countsA.cursor = 0
    const rA2 = await A.engine.syncHubPeer(peerA, aT, true)
    expect(rA2.ok, rA2.error).toBe(true)
    expect(countsA.commit).toBe(1)
    expect(countsA.cursor).toBe(0)
    st = await deviceStatus(env)
    expect(st.seq).toBe(3)
    expect(cursorOf(st, 'device-a')).toBe(3)

    // B pulls the new file (0 ops) and confirms seq 3 via /cursor.
    countsB.commit = 0
    countsB.cursor = 0
    const rB3 = await B.engine.syncHubPeer(peerB, bT, true)
    expect(rB3.ok, rB3.error).toBe(true)
    expect(rB3.pulled).toBe(1)
    expect(countsB.commit).toBe(0)
    expect(countsB.cursor).toBe(1)
    st = await deviceStatus(env)
    expect(st.seq).toBe(3)
    expect(cursorOf(st, 'device-b')).toBe(3)
  })

  it('conflicts and failed cursor confirmations do not advance cursor or fail the sync; next clean sync confirms', async () => {
    const setup = await setupSynced({ 'notes/c.md': 'base' })
    const { env, A, B, aT, bT, peerA, peerB, countsB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    expect(cursorOf(await deviceStatus(env), 'device-b')).toBe(2)

    A.port.set('notes/c.md', new TextEncoder().encode('A edit'))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true) // seq 3
    B.port.set('notes/c.md', new TextEncoder().encode('B edit'))
    countsB.cursor = 0
    const conflict = await B.engine.syncHubPeer(peerB, bT, true)
    expect(conflict.ok).toBe(true)
    expect(conflict.conflicts).toBe(1)
    expect(countsB.cursor).toBe(0) // conflicts > 0 → no confirmCursor call
    let st = await deviceStatus(env)
    expect(st.seq).toBe(3)
    expect(cursorOf(st, 'device-b')).toBe(2)

    // Resolve by keeping remote: pending put is identical to head (0 ops), clean sync confirms seq 3.
    const item = B.engine.listConflicts().find((c) => c.path === 'notes/c.md' && c.status === 'open')!
    await B.engine.resolveFileConflict(item.id, 'remote')
    countsB.cursor = 0
    const resolved = await B.engine.syncHubPeer(peerB, bT, true)
    expect(resolved.ok, resolved.error).toBe(true)
    expect(resolved.conflicts).toBe(0)
    expect(countsB.cursor).toBe(1)
    st = await deviceStatus(env)
    expect(cursorOf(st, 'device-b')).toBe(3)
    expect(bT.lastConfirmedSeq).toBe(3)

    // A adds a new file (seq 4). B pulls it while /cursor fails: sync still succeeds and baseline advances,
    // but server cursor stays 3; the next clean sync re-confirms and advances to 4.
    A.port.set('notes/d.md', new TextEncoder().encode('delta'))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true) // seq 4
    const originalConfirm = bT.confirmCursor.bind(bT)
    bT.confirmCursor = async (): Promise<void> => {
      throw new SyncHttpError('network')
    }
    countsB.cursor = 0
    const bestEffort = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bestEffort.ok, bestEffort.error).toBe(true)
    expect(bestEffort.pulled).toBe(1)
    expect(B.port.text('notes/d.md')).toBe('delta')
    expect(B.state.peers[peerB.id]?.files['notes/d.md']).toMatch(/^[0-9a-f]{64}$/)
    st = await deviceStatus(env)
    expect(st.seq).toBe(4)
    expect(cursorOf(st, 'device-b')).toBe(3) // cursor POST was swallowed (but engine best-effort continued)
    expect(countsB.commit).toBe(0)
    bT.confirmCursor = originalConfirm
    countsB.cursor = 0
    const reconfirm = await B.engine.syncHubPeer(peerB, bT, true)
    expect(reconfirm.ok, reconfirm.error).toBe(true)
    expect(reconfirm.conflicts).toBe(0)
    expect(countsB.cursor).toBe(1)
    st = await deviceStatus(env)
    expect(cursorOf(st, 'device-b')).toBe(4)
  })
})

describe('H4 hub deletion guard confirm / keep', () => {
  async function status(env: Env): Promise<any> {
    const res = await fetch(`${env.baseUrl}/bz/v1/admin/vaults/${env.vaultId}/status`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    expect(res.status).toBe(200)
    return await res.json()
  }
  async function blockedSetup(): Promise<{
    env: Env; A: Device; B: Device; aT: HubPeerTransport; bT: HubPeerTransport
    peerA: PeerConfig; peerB: PeerConfig; batchId: string; beforeSeq: number
  }> {
    const seed: Record<string, string> = {}
    for (let i = 0; i < 12; i++) seed[`notes/f${String(i).padStart(2, '0')}.md`] = `file ${i}\n`
    const setup = await setupSynced(seed)
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    B.settings.deleteGuardPercent = 50
    B.settings.deleteGuardMin = 5
    // A deletes 8 of 12 files (its own delete guard is off in makeDevice).
    for (let i = 0; i < 8; i++) A.port.files.delete(`notes/f${String(i).padStart(2, '0')}.md`)
    const aRep = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aRep.ok, aRep.error).toBe(true)
    expect(aRep.deletedRemote).toBe(8)
    const beforeSeq = (await headJson(env, env.tokenA)).seq
    const bRep = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bRep.ok).toBe(false)
    expect(bRep.error).toBe('delete-guard')
    // Nothing deleted locally yet, batch recorded, hub tombstones remain, cursor not advanced past the blocked seq.
    for (let i = 0; i < 12; i++) expect(B.port.files.has(`notes/f${String(i).padStart(2, '0')}.md`)).toBe(true)
    const batches = B.engine.listDeletionBatches().filter((b) => b.direction === 'remote' && b.peerId === peerB.id)
    expect(batches).toHaveLength(1)
    expect(batches[0]!.files).toHaveLength(8)
    expect(batches[0]!.count).toBe(8)
    const st = await status(env)
    expect(st.seq).toBe(beforeSeq)
    expect(st.devices.find((d: { deviceId: string }) => d.deviceId === 'device-b').cursor).toBeLessThan(beforeSeq)
    return { env, A, B, aT, bT, peerA, peerB, batchId: batches[0]!.id, beforeSeq }
  }

  it('confirmDeletionBatch(id, hubTransport) re-reads hub, trashes the approved files and the next sync converges + confirms cursor', async () => {
    const { env, B, bT, peerB, batchId, beforeSeq } = await blockedSetup()
    const ok = await B.engine.confirmDeletionBatch(batchId, bT)
    expect(ok).toBe(true)
    for (let i = 0; i < 8; i++) expect(B.port.files.has(`notes/f${String(i).padStart(2, '0')}.md`)).toBe(false)
    for (let i = 8; i < 12; i++) expect(B.port.files.has(`notes/f${String(i).padStart(2, '0')}.md`)).toBe(true)
    expect(B.engine.listDeletionBatches().find((b) => b.id === batchId)).toBeUndefined()
    const res = await B.engine.syncHubPeer(peerB, bT, true)
    expect(res.ok, res.error).toBe(true)
    expect(res.conflicts).toBe(0)
    const st = await status(env)
    expect(st.seq).toBe(beforeSeq)
    expect(st.devices.find((d: { deviceId: string }) => d.deviceId === 'device-b').cursor).toBe(beforeSeq)
  })

  it('keepDeletionBatch(id, hubTransport) keeps local files, queues resolved pending pushes, resurrects hub entries via commitPending and reaches A', async () => {
    const { env, A, B, aT, bT, peerA, peerB, batchId } = await blockedSetup()
    const ok = await B.engine.keepDeletionBatch(batchId, bT)
    expect(ok).toBe(true)
    expect(B.engine.listDeletionBatches().find((b) => b.id === batchId)).toBeUndefined()
    for (let i = 0; i < 12; i++) expect(B.port.files.has(`notes/f${String(i).padStart(2, '0')}.md`)).toBe(true)
    const queued = B.state.pendingPush.filter((p) => p.peerId === peerB.id && p.kind === 'file')
    expect(queued).toHaveLength(8)
    expect(queued.every((p) => p.resolved === true)).toBe(true)

    const res = await B.engine.syncHubPeer(peerB, bT, true)
    expect(res.ok, res.error).toBe(true)
    expect(res.conflicts).toBe(0)
    const hd = await headJson(env, env.tokenA)
    const live = hd.entries.filter((e: { key: string; deleted: boolean }) => e.key !== '_vaultmeta' && !e.deleted)
    expect(live).toHaveLength(12)
    expect(hd.entries.filter((e: { key: string; deleted: boolean }) => e.key !== '_vaultmeta' && e.deleted)).toHaveLength(0)
    for (let i = 0; i < 12; i++) expect(B.port.files.has(`notes/f${String(i).padStart(2, '0')}.md`)).toBe(true)

    // A deleted these 8 locally; after B's keep resurrects them on the hub, A pulls them back.
    const aRes = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aRes.ok, aRes.error).toBe(true)
    for (let i = 0; i < 8; i++) expect(A.port.files.has(`notes/f${String(i).padStart(2, '0')}.md`)).toBe(true)
    const st = await status(env)
    expect(st.devices.find((d: { deviceId: string }) => d.deviceId === 'device-b').cursor).toBe(st.seq)
  })
})

describe('H4 multi-device convergence', () => {
  async function addDeviceC(env: Env): Promise<{
    C: Device
    cT: HubPeerTransport
    peerC: PeerConfig
  }> {
    const reg = await fetch(`${env.baseUrl}/bz/v1/admin/vaults/${env.vaultId}/devices`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'device-c', platform: 'mobile' }),
    })
    expect(reg.status).toBe(200)
    const tokenC = ((await reg.json()) as { deviceToken: string }).deviceToken
    const cT = makeTransport(env, tokenC, countingFetch().fetchImpl)
    const C = makeDevice('device-c', {})
    await C.engine.init()
    return { C, cT, peerC: peer(env, tokenC) }
  }

  const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

  it('A/B/C concurrently create different files: every commit succeeds and each device converges on all edits', async () => {
    const setup = await setupSynced({ 'notes/base.md': 'base\n' })
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    const { C, cT, peerC } = await addDeviceC(env)
    expect((await C.engine.syncHubPeer(peerC, cT, true)).ok).toBe(true)

    for (const [device, path, text] of [
      [A, 'notes/a.md', 'A edit\n'],
      [B, 'notes/b.md', 'B edit\n'],
      [C, 'notes/c.md', 'C edit\n'],
    ] as const) {
      device.port.set(path, enc(text))
    }
    const beforeSeq = (await headJson(env, env.tokenA)).seq
    const reports = await Promise.all([
      A.engine.syncHubPeer(peerA, aT, true),
      B.engine.syncHubPeer(peerB, bT, true),
      C.engine.syncHubPeer(peerC, cT, true),
    ])
    for (const report of reports) {
      expect(report.ok, report.error).toBe(true)
      expect(report.conflicts).toBe(0)
    }
    expect((await headJson(env, env.tokenA)).seq).toBe(beforeSeq + 3)

    for (const [device, transport, peerCfg] of [
      [A, aT, peerA],
      [B, bT, peerB],
      [C, cT, peerC],
    ] as const) {
      expect((await device.engine.syncHubPeer(peerCfg, transport, true)).ok).toBe(true)
    }
    for (const device of [A, B, C]) {
      for (const [path, text] of [
        ['notes/base.md', 'base\n'],
        ['notes/a.md', 'A edit\n'],
        ['notes/b.md', 'B edit\n'],
        ['notes/c.md', 'C edit\n'],
      ] as const) {
        expect(device.port.text(path), `${device.id}:${path}`).toBe(text)
      }
    }
    const st = (await (
      await fetch(`${env.baseUrl}/bz/v1/admin/vaults/${env.vaultId}/status`, {
        headers: { authorization: `Bearer ${ADMIN}` },
      })
    ).json()) as { seq: number; devices: Array<{ deviceId: string; cursor: number }> }
    const headSeq = (await headJson(env, env.tokenA)).seq
    expect(st.seq).toBe(headSeq)
    for (const deviceId of ['device-a', 'device-b', 'device-c']) {
      expect(st.devices.find((d) => d.deviceId === deviceId)?.cursor, deviceId).toBe(headSeq)
    }
  })

  it('offline B keeps its edit and merges it with A/C changes when it returns; all three devices converge', async () => {
    const shared = 'line one\nline two\nline three\nline four\nline five\n'
    const setup = await setupSynced({ 'notes/shared.md': shared })
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    const { C, cT, peerC } = await addDeviceC(env)
    expect((await C.engine.syncHubPeer(peerC, cT, true)).ok).toBe(true)

    // B edits line five while offline.
    B.port.set('notes/shared.md', enc(shared.replace('line five', 'B offline edit five')))
    // A edits a different line and adds a file; C pulls and adds its own file.
    A.port.set('notes/shared.md', enc(shared.replace('line one', 'A edit one')))
    A.port.set('notes/a-new.md', enc('A new\n'))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await C.engine.syncHubPeer(peerC, cT, true)).ok).toBe(true)
    C.port.set('notes/c-new.md', enc('C new\n'))
    expect((await C.engine.syncHubPeer(peerC, cT, true)).ok).toBe(true)

    // B comes back: its local edit is preserved, A's edit is merged, C's file is pulled,
    // and the merged shared file is committed for A/C to pick up.
    const bBack = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bBack.ok, bBack.error).toBe(true)
    expect(bBack.conflicts).toBe(0)
    expect(B.port.text('notes/shared.md')).toContain('A edit one')
    expect(B.port.text('notes/shared.md')).toContain('B offline edit five')
    expect(B.port.text('notes/a-new.md')).toBe('A new\n')
    expect(B.port.text('notes/c-new.md')).toBe('C new\n')

    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await C.engine.syncHubPeer(peerC, cT, true)).ok).toBe(true)
    for (const device of [A, B, C]) {
      expect(device.port.text('notes/shared.md')).toBe(B.port.text('notes/shared.md'))
      expect(device.port.text('notes/a-new.md')).toBe('A new\n')
      expect(device.port.text('notes/c-new.md')).toBe('C new\n')
    }
  })

  it('both devices delete the same file: the second sync converges without conflict or resurrection', async () => {
    const setup = await setupSynced({ 'notes/both.md': 'same base\n' })
    const { env, A, B, aT, bT, peerA, peerB } = setup
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    A.port.files.delete('notes/both.md')
    B.port.files.delete('notes/both.md')
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    const bDel = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bDel.ok, bDel.error).toBe(true)
    expect(bDel.conflicts).toBe(0)
    expect(A.port.files.has('notes/both.md')).toBe(false)
    expect(B.port.files.has('notes/both.md')).toBe(false)
    const aAgain = await A.engine.syncHubPeer(peerA, aT, true)
    const bAgain = await B.engine.syncHubPeer(peerB, bT, true)
    expect(aAgain.ok, aAgain.error).toBe(true)
    expect(bAgain.ok, bAgain.error).toBe(true)
    expect(aAgain.conflicts + bAgain.conflicts).toBe(0)
    const hd = await headJson(env, env.tokenA)
    expect(hd.entries.filter((e: { key: string; deleted: boolean }) => e.key !== '_vaultmeta' && e.deleted)).toHaveLength(1)
  })
})

describe('H5 remote record collection discovery', () => {
  const ledger = 'bz-bill/txns/2026-12.jsonl'
  const collection = 'bz-bill:txns/2026-12.jsonl'
  const enc = (text: string): Uint8Array => new TextEncoder().encode(text)
  const row = (id: string, note: string, updatedAt: number): string =>
    JSON.stringify({ id, amount: -100 * updatedAt, note, updatedAt }) + '\n'

  it('an empty bz-bill device discovers the collection from hub data entries and writes the JSONL file', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, countingFetch().fetchImpl)
    const bT = makeTransport(env, env.tokenB, countingFetch().fetchImpl)
    expect((await aT.bootstrapVaultMeta({ name: 'H5 record vault', createdAt: 1_800_000_000_000 })).created).toBe(true)
    const A = makeDevice('device-a', { [ledger]: row('t1', 'lunch', 1) })
    const B = makeDevice('device-b', {})
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok, 'A push').toBe(true)
    expect(A.state.data[collection]?.t1).toBeTruthy()
    expect(B.state.data[collection]).toBeUndefined()

    const bPull = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bPull.ok, bPull.error).toBe(true)
    expect(bPull.conflicts).toBe(0)
    expect(B.state.data[collection]?.t1).toMatch(/^[0-9a-f]{64}$/)
    expect(B.port.text(ledger)).toContain('"note":"lunch"')
    expect(B.port.text(ledger)).toContain('"amount":-100')

    // B adds a second record to the newly discovered local collection; A pulls it.
    B.port.set(ledger, enc(B.port.text(ledger) + row('t2', 'coffee', 2)))
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok, 'B push').toBe(true)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok, 'A pull').toBe(true)
    expect(A.state.data[collection]?.t2).toMatch(/^[0-9a-f]{64}$/)
    expect(A.state.data[collection]?.t1).toMatch(/^[0-9a-f]{64}$/)
    expect(A.port.text(ledger)).toContain('"note":"coffee"')
    const hd = await headJson(env, env.tokenA)
    const files = Object.keys((await aT.state()).files)
    expect(files).not.toContain(ledger)
    expect(hd.entries.some((e: { deleted: boolean }) => !e.deleted)).toBe(true)
  })

  it('an empty bz-reader device discovers the shelf, writes it back, and unions new highlights', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, countingFetch().fetchImpl)
    const bT = makeTransport(env, env.tokenB, countingFetch().fetchImpl)
    expect((await aT.bootstrapVaultMeta({ name: 'H5 reader vault', createdAt: 1_800_000_000_000 })).created).toBe(true)
    const readerPath = 'bz-reader/storage/bz-reader.json'
    const highlight = (id: string, text: string, at: number): Record<string, unknown> => ({ id, text, comment: '', createdAt: at })
    const shelf = (highlights: Array<Record<string, unknown>>, updatedAt: number): string =>
      JSON.stringify({
        version: 1,
        schemaVersion: 4,
        prefs: { fontSize: 18 },
        books: [{
          id: 'b1',
          meta: { title: 'Reader Book' },
          notes: { highlights, excerpts: [], bookmarks: [] },
          reading: { stats: { lastReadTime: 1 }, sessions: [] },
          updatedAt,
        }],
      })
    const A = makeDevice('device-a', { [readerPath]: shelf([highlight('h1', 'one', 1)], 100) })
    const B = makeDevice('device-b', {})
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok, 'A push').toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok, 'B pull').toBe(true)
    expect(B.state.data['bz-reader:books']?.b1).toMatch(/^[0-9a-f]{64}$/)
    expect(B.port.text(readerPath)).toContain('Reader Book')
    expect(B.port.text(readerPath)).toContain('"text": "one"')

    const bShelf = JSON.parse(B.port.text(readerPath)) as { books: Array<Record<string, any>> }
    bShelf.books[0]!.notes.highlights.push(highlight('h2', 'two', 2))
    bShelf.books[0]!.updatedAt = 200
    B.port.set(readerPath, enc(JSON.stringify(bShelf)))
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok, 'B union push').toBe(true)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok, 'A union pull').toBe(true)
    const aBook = JSON.parse(A.port.text(readerPath)) as { books: Array<Record<string, any>> }
    const ids = (aBook.books[0]!.notes.highlights as Array<Record<string, unknown>>).map((item) => item.id)
    expect(ids).toEqual(['h1', 'h2'])
    expect(aBook.books[0]!.notes.highlights[1]!.text).toBe('two')
  })

  it('bz-bill devices auto-merge different fields of the same record without a conflict', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, countingFetch().fetchImpl)
    const bT = makeTransport(env, env.tokenB, countingFetch().fetchImpl)
    expect((await aT.bootstrapVaultMeta({ name: 'H5 bill merge vault', createdAt: 1_800_000_000_000 })).created).toBe(true)
    const base = { id: 't1', amount: -100, note: 'base', updatedAt: 1 }
    const A = makeDevice('device-a', { [ledger]: `${JSON.stringify(base)}\n` })
    const B = makeDevice('device-b', {})
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    const rowOf = (port: MemoryPort): Record<string, unknown> =>
      JSON.parse(port.text(ledger).trim().split('\n')[0]!) as Record<string, unknown>
    expect(rowOf(B.port)).toMatchObject({ amount: -100, note: 'base' })

    A.port.set(ledger, enc(`${JSON.stringify({ ...base, amount: -200, updatedAt: 2 })}\n`))
    B.port.set(ledger, enc(`${JSON.stringify({ ...base, note: 'edited by B', updatedAt: 2 })}\n`))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    const merged = await B.engine.syncHubPeer(peerB, bT, true)
    expect(merged.ok, merged.error).toBe(true)
    expect(merged.conflicts).toBe(0)
    expect(rowOf(B.port)).toMatchObject({ amount: -200, note: 'edited by B', updatedAt: 2 })
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect(rowOf(A.port)).toMatchObject({ amount: -200, note: 'edited by B', updatedAt: 2 })
  })
})

describe('H5 records through hub: concurrency, conflicts, undo, scale and boundaries', () => {
  const ledger = 'bz-bill/txns/2026-12.jsonl'
  const collection = 'bz-bill:txns/2026-12.jsonl'
  const enc = (text: string): Uint8Array => new TextEncoder().encode(text)
  const line = (record: Record<string, unknown>): string => `${JSON.stringify(record)}\n`
  const rowsOf = (port: MemoryPort): Array<Record<string, any>> =>
    port.text(ledger).trim().split('\n').map((text) => JSON.parse(text) as Record<string, any>)
  const idsOf = (port: MemoryPort): string[] => rowsOf(port).map((row) => row.id as string)
  const rowOf = (port: MemoryPort, id: string): Record<string, any> => rowsOf(port).find((row) => row.id === id)!
  const openRecords = (device: Device): ReturnType<Device['engine']['listConflicts']> =>
    device.engine.listConflicts().filter((item) => item.kind === 'record' && item.status === 'open')
  const bootMeta = async (transport: HubPeerTransport, name: string): Promise<void> => {
    expect((await transport.bootstrapVaultMeta({ name, createdAt: 1_800_000_000_000 })).created).toBe(true)
  }

  it('two devices adding different bill records while apart keep both records and existing rows', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, countingFetch().fetchImpl)
    const bT = makeTransport(env, env.tokenB, countingFetch().fetchImpl)
    await bootMeta(aT, 'H5 concurrent add vault')
    const t1 = { id: 't1', amount: -100, note: 'lunch', updatedAt: 1 }
    const A = makeDevice('device-a', { [ledger]: line(t1) })
    const B = makeDevice('device-b', {})
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    expect(idsOf(B.port)).toEqual(['t1'])

    // Without syncing in between: A adds a new record and B adds a different one.
    A.port.set(ledger, enc(line(t1) + line({ id: 't2', amount: -200, note: 'A coffee', updatedAt: 2 })))
    B.port.set(ledger, enc(B.port.text(ledger) + line({ id: 't3', amount: -300, note: 'B taxi', updatedAt: 3 })))
    const aPush = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aPush.ok, aPush.error).toBe(true)
    const bSync = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bSync.ok, bSync.error).toBe(true)
    expect(bSync.conflicts).toBe(0)
    const aPull = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aPull.ok, aPull.error).toBe(true)
    expect(aPull.conflicts).toBe(0)

    expect(idsOf(A.port).sort()).toEqual(['t1', 't2', 't3'])
    expect(idsOf(B.port).sort()).toEqual(['t1', 't2', 't3'])
    expect(rowOf(A.port, 't1')).toMatchObject({ amount: -100, note: 'lunch' })
    expect(rowOf(A.port, 't2')).toMatchObject({ amount: -200, note: 'A coffee' })
    expect(rowOf(A.port, 't3')).toMatchObject({ amount: -300, note: 'B taxi' })
    expect(rowOf(B.port, 't2')).toMatchObject({ amount: -200, note: 'A coffee' })
    expect(rowOf(B.port, 't3')).toMatchObject({ amount: -300, note: 'B taxi' })
    expect(openRecords(A)).toHaveLength(0)
    expect(openRecords(B)).toHaveLength(0)
  })

  it('conflicts on two fields resolve independently per field and converge on both devices', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, countingFetch().fetchImpl)
    const bT = makeTransport(env, env.tokenB, countingFetch().fetchImpl)
    await bootMeta(aT, 'H5 per-field resolve vault')
    const base = { id: 't1', amount: -100, note: 'base', updatedAt: 1 }
    const A = makeDevice('device-a', { [ledger]: line(base) })
    const B = makeDevice('device-b', {})
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)

    // Same updatedAt on both sides → both amount and note are real field conflicts.
    A.port.set(ledger, enc(line({ ...base, amount: -200, note: 'A note', updatedAt: 2 })))
    B.port.set(ledger, enc(line({ ...base, amount: -300, note: 'B note', updatedAt: 2 })))
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    const first = await B.engine.syncHubPeer(peerB, bT, true)
    expect(first.ok, first.error).toBe(true)
    expect(first.conflicts).toBeGreaterThan(0)
    const conflict = openRecords(B).find((item) => item.recordId === 't1')!
    expect(conflict).toBeTruthy()
    expect(conflict.reason).toBe('field-conflict')
    expect([...(conflict.fields ?? [])].sort()).toEqual(['amount', 'note'])

    // 逐字段：金额取远端 A 的，备注取本地 B 的。
    await B.engine.resolveRecordConflict(conflict.id, { amount: 'remote', note: 'local' })
    const res = await B.engine.syncHubPeer(peerB, bT, true)
    expect(res.ok, res.error).toBe(true)
    expect(res.conflicts).toBe(0)
    expect(rowOf(B.port, 't1')).toMatchObject({ amount: -200, note: 'B note', updatedAt: 2 })
    expect(B.engine.listConflicts().find((item) => item.id === conflict.id)?.status).toBe('resolved')
    const aFinal = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aFinal.ok, aFinal.error).toBe(true)
    expect(rowOf(A.port, 't1')).toMatchObject({ amount: -200, note: 'B note', updatedAt: 2 })
    expect(openRecords(A)).toHaveLength(0)
    expect(openRecords(B)).toHaveLength(0)
  })

  it('a deleted bill record can be re-added (undo) and the restored record propagates back', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, countingFetch().fetchImpl)
    const bT = makeTransport(env, env.tokenB, countingFetch().fetchImpl)
    await bootMeta(aT, 'H5 record undo vault')
    const t1 = { id: 't1', amount: -100, note: 'lunch', updatedAt: 1 }
    const t2 = { id: 't2', amount: -200, note: 'coffee', updatedAt: 2 }
    const A = makeDevice('device-a', { [ledger]: line(t1) + line(t2) })
    const B = makeDevice('device-b', {})
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    expect(idsOf(B.port).sort()).toEqual(['t1', 't2'])

    // B deletes t1 locally; the deletion propagates to A.
    B.port.set(ledger, enc(line(t2)))
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect(idsOf(A.port)).toEqual(['t2'])
    expect(A.state.data[collection]?.['t1']).toBeUndefined()

    // A re-adds the same record id (undo) with new content; B must see it again.
    const restored = { id: 't1', amount: -150, note: 'restored', updatedAt: 5 }
    A.port.set(ledger, enc(A.port.text(ledger) + line(restored)))
    const aUndo = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aUndo.ok, aUndo.error).toBe(true)
    expect(aUndo.conflicts).toBe(0)
    const bBack = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bBack.ok, bBack.error).toBe(true)
    expect(bBack.conflicts).toBe(0)
    expect(idsOf(B.port).sort()).toEqual(['t1', 't2'])
    expect(rowOf(B.port, 't1')).toMatchObject({ amount: -150, note: 'restored', updatedAt: 5 })
    expect(B.state.data[collection]?.['t1']).toMatch(/^[0-9a-f]{64}$/)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect(idsOf(A.port).sort()).toEqual(['t1', 't2'])
    expect(openRecords(A)).toHaveLength(0)
    expect(openRecords(B)).toHaveLength(0)
  })

  it('a 150-record bill collection round-trips through a paged head without loss', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, countingFetch().fetchImpl, { headLimit: 25 })
    const bT = makeTransport(env, env.tokenB, countingFetch().fetchImpl, { headLimit: 25 })
    await bootMeta(aT, 'H5 large vault')
    const rows = Array.from({ length: 150 }, (_, i) =>
      line({ id: `r${String(i).padStart(3, '0')}`, amount: -(i + 1), note: `row ${i}`, updatedAt: i + 1 }),
    ).join('')
    const A = makeDevice('device-a', { [ledger]: rows })
    const B = makeDevice('device-b', {})
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    const aPush = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aPush.ok, aPush.error).toBe(true)
    const bPull = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bPull.ok, bPull.error).toBe(true)
    expect(bPull.conflicts).toBe(0)
    expect(Object.keys(B.state.data[collection] ?? {})).toHaveLength(150)
    expect(idsOf(B.port)).toHaveLength(150)
    expect(rowOf(B.port, 'r000')).toMatchObject({ amount: -1, note: 'row 0' })
    expect(rowOf(B.port, 'r149')).toMatchObject({ amount: -150, note: 'row 149' })

    const aNoop = await A.engine.syncHubPeer(peerA, aT, true)
    expect(aNoop.ok, aNoop.error).toBe(true)
    expect(aNoop.conflicts).toBe(0)
    const hd = await headJson(env, env.tokenA)
    expect(hd.entries.filter((item: { deleted: boolean }) => !item.deleted).length).toBeGreaterThanOrEqual(151)
  }, 60_000)

  it('discovers fixed, dropped and reader collections under custom data roots, and safely ignores unknown keys', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, countingFetch().fetchImpl)
    const bT = makeTransport(env, env.tokenB, countingFetch().fetchImpl)
    await bootMeta(aT, 'H5 discovery boundary vault')
    const known: Array<[string, string, Record<string, unknown>]> = [
      ['bz-bill:rules.jsonl', 'rule-1', { id: 'rule-1', name: 'dining', updatedAt: 1 }],
      ['bz-bill:dropped/2026-11.jsonl', 'drop-1', { id: 'drop-1', note: 'bad row', updatedAt: 2 }],
      ['bz-reader:books', 'b1', { id: 'b1', meta: { title: 'Custom Shelf' }, notes: { highlights: [], excerpts: [], bookmarks: [] }, reading: {}, updatedAt: 3 }],
    ]
    const ignored: Array<[string, string, Record<string, unknown>]> = [
      ['bz-bill:raw/2026-12.jsonl', 'raw-1', { id: 'raw-1' }],
      ['bz-bill:txns/2026-1.jsonl', 'bad-month', { id: 'bad-month' }],
      ['bz-bill:../escape', 'escape', { id: 'escape' }],
      ['bz-reader:other', 'other-1', { id: 'other-1' }],
      ['bz-unknown:books', 'unknown-1', { id: 'unknown-1' }],
    ]
    await aT.state()
    for (const [key, id, record] of [...known, ...ignored]) await aT.putData(key, [{ id, record }])
    const bucket: Record<string, Record<string, string>> = {}
    for (const [key, id, record] of [...known, ...ignored]) {
      bucket[key] ??= {}
      bucket[key]![id] = hashRecord(record)
    }
    await aT.commit({ peerId: 'device-a', files: {}, data: bucket, dataDeleted: {} })

    const B = makeDevice('device-b', {
      '.obsidian/plugins/bz-bill/data.json': JSON.stringify({ dataRoot: 'ledger-custom' }),
      '.obsidian/plugins/bz-reader/data.json': JSON.stringify({ dataDir: 'reader-custom' }),
    })
    await B.engine.init()
    const peerB = peer(env, env.tokenB)
    const pulled = await B.engine.syncHubPeer(peerB, bT, true)
    expect(pulled.ok, pulled.error).toBe(true)
    expect(pulled.conflicts).toBe(0)
    expect(B.port.text('ledger-custom/rules.jsonl')).toContain('"name":"dining"')
    expect(B.port.text('ledger-custom/dropped/2026-11.jsonl')).toContain('"note":"bad row"')
    expect(B.port.text('reader-custom/bz-reader.json')).toContain('Custom Shelf')
    expect(B.state.data['bz-bill:rules.jsonl']?.['rule-1']).toMatch(/^[0-9a-f]{64}$/)
    expect(B.state.data['bz-bill:dropped/2026-11.jsonl']?.['drop-1']).toMatch(/^[0-9a-f]{64}$/)
    expect(B.state.data['bz-reader:books']?.['b1']).toMatch(/^[0-9a-f]{64}$/)
    for (const [key] of ignored) {
      expect(B.state.data[key]).toBeUndefined()
      expect(B.state.dataFiles[key]).toBeUndefined()
    }
    expect([...B.port.files.keys()].filter((path) => !path.startsWith('.obsidian/')).sort()).toEqual([
      'ledger-custom/dropped/2026-11.jsonl',
      'ledger-custom/rules.jsonl',
      'reader-custom/bz-reader.json',
    ])
    // B's commit must leave every unknown remote entry untouched on the hub.
    const after = await headJson(env, env.tokenA)
    for (const [key, id] of ignored) {
      const entryKey = await hubEntryKey(env.vk, hubRecordLogicalKey(key, id))
      const entry = after.entries.find((item: { key: string }) => item.key === entryKey)
      expect(entry, `${key}#${id} kept on hub`).toBeTruthy()
      expect(entry).toMatchObject({ deleted: false })
    }
  })

  it('reader merges concurrent edits across books, unions note arrays and keeps the newer reading progress', async () => {
    const env = await newEnv()
    const aT = makeTransport(env, env.tokenA, countingFetch().fetchImpl)
    const bT = makeTransport(env, env.tokenB, countingFetch().fetchImpl)
    await bootMeta(aT, 'H5 reader merge vault')
    const readerPath = 'bz-reader/storage/bz-reader.json'
    const book = (id: string, title: string): Record<string, any> => ({
      id,
      meta: { title },
      notes: { highlights: [], excerpts: [], bookmarks: [] },
      reading: { stats: { lastReadTime: 100 }, sessions: [] },
      updatedAt: 10,
    })
    const shelf = (books: Array<Record<string, any>>): string =>
      JSON.stringify({ version: 1, schemaVersion: 4, prefs: { fontSize: 18 }, books })
    const readBooks = (port: MemoryPort): Array<Record<string, any>> =>
      (JSON.parse(port.text(readerPath)) as { books: Array<Record<string, any>> }).books
    const A = makeDevice('device-a', { [readerPath]: shelf([book('b1', 'First Book'), book('b2', 'Second Book')]) })
    const B = makeDevice('device-b', {})
    await A.engine.init()
    await B.engine.init()
    const peerA = peer(env, env.tokenA)
    const peerB = peer(env, env.tokenB)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    expect((await B.engine.syncHubPeer(peerB, bT, true)).ok).toBe(true)
    expect(readBooks(B.port).map((item) => item.id as string).sort()).toEqual(['b1', 'b2'])

    // A: bookmark + newer reading progress on b1. B: highlight + excerpt on b1 and a brand-new book b3.
    const aBooks = readBooks(A.port)
    const aBook = aBooks.find((item) => item.id === 'b1')!
    aBook.notes.bookmarks = [{ id: 'bm1', createdAt: 5, label: 'A bookmark' }]
    aBook.reading = { stats: { lastReadTime: 300 }, sessions: [] }
    aBook.updatedAt = 20
    A.port.set(readerPath, enc(shelf(aBooks)))
    const bBooks = readBooks(B.port)
    const bBook = bBooks.find((item) => item.id === 'b1')!
    bBook.notes.highlights = [{ id: 'h9', text: 'B highlight', createdAt: 6 }]
    bBook.notes.excerpts = [{ id: 'ex1', text: 'B excerpt', createdAt: 7 }]
    bBook.reading = { stats: { lastReadTime: 200 }, sessions: [] }
    bBook.updatedAt = 20
    bBooks.push(book('b3', 'Third Book'))
    B.port.set(readerPath, enc(shelf(bBooks)))

    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)
    const bSync = await B.engine.syncHubPeer(peerB, bT, true)
    expect(bSync.ok, bSync.error).toBe(true)
    expect(bSync.conflicts).toBe(0)
    expect((await A.engine.syncHubPeer(peerA, aT, true)).ok).toBe(true)

    for (const device of [A, B]) {
      const books = readBooks(device.port)
      expect(books.map((item) => item.id as string).sort()).toEqual(['b1', 'b2', 'b3'])
      const b1 = books.find((item) => item.id === 'b1')!
      expect((b1.notes.highlights as Array<{ id: string }>).map((item) => item.id)).toEqual(['h9'])
      expect((b1.notes.excerpts as Array<{ id: string }>).map((item) => item.id)).toEqual(['ex1'])
      expect((b1.notes.bookmarks as Array<{ id: string }>).map((item) => item.id)).toEqual(['bm1'])
      expect(b1.reading.stats.lastReadTime).toBe(300)
      expect(b1.updatedAt).toBe(20)
    }
    expect(openRecords(A)).toHaveLength(0)
    expect(openRecords(B)).toHaveLength(0)
  })
})
