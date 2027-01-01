import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SyncEngine, type EngineClock, type EngineDeps } from '../src/core/engine'
import { ManualClock } from './helpers/manual-clock'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import type { Manifest, Settings, SyncState } from '../src/core/types'
import { groupVersionEntries, planGroupRestore } from '../src/core/version-groups'
import { MemoryPort } from './helpers/memory-port'
import { PluginStore } from '../src/platform/storage'
import { keyIdOf, startSyncServer, type SyncServer } from '../src/platform/server'
import { BasePeerClient, type BaseClientOptions, type HttpFn, type PeerTransport } from '../src/platform/client'
import { SyncHttpError } from '../src/platform/client'
import { SyncLock } from '../src/platform/sync-lock'
import { peerConnectionState } from '../src/core/diagnosis'
import { sha256 } from '../src/core/hash'
import { toBase64 } from '../src/core/bytes'
import { backupFilePathFor, tempFilePathFor } from '../src/platform/atomic-file'
import type { DownloadResumeStore } from '../src/platform/download-resume'

const httpFn: HttpFn = async (req) => {
  const res = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body })
  return { status: res.status, text: await res.text() }
}

class Node {
  port: MemoryPort
  state: SyncState
  settings: Settings
  engine: SyncEngine
  server: SyncServer | null = null
  syncLock = new SyncLock()
  id: string

  constructor(
    id: string,
    seed: Record<string, string> = {},
    opts: {
      clock?: EngineClock
      isForeground?: () => boolean
      createWsClient?: EngineDeps['createWsClient']
      http?: HttpFn
      port?: MemoryPort
    } = {},
  ) {
    this.id = id
    this.port = opts.port ?? new MemoryPort(seed)
    this.state = emptyState(id)
    this.settings = defaultSettings(id)
    this.settings.deviceName = id
    this.settings.encryption = true
    this.settings.syncBillData = true
    this.settings.autoReloadBill = false
    this.engine = new SyncEngine({
      port: this.port,
      store: new PluginStore(this.port, '.obsidian/plugins/bz-sync'),
      configDir: '.obsidian',
      settings: () => this.settings,
      state: this.state,
      saveState: async () => {},
      saveSettings: async () => {},
      http: opts.http ?? httpFn,
      isMobile: false,
      platform: 'desktop',
      deviceName: () => this.settings.deviceName,
      notify: () => {},
      reloadPlugin: async () => {},
      onStatus: () => {},
      log: () => {},
      clock: opts.clock,
      isForeground: opts.isForeground,
      createWsClient: opts.createWsClient,
    })
  }

  async startServer(): Promise<void> {
    this.server = await startSyncServer(
      {
        http,
        deviceId: this.id,
        deviceName: () => this.settings.deviceName,
        platform: 'desktop',
        encryption: true,
        getManifest: () => this.engine.manifest(),
        readFile: (path) => this.port.read(path),
        writeFile: (path, bytes, peerId) => this.engine.applyIncomingFile(path, bytes, peerId),
        deleteFile: (path, peerId) => this.engine.applyIncomingDelete(path, peerId),
        getData: async (collection, ids) => this.engine.incomingData(collection, ids),
        putData: (collection, entries) => this.engine.applyIncomingData(collection, entries),
        commit: (peerId, req) =>
          this.engine.recordPeerCommit(peerId, req.files, req.data, req.dataDeleted),
        getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
        pair: async (info) => ({ token: 'shared-token', peerId: info.deviceId }),
        syncLock: this.syncLock,
        findPeerByKey: (key) => {
          for (const peer of this.settings.peers) {
            if (keyIdOf(peer.token) === key) return { id: peer.id, token: peer.token }
          }
          return null
        },
      },
      0,
    )
  }

  addPeer(peer: { id: string; name: string; address: string; token: string; platform: 'desktop' | 'mobile'; hasServer: boolean; transport?: 'ws' | 'http' }): void {
    this.settings.peers.push({ ...peer, autoSync: true })
    this.state.peers[peer.id] = { name: peer.name, files: {}, data: {}, dataDeleted: {} }
  }

  async init(): Promise<void> {
    await this.engine.init()
  }
}

function text(node: Node, path: string): string {
  return node.port.text(path)
}

async function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function countingHttp(): { http: HttpFn; hosts: string[] } {
  const hosts: string[] = []
  const wrapped: HttpFn = async (req) => {
    hosts.push(new URL(req.url).host)
    return httpFn(req)
  }
  return { http: wrapped, hosts }
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('sync engine', () => {
  let a: Node
  let b: Node

  beforeEach(async () => {
    a = new Node('device-a', { 'notes/a.md': 'line1\nline2\n' })
    b = new Node('device-b')
    await a.init()
    await b.init()
    await a.startServer()
    a.addPeer({ id: 'device-b', name: 'B', address: `127.0.0.1:${a.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: false })
    b.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${a.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: true })
  })

  afterEach(() => {
    a.engine.dispose()
    b.engine.dispose()
    a.server?.close()
    b.server?.close()
  })

  it('inbound commit refreshes lastSuccessAt/lastSeenAt so a passive peer shows online immediately', async () => {
    const peer = a.settings.peers.find((item) => item.id === 'device-b')!
    peer.lastFailure = { code: 'address-invalid', at: 1 }
    const before = Date.now()
    await a.engine.recordPeerCommit('device-b', {}, {}, {})
    expect(peer.lastSyncAt).toBeGreaterThanOrEqual(before)
    expect(peer.lastSeenAt).toBeGreaterThanOrEqual(before)
    expect(peer.lastSuccessAt).toBeGreaterThanOrEqual(before)
    expect(peerConnectionState(peer)).toBe('ok')
  })

  it('pulls a new file and records the baseline', async () => {
    const report = await b.engine.syncPeer('device-a', true)
    expect(report.ok).toBe(true)
    expect(report.pulled).toBe(1)
    expect(text(b, 'notes/a.md')).toBe('line1\nline2\n')
    expect(b.state.peers['device-a']!.files['notes/a.md']).toBe(sha256(new TextEncoder().encode('line1\nline2\n')))
  })

  it('pushes a local edit to the server', async () => {
    await b.engine.syncPeer('device-a', true)
    await b.port.write('notes/a.md', new TextEncoder().encode('line1\nline2 changed\n'))
    await b.engine.scanAll()
    const report = await b.engine.syncPeer('device-a', true)
    expect(report.ok).toBe(true)
    expect(report.pushed).toBe(1)
    expect(text(a, 'notes/a.md')).toBe('line1\nline2 changed\n')
  })

  it('snapshots a deleted local file into version history', async () => {
    await b.engine.syncPeer('device-a', true)
    await a.port.remove('notes/a.md')
    await a.engine.scanAll()

    const report = await b.engine.syncPeer('device-a', true)
    expect(report.ok).toBe(true)
    expect(report.deletedLocal).toBe(1)
    const versions = b.engine.versions.list('notes/a.md')
    expect(versions.some((item) => item.source === 'delete')).toBe(true)
  })

  it('falls back to HTTP and closes the failed WS client', async () => {
    let closed = 0
    const fake = {
      lock: async () => {
        throw new SyncHttpError('network')
      },
      close: () => {
        closed += 1
      },
    } as unknown as PeerTransport
    b.engine.deps.createWsClient = () => fake
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    peer.transport = 'ws'

    const report = await b.engine.syncPeer('device-a', false)
    expect(report.ok).toBe(true)
    expect(report.pulled).toBe(1)
    expect(closed).toBe(1)
    // S2：只对当轮回退 HTTP，首选传输仍是 ws
    expect(peer.transport).toBe('ws')
    expect(text(b, 'notes/a.md')).toBe('line1\nline2\n')
  })

  it('auto-merges non-overlapping edits', async () => {
    await b.engine.syncPeer('device-a', true)
    await a.port.write('notes/a.md', new TextEncoder().encode('LINE1\nline2\n'))
    await b.port.write('notes/a.md', new TextEncoder().encode('line1\nline2 changed\n'))
    await a.engine.scanAll()
    await b.engine.scanAll()
    const report = await b.engine.syncPeer('device-a', true)
    expect(report.ok).toBe(true)
    expect(report.merged).toBe(1)
    expect(text(a, 'notes/a.md')).toBe('LINE1\nline2 changed\n')
    expect(text(b, 'notes/a.md')).toBe('LINE1\nline2 changed\n')
  })

  it('creates a conflict when the same line differs', async () => {
    await b.engine.syncPeer('device-a', true)
    await a.port.write('notes/a.md', new TextEncoder().encode('from-a\nline2\n'))
    await b.port.write('notes/a.md', new TextEncoder().encode('from-b\nline2\n'))
    await a.engine.scanAll()
    await b.engine.scanAll()
    const report = await b.engine.syncPeer('device-a', true)
    expect(report.conflicts).toBe(1)
    const conflicts = b.engine.listConflicts()
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]!.kind).toBe('file')
    expect(text(b, 'notes/a.md')).toBe('from-b\nline2\n')

    // 轮询同步再看一次同一处冲突，不应重复登记
    const again = await b.engine.syncPeer('device-a', true)
    expect(again.conflicts).toBe(0)
    expect(b.engine.listConflicts()).toHaveLength(1)
  })

  it('resolves a conflict by keeping the remote side', async () => {
    await b.engine.syncPeer('device-a', true)
    await a.port.write('notes/a.md', new TextEncoder().encode('from-a\nline2\n'))
    await b.port.write('notes/a.md', new TextEncoder().encode('from-b\nline2\n'))
    await a.engine.scanAll()
    await b.engine.scanAll()
    await b.engine.syncPeer('device-a', true)
    const conflict = b.engine.listConflicts()[0]!
    await b.engine.resolveFileConflict(conflict.id, 'remote')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(text(b, 'notes/a.md')).toBe('from-a\nline2\n')
    expect(b.engine.listConflicts()[0]!.status).toBe('resolved')
  })

  it('treats delete-vs-edit as a record conflict and can keep the edited side', async () => {
    const ledger = 'bz-bill/txns/2026-12.jsonl'
    const row = JSON.stringify({ id: 't1', amount: -2350, note: '早餐', updatedAt: 1 }) + '\n'
    const left = new Node('left', { [ledger]: row })
    const right = new Node('right', { [ledger]: row })
    await left.startServer()
    left.settings.syncBillData = true
    right.settings.syncBillData = true
    right.addPeer({ id: 'left', name: 'Left', address: `127.0.0.1:${left.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: true })
    left.addPeer({ id: 'right', name: 'Right', address: '', token: 'shared-token', platform: 'desktop', hasServer: false })
    await left.engine.init()
    await right.engine.init()
    const first = await right.engine.syncPeer('left', true)
    expect(first.ok).toBe(true)

    await left.port.remove(ledger)
    await left.engine.scanAll()
    await right.port.write(ledger, new TextEncoder().encode(JSON.stringify({ id: 't1', amount: -2350, note: '早餐（改）', updatedAt: 2 }) + '\n'))
    await right.engine.scanAll()

    const report = await right.engine.syncPeer('left', true)
    expect(report.ok).toBe(true)
    const conflict = right.engine.listConflicts().find((item) => item.reason === 'delete-modify')
    expect(conflict).toBeTruthy()
    expect(conflict!.fields).toEqual([])

    await right.engine.resolveRecordConflict(conflict!.id, {}, 'local')
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(text(right, ledger)).toContain('早餐（改）')
    expect(right.engine.listConflicts().find((item) => item.id === conflict!.id)!.status).toBe('resolved')

    left.engine.dispose()
    right.engine.dispose()
    left.server?.close()
    right.server?.close()
  })

  it('recovers a ledger the local side deleted when the remote side edited it', async () => {
    const ledger = 'bz-bill/txns/2026-12.jsonl'
    const row = JSON.stringify({ id: 't1', amount: -1200, note: '地铁', updatedAt: 1 }) + '\n'
    const left = new Node('left', { [ledger]: row })
    const right = new Node('right', { [ledger]: row })
    await left.startServer()
    left.settings.syncBillData = true
    right.settings.syncBillData = true
    right.addPeer({ id: 'left', name: 'Left', address: `127.0.0.1:${left.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: true })
    left.addPeer({ id: 'right', name: 'Right', address: '', token: 'shared-token', platform: 'desktop', hasServer: false })
    await left.engine.init()
    await right.engine.init()
    await right.engine.syncPeer('left', true)

    await right.port.remove(ledger)
    await right.engine.scanAll()
    await left.port.write(ledger, new TextEncoder().encode(JSON.stringify({ id: 't1', amount: -1200, note: '地铁（改）', updatedAt: 2 }) + '\n'))
    await left.engine.scanAll()

    const report = await right.engine.syncPeer('left', true)
    expect(report.ok).toBe(true)
    const conflict = right.engine.listConflicts().find((item) => item.reason === 'delete-modify')
    expect(conflict).toBeTruthy()

    await right.engine.resolveRecordConflict(conflict!.id, {}, 'remote')
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(text(right, ledger)).toContain('地铁（改）')

    left.engine.dispose()
    right.engine.dispose()
    left.server?.close()
    right.server?.close()
  })

  it('lists and restores a file from trash', async () => {
    const node = new Node('trash', { 'notes/a.md': 'current\n' })
    await node.engine.deps.store.writeBinary('trash/2026-12-03T10-00-00-000Z/notes/a.md', new TextEncoder().encode('old\n'))
    await node.port.remove('notes/a.md')

    const items = await node.engine.listTrash()
    expect(items).toHaveLength(1)
    expect(items[0]!.path).toBe('notes/a.md')
    const path = await node.engine.restoreTrash(items[0]!.name)
    expect(path).toBe('notes/a.md')
    expect(text(node, 'notes/a.md')).toBe('old\n')
    expect(await node.engine.listTrash()).toHaveLength(0)
    node.engine.dispose()
  })

  it('syncs bz bill records by record id', async () => {
    const bill = 'bz-bill/txns/2026-01.jsonl'
    const seed = JSON.stringify({ id: 'e1', note: 'a', amountCents: 100, updatedAt: '2026-01-01T00:00:00Z' }) + '\n'
    await a.port.write(bill, new TextEncoder().encode(seed))
    await b.port.write(bill, new TextEncoder().encode(seed))
    await a.engine.scanAll()
    await b.engine.scanAll()
    await b.engine.syncPeer('device-a', true)

    const changed = JSON.stringify({ id: 'e1', note: 'b', amountCents: 100, updatedAt: '2026-01-02T00:00:00Z' }) + '\n'
    await b.port.write(bill, new TextEncoder().encode(changed))
    await b.engine.scanAll()
    const report = await b.engine.syncPeer('device-a', true)
    expect(report.ok).toBe(true)
    expect(text(a, bill)).toBe(changed)
  })

  it('unions bz reader highlights from both devices', async () => {
    const path = 'bz-reader/storage/bz-reader.json'
    const make = (highlights: Array<Record<string, unknown>>) =>
      JSON.stringify({
        version: 1,
        schemaVersion: 4,
        books: [
          {
            id: 'b1',
            meta: { title: '合并测试' },
            notes: { highlights, excerpts: [], bookmarks: [] },
            reading: { stats: { lastReadTime: 1 }, sessions: [] },
            updatedAt: 100,
          },
        ],
      })
    await a.port.write(path, new TextEncoder().encode(make([{ id: 'h1', text: '原文', createdAt: 1 }])))
    await b.port.write(path, new TextEncoder().encode(make([{ id: 'h1', text: '原文', createdAt: 1 }])))
    await a.engine.scanAll()
    await b.engine.scanAll()
    await b.engine.syncPeer('device-a', true)

    await a.port.write(
      path,
      new TextEncoder().encode(make([{ id: 'h1', text: '原文', createdAt: 1 }, { id: 'h2', text: '书房划线', createdAt: 2 }])),
    )
    await b.port.write(
      path,
      new TextEncoder().encode(make([{ id: 'h1', text: '原文', createdAt: 1 }, { id: 'h3', text: '客厅想法', createdAt: 3 }])),
    )
    await a.engine.scanAll()
    await b.engine.scanAll()
    const report = await b.engine.syncPeer('device-a', true)
    expect(report.ok).toBe(true)
    expect(report.conflicts).toBe(0)
    for (const node of [a, b]) {
      const data = JSON.parse(text(node, path)) as { books: Array<{ notes: { highlights: Array<{ id: string }> } }> }
      expect(data.books[0]!.notes.highlights.map((item) => item.id).sort()).toEqual(['h1', 'h2', 'h3'])
    }
  })

  it('records per-peer last success and last failure without overwriting each other', async () => {
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    const before = Date.now()
    const ok = await b.engine.syncPeer('device-a', true)
    expect(ok.ok).toBe(true)
    expect(peer.lastSuccessAt).toBeGreaterThanOrEqual(before)
    expect(peer.lastFailure).toBeUndefined()
    const firstSuccess = peer.lastSuccessAt!

    a.server!.close()
    const failed = await b.engine.syncPeer('device-a', true)
    expect(failed.ok).toBe(false)
    expect(peer.lastFailure?.code).toBe('unreachable')
    expect(peer.lastFailure?.at).toBeGreaterThanOrEqual(firstSuccess)
    expect(peer.lastSuccessAt).toBe(firstSuccess)
    const failureAt = peer.lastFailure!.at

    await a.startServer()
    peer.address = `127.0.0.1:${a.server!.port}`
    const again = await b.engine.syncPeer('device-a', true)
    expect(again.ok).toBe(true)
    expect(peer.lastFailure).toEqual({ code: 'unreachable', at: failureAt })
    expect(peer.lastSuccessAt).toBeGreaterThan(failureAt)
  })
})

describe('sync retry scheduling', () => {
  let a: Node
  let b: Node
  let clock: ManualClock
  let foreground: boolean

  beforeEach(async () => {
    clock = new ManualClock()
    foreground = true
    a = new Node('device-a', { 'notes/a.md': 'line1\nline2\n' })
    b = new Node('device-b', {}, { clock, isForeground: () => foreground })
    await a.init()
    await b.init()
    await a.startServer()
    a.addPeer({ id: 'device-b', name: 'B', address: `127.0.0.1:${a.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: false })
    b.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${a.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: true })
  })

  afterEach(() => {
    a.engine.dispose()
    b.engine.dispose()
    a.server?.close()
    b.server?.close()
  })

  function retryOf(node: Node, peerId = 'device-a') {
    return node.engine.status().peers.find((item) => item.peer.id === peerId)?.retry
  }

  it('failed peer gets 5s→10s retry delays, does not retry before due, and resets after success', async () => {
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    a.server!.close()
    const first = await b.engine.syncPeer('device-a', false)
    expect(first.ok).toBe(false)
    expect(retryOf(b)).toMatchObject({ failures: 1, stopped: false })
    expect(clock.pendingDelays()).toEqual([5_000])

    await clock.advance(4_999)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(retryOf(b)?.failures).toBe(1)
    expect(clock.pendingDelays()).toEqual([1])

    await clock.advance(1)
    await waitFor(() => retryOf(b)?.failures === 2)
    expect(clock.pendingDelays()).toEqual([10_000])

    await a.startServer()
    peer.address = `127.0.0.1:${a.server!.port}`
    await clock.advance(10_000)
    await waitFor(() => retryOf(b)?.failures === 0)
    expect(clock.pendingDelays()).toEqual([])
    expect(peer.lastSuccessAt).toBeTypeOf('number')
  })

  it('manual sync runs before the due time, clears the pending timer, and resets failures after success', async () => {
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    a.server!.close()
    await b.engine.syncPeer('device-a', false)
    expect(retryOf(b)?.failures).toBe(1)
    expect(clock.pendingDelays()).toEqual([5_000])
    await a.startServer()
    peer.address = `127.0.0.1:${a.server!.port}`
    const at = clock.now()
    const reports = await b.engine.syncAll(true)
    expect(reports).toHaveLength(1)
    expect(reports[0]?.ok).toBe(true)
    expect(peer.lastSuccessAt).toBeTypeOf('number')
    expect(retryOf(b)).toMatchObject({ failures: 0, stopped: false })
    expect(clock.pendingDelays()).toEqual([])
    expect(clock.now()).toBe(at)
  })

  it('a manual sync failure does not increase failures but still schedules the next retry', async () => {
    a.server!.close()
    await b.engine.syncPeer('device-a', false)
    expect(retryOf(b)?.failures).toBe(1)
    const report = await b.engine.syncPeer('device-a', true)
    expect(report.ok).toBe(false)
    expect(retryOf(b)).toMatchObject({ failures: 1, stopped: false })
    expect(clock.pendingDelays()).toEqual([5_000])
  })

  it('does not retry while hidden; returning to foreground retries failed peers immediately', async () => {
    a.server!.close()
    await b.engine.syncPeer('device-a', false)
    expect(clock.pendingDelays()).toEqual([5_000])
    foreground = false
    await clock.advance(5_000)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(retryOf(b)?.failures).toBe(1)
    expect(clock.pendingDelays()).toEqual([])
    b.engine.resumeRetries()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(retryOf(b)?.failures).toBe(1)
    // 隐藏时自动同步入口（定时器/“note 改动”排的轮次）也不发起
    expect(await b.engine.syncAll(false)).toEqual([])
    expect(retryOf(b)?.failures).toBe(1)
    foreground = true
    b.engine.resumeRetries()
    await waitFor(() => retryOf(b)?.failures === 2)
    expect(clock.pendingDelays()).toEqual([10_000])
  })

  it('resumeRetries retries a failed peer immediately without waiting for the scheduled delay', async () => {
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    a.server!.close()
    await b.engine.syncPeer('device-a', false)
    expect(clock.pendingDelays()).toEqual([5_000])
    await a.startServer()
    peer.address = `127.0.0.1:${a.server!.port}`
    const at = clock.now()
    b.engine.resumeRetries()
    await waitFor(() => retryOf(b)?.failures === 0)
    expect(clock.now()).toBe(at)
    expect(clock.pendingDelays()).toEqual([])
    expect(peer.lastSuccessAt).toBeTypeOf('number')
  })

  it('unauthorized stops auto retry; settings change and manual sync let it try again', async () => {
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    peer.token = 'wrong-token'
    const bad = await b.engine.syncPeer('device-a', false)
    expect(bad.ok).toBe(false)
    expect(retryOf(b)).toMatchObject({ failures: 1, stopped: true })
    expect(clock.pendingDelays()).toEqual([])
    await clock.advance(60_000)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(retryOf(b)?.failures).toBe(1)
    const skipped = await b.engine.syncAll(false)
    expect(skipped).toEqual([])
    expect(retryOf(b)?.failures).toBe(1)
    b.engine.settingsChanged()
    expect(retryOf(b)).toMatchObject({ failures: 0, stopped: false })
    expect(clock.pendingDelays()).toEqual([])
    peer.token = 'shared-token'
    const ok = await b.engine.syncPeer('device-a', true)
    expect(ok.ok).toBe(true)
    expect(retryOf(b)).toMatchObject({ failures: 0, stopped: false })
    expect(clock.pendingDelays()).toEqual([])
  })

  it('a manual sync is tried after stopped and succeeds once the token is fixed', async () => {
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    peer.token = 'wrong-token'
    await b.engine.syncPeer('device-a', false)
    expect(retryOf(b)?.stopped).toBe(true)
    peer.token = 'shared-token'
    const ok = await b.engine.syncPeer('device-a', true)
    expect(ok.ok).toBe(true)
    expect(retryOf(b)).toMatchObject({ failures: 0, stopped: false })
    expect(clock.pendingDelays()).toEqual([])
  })

  it('manual test results never raise failures; success clears, unrecoverable code stops, retryable code lifts stop', async () => {
    b.engine.noteManualTest('device-a', { ok: false, code: 'timeout' })
    expect(retryOf(b)).toMatchObject({ failures: 0, stopped: false })
    expect(clock.pendingDelays()).toEqual([])
    for (const code of ['unauthorized', 'encryption-failed', 'protocol-mismatch', 'device-mismatch', 'too-many-attempts']) {
      b.engine.settingsChanged()
      b.engine.noteManualTest('device-a', { ok: false, code })
      expect(retryOf(b), code).toMatchObject({ failures: 0, stopped: true })
      expect(clock.pendingDelays(), code).toEqual([])
    }
    b.engine.settingsChanged()
    b.engine.noteManualTest('device-a', { ok: true, code: 'ok' })
    expect(retryOf(b)).toMatchObject({ failures: 0, stopped: false })
    expect(clock.pendingDelays()).toEqual([])
  })

  it('one failing peer does not block another; the failed peer is skipped by later auto ticks until due', async () => {
    const c = new Node('device-c', { 'notes/c.md': 'from c' })
    try {
      await c.init()
      await c.startServer()
      c.addPeer({ id: 'device-b', name: 'B', address: `127.0.0.1:${c.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: false })
      b.addPeer({ id: 'device-c', name: 'C', address: `127.0.0.1:${c.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: true })
      a.server!.close()
      const reports = await b.engine.syncAll(false)
      expect(reports.map((report) => [report.peerId, report.ok])).toEqual([['device-a', false], ['device-c', true]])
      expect(retryOf(b, 'device-a')).toMatchObject({ failures: 1, stopped: false })
      expect(retryOf(b, 'device-c')?.failures ?? 0).toBe(0)
      expect(clock.pendingDelays()).toEqual([5_000])
      expect(text(b, 'notes/c.md')).toBe('from c')

      const second = await b.engine.syncAll(false)
      expect(second.map((report) => report.peerId)).toEqual(['device-c'])
      expect(second[0]?.ok).toBe(true)
      expect(retryOf(b, 'device-a')?.failures).toBe(1)
      expect(clock.pendingDelays()).toEqual([5_000])
    } finally {
      c.engine.dispose()
      c.server?.close()
    }
  })

  it('two failed peers each re-arm their own backoff and both queued retries run after the timers fire', async () => {
    const c = new Node('device-c', { 'notes/c.md': 'from c' })
    try {
      await c.init()
      await c.startServer()
      c.addPeer({ id: 'device-b', name: 'B', address: `127.0.0.1:${c.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: false })
      b.addPeer({ id: 'device-c', name: 'C', address: `127.0.0.1:${c.server!.port}`, token: 'shared-token', platform: 'desktop', hasServer: true })
      a.server!.close()
      c.server!.close()
      const first = await b.engine.syncAll(false)
      expect(first.map((report) => [report.peerId, report.ok])).toEqual([['device-a', false], ['device-c', false]])
      expect(retryOf(b, 'device-a')).toMatchObject({ failures: 1, stopped: false })
      expect(retryOf(b, 'device-c')).toMatchObject({ failures: 1, stopped: false })
      expect(clock.pendingDelays()).toEqual([5_000, 5_000])

      await clock.advance(5_000)
      await waitFor(() => retryOf(b, 'device-a')?.failures === 2 && retryOf(b, 'device-c')?.failures === 2)
      expect(retryOf(b, 'device-a')).toMatchObject({ failures: 2, stopped: false })
      expect(retryOf(b, 'device-c')).toMatchObject({ failures: 2, stopped: false })
      expect(clock.pendingDelays()).toEqual([10_000, 10_000])
    } finally {
      c.engine.dispose()
      c.server?.close()
    }
  })

  it('WS fallback is only for the round: transport stays ws and the next round tries WS first', async () => {
    let wsAttempts = 0
    const w = new Node('device-w', {}, {
      clock,
      createWsClient: () => {
        wsAttempts += 1
        const fail = async (): Promise<never> => {
          throw new SyncHttpError('network')
        }
        return {
          state: fail,
          ping: fail,
          lock: fail,
          unlock: fail,
          getFile: fail,
          download: fail,
          putFile: fail,
          deleteFile: fail,
          getData: fail,
          putData: fail,
          commit: fail,
          close: () => {},
        } satisfies PeerTransport
      },
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: `127.0.0.1:${a.server!.port}`,
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      const savedTransports: Array<string | undefined> = []
      w.engine.deps.saveSettings = async () => {
        savedTransports.push(peer.transport)
      }
      const first = await w.engine.syncPeer('device-a', true)
      expect(first.ok).toBe(true)
      expect(wsAttempts).toBe(1)
      expect(peer.transport).toBe('ws')
      expect(savedTransports.length).toBeGreaterThan(0)
      expect(savedTransports.every((value) => value === 'ws')).toBe(true)
      const second = await w.engine.syncPeer('device-a', true)
      expect(second.ok).toBe(true)
      expect(wsAttempts).toBe(2)
    } finally {
      w.engine.dispose()
    }
  })

  it('global auto sync off: resume/drain neither queue nor call failed peers, clear timers; turning it back on works', async () => {
    a.server!.close()
    await b.engine.syncPeer('device-a', false)
    expect(retryOf(b)).toMatchObject({ failures: 1, stopped: false })
    expect(clock.pendingDelays()).toEqual([5_000])
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    const original = b.engine.syncPeer.bind(b.engine)
    const calls: Array<[string, boolean]> = []
    b.engine.syncPeer = async (id, manual) => {
      calls.push([id, manual])
      return original(id, manual)
    }

    b.settings.autoSync = false
    b.engine.resumeRetries()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(calls).toEqual([])
    expect(clock.pendingDelays()).toEqual([])
    await b.engine.drainRetryQueue()
    expect(calls).toEqual([])
    expect(retryOf(b)?.failures).toBe(1)

    b.settings.autoSync = true
    await a.startServer()
    peer.address = `127.0.0.1:${a.server!.port}`
    b.engine.resumeRetries()
    await waitFor(() => calls.length === 1)
    await waitFor(() => retryOf(b)?.failures === 0)
    expect(calls).toEqual([['device-a', false]])
  })

  it('successful sync after a failure emits status with the reset retry state', async () => {
    a.server!.close()
    await b.engine.syncPeer('device-a', false)
    expect(retryOf(b)).toMatchObject({ failures: 1, stopped: false })
    await a.startServer()
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    peer.address = `127.0.0.1:${a.server!.port}`
    const snapshots: string[] = []
    b.engine.deps.onStatus = () => {
      const retry = retryOf(b)
      snapshots.push(JSON.stringify(retry ?? null))
    }
    const ok = await b.engine.syncPeer('device-a', true)
    expect(ok.ok).toBe(true)
    expect(retryOf(b)).toMatchObject({ failures: 0, stopped: false })
    expect(snapshots.at(-1)).toBe(JSON.stringify({ failures: 0, stopped: false }))
  })

  it('resumeRetries does not start a second attempt while a retry is already in flight', async () => {
    const clock2 = new ManualClock()
    let requestCount = 0
    let secondStartedResolve: () => void = () => {}
    const secondStarted = new Promise<void>((resolve) => {
      secondStartedResolve = resolve
    })
    let releaseSecond: (res: { status: number; text: string }) => void = () => {}
    const secondPending = new Promise<{ status: number; text: string }>((resolve) => {
      releaseSecond = resolve
    })
    const http: HttpFn = async () => {
      requestCount += 1
      if (requestCount === 1) throw new Error('network')
      if (requestCount === 2) {
        secondStartedResolve()
        return secondPending
      }
      return { status: 500, text: '{"ok":false,"error":"boom"}' }
    }
    const w = new Node('device-b', {}, { clock: clock2, http })
    try {
      await w.init()
      w.addPeer({ id: 'device-a', name: 'A', address: '127.0.0.1:8747', token: 'shared-token', platform: 'desktop', hasServer: true })
      const first = await w.engine.syncPeer('device-a', false)
      expect(first.ok).toBe(false)
      expect(requestCount).toBe(1)
      expect(clock2.pendingDelays()).toEqual([5_000])

      await clock2.advance(5_000)
      await secondStarted
      expect(requestCount).toBe(2)
      w.engine.resumeRetries()
      releaseSecond({ status: 500, text: '{"ok":false,"error":"boom"}' })
      await waitFor(() => (w.engine.status().peers.find((item) => item.peer.id === 'device-a')?.retry?.failures ?? 0) >= 2)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(requestCount).toBe(2)
      expect(w.engine.status().peers.find((item) => item.peer.id === 'device-a')?.retry).toMatchObject({
        failures: 2,
        stopped: false,
      })
    } finally {
      w.engine.dispose()
    }
  })

  it('hidden automatic sync is remembered and flushed once on returning to foreground', async () => {
    const peer = b.settings.peers.find((item) => item.id === 'device-a')!
    expect(peer.lastSuccessAt).toBeUndefined()
    foreground = false
    expect(await b.engine.syncAll(false)).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(peer.lastSuccessAt).toBeUndefined()
    foreground = true
    b.engine.resumeRetries()
    await waitFor(() => typeof peer.lastSuccessAt === 'number', 1500)
  })

  it('HTTP 429 too-many-attempts is classified as unrecoverable and stops automatic retry', async () => {
    const clock2 = new ManualClock()
    const http: HttpFn = async () => ({ status: 429, text: '{"ok":false,"error":"too-many-attempts"}' })
    const w = new Node('device-b', {}, { clock: clock2, http })
    try {
      await w.init()
      w.addPeer({ id: 'device-a', name: 'A', address: '127.0.0.1:8747', token: 'shared-token', platform: 'desktop', hasServer: true })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('too-many-attempts')
      expect(peer.lastFailure).toMatchObject({ code: 'too-many-attempts' })
      expect(retryOf(w)).toMatchObject({ failures: 1, stopped: true })
      expect(clock2.pendingDelays()).toEqual([])
    } finally {
      w.engine.dispose()
    }
  })

  it('settingsChanged during an in-flight sync keeps S1 diagnostics but does not let the stale result stop retries', async () => {
    let release: () => void = () => {}
    let startedResolve: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let gated = false
    const http: HttpFn = async (req) => {
      if (!gated) {
        gated = true
        startedResolve()
        await gate
      }
      return httpFn(req)
    }
    const w = new Node('device-b', {}, { http })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: `127.0.0.1:${a.server!.port}`,
        token: 'wrong-token',
        platform: 'desktop',
        hasServer: true,
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      const syncing = w.engine.syncPeer('device-a', false)
      await started
      w.engine.settingsChanged()
      release()
      const report = await syncing
      expect(report.ok).toBe(false)
      expect(report.error).toBe('unauthorized')
      expect(peer.lastFailure).toMatchObject({ code: 'unauthorized' })
      const retry = w.engine.status().peers.find((item) => item.peer.id === 'device-a')?.retry
      expect(retry?.stopped ?? false).toBe(false)
      expect(retry?.failures ?? 0).toBe(0)
    } finally {
      w.engine.dispose()
    }
  })
})

describe('peer address self-healing', () => {
  let a: Node
  let port: number

  beforeEach(async () => {
    a = new Node('device-a', { 'notes/a.md': 'from a' })
    await a.init()
    await a.startServer()
    port = a.server!.port
    a.addPeer({ id: 'device-b', name: 'B', address: `127.0.0.1:${port}`, token: 'shared-token', platform: 'desktop', hasServer: false })
  })

  afterEach(() => {
    a.engine.dispose()
    a.server?.close()
  })

  it('successful sync remembers the current address as lastGoodAddress', async () => {
    const w = new Node('device-b')
    try {
      await w.init()
      w.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${port}`, token: 'shared-token', platform: 'desktop', hasServer: true })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      expect(peer.address).toBe(`127.0.0.1:${port}`)
      expect(peer.lastGoodAddress).toBe(peer.address)
    } finally {
      w.engine.dispose()
    }
  })

  it('falls back through current → lastGood → discovered in order and switches address only after the sync succeeds', async () => {
    const dead1 = await closedPort()
    const dead2 = await closedPort()
    const { http: counted, hosts } = countingHttp()
    const w = new Node('device-b', {}, { http: counted })
    try {
      await w.init()
      w.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${dead1}`, token: 'shared-token', platform: 'desktop', hasServer: true })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = `127.0.0.1:${dead2}`
      peer.lastDiscoveredAddress = `127.0.0.1:${port}`

      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(true)
      expect(report.pulled).toBe(1)
      expect(peer.address).toBe(`127.0.0.1:${port}`)
      expect(peer.lastGoodAddress).toBe(`127.0.0.1:${port}`)
      expect(text(w, 'notes/a.md')).toBe('from a')

      expect(hosts[0]).toBe(`127.0.0.1:${dead1}`)
      const dead2Index = hosts.indexOf(`127.0.0.1:${dead2}`)
      const liveIndex = hosts.indexOf(`127.0.0.1:${port}`)
      expect(dead2Index).toBeGreaterThan(0)
      expect(liveIndex).toBeGreaterThan(dead2Index)
      expect(hosts.filter((host) => host === `127.0.0.1:${port}`).length).toBeGreaterThanOrEqual(4)
    } finally {
      w.engine.dispose()
    }
  })

  it('forged discovered candidate (hello deviceId mismatch) never changes address, lastGood or authenticates', async () => {
    const dead1 = await closedPort()
    const dead2 = await closedPort()
    const rogue = new Node('device-rogue', { 'notes/rogue.md': 'rogue' })
    await rogue.init()
    await rogue.startServer()
    const { http: counted, hosts } = countingHttp()
    const w = new Node('device-b', {}, { http: counted })
    try {
      await w.init()
      w.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${dead1}`, token: 'shared-token', platform: 'desktop', hasServer: true })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = `127.0.0.1:${dead2}`
      peer.lastDiscoveredAddress = `127.0.0.1:${rogue.server!.port}`

      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('device-mismatch')
      expect(peer.address).toBe(`127.0.0.1:${dead1}`)
      expect(peer.lastGoodAddress).toBe(`127.0.0.1:${dead2}`)
      expect(peer.lastFailure).toMatchObject({ code: 'device-mismatch' })
      expect(w.engine.status().peers.find((item) => item.peer.id === 'device-a')?.retry).toMatchObject({ stopped: true })
      expect(hosts.filter((host) => host === `127.0.0.1:${rogue.server!.port}`)).toHaveLength(1)
      expect(text(rogue, 'notes/rogue.md')).toBe('rogue')
    } finally {
      w.engine.dispose()
      rogue.engine.dispose()
      rogue.server?.close()
    }
  })

  it('all candidates failing reports the last failure, keeps addresses, and obeys S2 backoff', async () => {
    const dead1 = await closedPort()
    const dead2 = await closedPort()
    const clock = new ManualClock()
    const w = new Node('device-b', {}, { clock })
    try {
      await w.init()
      w.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${dead1}`, token: 'shared-token', platform: 'desktop', hasServer: true })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = `127.0.0.1:${dead2}`
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('unreachable')
      expect(peer.address).toBe(`127.0.0.1:${dead1}`)
      expect(peer.lastGoodAddress).toBe(`127.0.0.1:${dead2}`)
      expect(peer.lastFailure).toMatchObject({ code: 'unreachable' })
      expect(w.engine.status().peers.find((item) => item.peer.id === 'device-a')?.retry).toMatchObject({ failures: 1, stopped: false })
      expect(clock.pendingDelays()).toEqual([5_000])
    } finally {
      w.engine.dispose()
    }
  })

  it('an unrecoverable probe failure on one candidate stops before attempting later candidates', async () => {
    const dead = await closedPort()
    const locked = new Node('device-a')
    await locked.init()
    await locked.startServer()
    const { http: counted, hosts } = countingHttp()
    const w = new Node('device-b', {}, { http: counted })
    try {
      await w.init()
      w.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${dead}`, token: 'shared-token', platform: 'desktop', hasServer: true })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      const lockedAddress = `127.0.0.1:${locked.server!.port}`
      peer.lastGoodAddress = lockedAddress
      peer.lastDiscoveredAddress = `127.0.0.1:${port}`

      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('unauthorized')
      expect(peer.address).toBe(`127.0.0.1:${dead}`)
      expect(peer.lastGoodAddress).toBe(lockedAddress)
      expect(peer.lastDiscoveredAddress).toBe(`127.0.0.1:${port}`)
      expect(w.engine.status().peers.find((item) => item.peer.id === 'device-a')?.retry).toMatchObject({
        failures: 1,
        stopped: true,
      })
      // 最后一个候补是合法且可同步的地址，但前一候补鉴权失败后不得再试它
      expect(hosts.filter((host) => host === `127.0.0.1:${port}`)).toEqual([])
      // locked 上只有未鉴权 hello + 带令牌 ping 各一次，之后停止
      expect(hosts.filter((host) => host === lockedAddress)).toHaveLength(2)
    } finally {
      w.engine.dispose()
      locked.engine.dispose()
      locked.server?.close()
    }
  })

  it('an unrecoverable error on the trusted current address stops before probing any candidate', async () => {
    const dead = await closedPort()
    const { http: counted, hosts } = countingHttp()
    const w = new Node('device-b', {}, { http: counted })
    try {
      await w.init()
      w.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${port}`, token: 'wrong-token', platform: 'desktop', hasServer: true })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = `127.0.0.1:${dead}`
      peer.lastDiscoveredAddress = `127.0.0.1:${await closedPort()}`
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('unauthorized')
      expect(peer.address).toBe(`127.0.0.1:${port}`)
      expect(peer.lastGoodAddress).toBe(`127.0.0.1:${dead}`)
      expect(w.engine.status().peers.find((item) => item.peer.id === 'device-a')?.retry).toMatchObject({ stopped: true })
      expect(hosts.length).toBeGreaterThan(0)
      expect(hosts.every((host) => host === `127.0.0.1:${port}`)).toBe(true)
    } finally {
      w.engine.dispose()
    }
  })
})

class RecordingPort extends MemoryPort {
  events: string[] = []

  override async write(path: string, data: Uint8Array): Promise<void> {
    this.events.push(`write:${path}`)
    await super.write(path, data)
  }

  override async rename(from: string, to: string): Promise<void> {
    this.events.push(`rename:${from}->${to}`)
    await super.rename(from, to)
  }

  override async remove(path: string): Promise<void> {
    this.events.push(`remove:${path}`)
    await super.remove(path)
  }
}

class FakeRemote {
  files = new Map<string, Uint8Array>()
  manifestHashOverride = new Map<string, string>()
  offsets: number[] = []
  failOffset: number | null = null
  failedOnce = false

  manifest(): Manifest {
    const files: Manifest['files'] = {}
    for (const [path, bytes] of this.files) {
      files[path] = {
        hash: this.manifestHashOverride.get(path) ?? sha256(bytes),
        size: bytes.length,
        mtime: 1,
      }
    }
    return {
      protocol: 1,
      deviceId: 'device-a',
      deviceName: 'A',
      platform: 'desktop',
      hasServer: true,
      rev: 1,
      files,
      data: {},
      dataDeleted: {},
    }
  }
}

class FakeRemoteClient extends BasePeerClient<BaseClientOptions> {
  private readonly remote: FakeRemote

  constructor(opts: BaseClientOptions, remote: FakeRemote) {
    super(opts)
    this.remote = remote
  }

  protected async call<T>(payload: Record<string, unknown>): Promise<T> {
    const op = String(payload.op)
    if (op === 'lock' || op === 'unlock' || op === 'commit' || op === 'data-put' || op === 'ping') {
      return { ok: true } as T
    }
    if (op === 'state') return { ok: true, manifest: this.remote.manifest() } as T
    if (op === 'data-get') return { ok: true, records: {} } as T
    if (op === 'file-get') {
      const path = String(payload.path)
      const offset = Number(payload.offset) || 0
      this.remote.offsets.push(offset)
      if (this.remote.failOffset === offset && !this.remote.failedOnce) {
        this.remote.failedOnce = true
        throw new SyncHttpError('http-502', 502)
      }
      const bytes = this.remote.files.get(path)
      if (!bytes) throw new SyncHttpError('http-404', 404)
      return {
        ok: true,
        data: toBase64(bytes.subarray(offset, Math.min(bytes.length, offset + 4))),
        total: bytes.length,
        hash: sha256(bytes),
      } as T
    }
    throw new SyncHttpError('unknown-op')
  }

  close(): void {}
}

describe('S4 transfer resume and atomic writes', () => {
  it('download resumes from received offset on the next sync round and writes via same-directory temp rename', async () => {
    const remote = new FakeRemote()
    const bytes = new TextEncoder().encode('0123456789ab')
    remote.files.set('notes/remote.md', bytes)
    remote.failOffset = 4
    const port = new RecordingPort()
    const clock = new ManualClock()
    const w = new Node('device-b', {}, {
      port,
      clock,
      createWsClient: (opts) => new FakeRemoteClient(opts, remote),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:8747',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const first = await w.engine.syncPeer('device-a', true)
      expect(first.ok).toBe(false)
      expect(first.error).toBe('http-502')
      expect(remote.offsets).toEqual([0, 4])
      expect(port.files.has('notes/remote.md')).toBe(false)

      remote.offsets = []
      remote.failOffset = null
      port.events = []
      const second = await w.engine.syncPeer('device-a', true)
      expect(second.ok).toBe(true)
      expect(remote.offsets[0]).toBe(4)
      expect(w.port.text('notes/remote.md')).toBe('0123456789ab')
      expect(sha256(await w.port.read('notes/remote.md'))).toBe(sha256(bytes))
      const tempWrite = port.events.find((event) => /^write:notes\/\.remote\.md\..*\.bz-sync-tmp$/.test(event))
      expect(tempWrite).toBeDefined()
      const tempName = tempWrite!.slice('write:'.length)
      expect(port.events).toContain(`rename:${tempName}->notes/remote.md`)
      expect([...port.files.keys()].some((path) => path.endsWith('.bz-sync-tmp'))).toBe(false)
    } finally {
      w.engine.dispose()
    }
  })

  it('download hash mismatch does not overwrite the existing file or leave temp files', async () => {
    const remote = new FakeRemote()
    const newBytes = new TextEncoder().encode('NEW-REMOTE-CONTENT')
    remote.files.set('notes/keep.md', newBytes)
    remote.manifestHashOverride.set('notes/keep.md', 'f'.repeat(64))
    const port = new RecordingPort({ 'notes/keep.md': 'OLD-LOCAL-CONTENT' })
    const clock = new ManualClock()
    const w = new Node('device-b', {}, {
      port,
      clock,
      createWsClient: (opts) => new FakeRemoteClient(opts, remote),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:8747',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      w.state.peers['device-a'] = {
        name: 'A',
        files: { 'notes/keep.md': sha256(new TextEncoder().encode('OLD-LOCAL-CONTENT')) },
        data: {},
        dataDeleted: {},
      }
      port.events = []
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('hash-mismatch')
      expect(port.text('notes/keep.md')).toBe('OLD-LOCAL-CONTENT')
      expect(port.events.some((event) => event.includes('notes/keep.md') || event.includes('.keep.md.'))).toBe(false)
      expect([...port.files.keys()].some((path) => path.endsWith('.bz-sync-tmp'))).toBe(false)
    } finally {
      w.engine.dispose()
    }
  })

  it('scanAll ignores atomic temp files and applyIncomingFile writes via same-directory temp rename', async () => {
    const port = new RecordingPort({ 'notes/a.md': 'old' })
    const clock = new ManualClock()
    const w = new Node('device-b', {}, { port, clock })
    try {
      await w.init()
      const temp = tempFilePathFor('notes/ghost.md', 'scan')
      await port.write(temp, new TextEncoder().encode('temp'))
      await w.engine.scanAll()
      expect(w.state.files[temp]).toBeUndefined()
      expect(w.engine.manifest().files[temp]).toBeUndefined()
      await port.remove(temp)

      port.events = []
      await w.engine.applyIncomingFile('notes/a.md', new TextEncoder().encode('incoming'))
      expect(port.text('notes/a.md')).toBe('incoming')
      const atomicEvents = port.events.filter((event) => event.includes('notes/.a.md.'))
      expect(atomicEvents).toHaveLength(2)
      expect(atomicEvents[0]).toMatch(/^write:notes\/\.a\.md\..*\.bz-sync-tmp$/)
      expect(atomicEvents[1]).toMatch(/^rename:notes\/\.a\.md\..*\.bz-sync-tmp->notes\/a\.md$/)
      expect([...port.files.keys()].some((path) => path.endsWith('.bz-sync-tmp'))).toBe(false)
    } finally {
      w.engine.dispose()
    }
  })
})

function manifestFor(deviceId = 'device-a', files: Manifest['files'] = {}): Manifest {
  return {
    protocol: 1,
    deviceId,
    deviceName: deviceId,
    platform: 'desktop',
    hasServer: true,
    rev: 1,
    files,
    data: {},
    dataDeleted: {},
  }
}

function transportFrom(overrides: Partial<PeerTransport>): PeerTransport {
  return {
    state: async () => manifestFor(),
    ping: async () => {},
    lock: async () => true,
    unlock: async () => {},
    getFile: async () => {
      throw new SyncHttpError('unexpected')
    },
    download: async () => {
      throw new SyncHttpError('unexpected')
    },
    putFile: async () => {},
    deleteFile: async () => {},
    getData: async () => ({}),
    putData: async () => {},
    commit: async () => {},
    close: () => {},
    ...overrides,
  }
}

describe('S3 review response R1-R5', () => {
  function retryOf(node: Node, peerId = 'device-a') {
    return node.engine.status().peers.find((item) => item.peer.id === peerId)?.retry
  }

  it('R1: encryption off never sends token to lastGood/discovered candidates or switches address', async () => {
    const dead1 = await closedPort()
    const dead2 = await closedPort()
    const dead3 = await closedPort()
    const { http: counted, hosts } = countingHttp()
    const clock = new ManualClock()
    const w = new Node('device-b', {}, { clock, http: counted })
    try {
      await w.init()
      w.settings.encryption = false
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: `127.0.0.1:${dead1}`,
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = `127.0.0.1:${dead2}`
      peer.lastDiscoveredAddress = `127.0.0.1:${dead3}`
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(hosts).toEqual([`127.0.0.1:${dead1}`])
      expect(peer.address).toBe(`127.0.0.1:${dead1}`)
      expect(peer.lastGoodAddress).toBe(`127.0.0.1:${dead2}`)
      expect(peer.lastDiscoveredAddress).toBe(`127.0.0.1:${dead3}`)
      expect(retryOf(w)).toMatchObject({ failures: 1, stopped: false })
    } finally {
      w.engine.dispose()
    }
  })

  it('R2: in-flight success after settingsChanged does not overwrite the user changed address/lastGood', async () => {
    let release: () => void = () => {}
    let startedResolve: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let gated = false
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      createWsClient: () =>
        transportFrom({
          state: async () => {
            if (!gated) {
              gated = true
              startedResolve()
              await gate
            }
            return manifestFor('device-a')
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:8747',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = '127.0.0.1:9999'
      const syncing = w.engine.syncPeer('device-a', true)
      await started
      w.engine.settingsChanged()
      peer.address = '127.0.0.1:10000'
      release()
      const report = await syncing
      expect(report.ok).toBe(true)
      expect(peer.address).toBe('127.0.0.1:10000')
      expect(peer.lastGoodAddress).toBe('127.0.0.1:9999')
      expect(peer.lastSuccessAt).toBeTypeOf('number')
      expect(retryOf(w)?.failures ?? 0).toBe(0)
    } finally {
      w.engine.dispose()
    }
  })

  it('R3: remote manifest from another deviceId is rejected before any write or commit', async () => {
    let putCalls = 0
    let commitCalls = 0
    const w = new Node('device-b', { 'notes/a.md': 'local' }, {
      clock: new ManualClock(),
      createWsClient: () =>
        transportFrom({
          state: async () => manifestFor('device-evil'),
          putFile: async () => {
            putCalls += 1
          },
          commit: async () => {
            commitCalls += 1
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:8747',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('device-mismatch')
      expect(putCalls).toBe(0)
      expect(commitCalls).toBe(0)
      expect(w.port.text('notes/a.md')).toBe('local')
      expect(retryOf(w)).toMatchObject({ failures: 1, stopped: true })
    } finally {
      w.engine.dispose()
    }
  })

  it('R4a: delete-guard neither refreshes address/lastGood nor probes candidates, and resets retry as reachable', async () => {
    const seed: Record<string, string> = {}
    for (let i = 1; i <= 6; i += 1) seed[`notes/f${i}.md`] = `file ${i}`
    let stateCalls = 0
    const createdAt: string[] = []
    const { http: countedHttp, hosts } = countingHttp()
    const w = new Node('device-b', seed, {
      clock: new ManualClock(),
      http: countedHttp,
      createWsClient: (opts) => {
        createdAt.push(opts.address)
        return transportFrom({
          state: async () => {
            stateCalls += 1
            if (stateCalls === 1) throw new SyncHttpError('http-502', 502)
            return manifestFor('device-a', {})
          },
        })
      },
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = '127.0.0.1:9902'
      peer.lastDiscoveredAddress = '127.0.0.1:9903'
      const base: Record<string, string> = {}
      for (let i = 1; i <= 6; i += 1) base[`notes/f${i}.md`] = sha256(new TextEncoder().encode(`file ${i}`))
      w.state.peers['device-a'] = { name: 'A', files: base, data: {}, dataDeleted: {} }

      const first = await w.engine.syncPeer('device-a', false)
      expect(first.ok).toBe(false)
      expect(retryOf(w)).toMatchObject({ failures: 1, stopped: false })
      hosts.length = 0
      const second = await w.engine.syncPeer('device-a', false)
      expect(second.ok).toBe(false)
      expect(second.error).toBe('delete-guard')
      expect(peer.address).toBe('127.0.0.1:9901')
      expect(peer.lastGoodAddress).toBe('127.0.0.1:9902')
      expect(peer.lastDiscoveredAddress).toBe('127.0.0.1:9903')
      expect(createdAt).toEqual(['127.0.0.1:9901', '127.0.0.1:9901'])
      expect(hosts).toEqual([])
      expect(retryOf(w)).toMatchObject({ failures: 0, stopped: false })
      expect(w.port.files.has('notes/f1.md')).toBe(true)
      // timer cleared after reset
      expect(w.engine.status().peers.find((item) => item.peer.id === 'device-a')?.retry?.nextAt).toBeUndefined()
    } finally {
      w.engine.dispose()
    }
  })

  it('R4b: a candidate whose probe succeeds but full sync fails does not change address or lastGood', async () => {
    const dead = await closedPort()
    const a = new Node('device-a', { 'notes/a.md': 'from a' })
    await a.init()
    await a.startServer()
    const live = `127.0.0.1:${a.server!.port}`
    a.addPeer({ id: 'device-b', name: 'B', address: live, token: 'shared-token', platform: 'desktop', hasServer: false })
    const createdAt: string[] = []
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      createWsClient: (opts) => {
        createdAt.push(opts.address)
        return transportFrom({
          lock: async () => {
            throw new SyncHttpError('http-502', 502)
          },
        })
      },
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: `127.0.0.1:${dead}`,
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = live
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('http-502')
      expect(peer.address).toBe(`127.0.0.1:${dead}`)
      expect(peer.lastGoodAddress).toBe(live)
      expect(createdAt).toEqual([`127.0.0.1:${dead}`, live])
      expect(retryOf(w)).toMatchObject({ failures: 1, stopped: false })
    } finally {
      w.engine.dispose()
      a.engine.dispose()
      a.server?.close()
    }
  })

  it('R4c: healthy current-address sync makes no candidate probe requests', async () => {
    let httpCalls = 0
    const createdAt: string[] = []
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      http: async () => {
        httpCalls += 1
        throw new Error('should-not-be-called')
      },
      createWsClient: (opts) => {
        createdAt.push(opts.address)
        return transportFrom({})
      },
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = '127.0.0.1:9902'
      peer.lastDiscoveredAddress = '127.0.0.1:9903'
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      expect(httpCalls).toBe(0)
      expect(createdAt).toEqual(['127.0.0.1:9901'])
      expect(peer.lastGoodAddress).toBe('127.0.0.1:9901')
    } finally {
      w.engine.dispose()
    }
  })

  it('R5a: hidden automatic demand arriving during an in-flight syncAll is flushed after its finally', async () => {
    let foreground = true
    let release: () => void = () => {}
    let startedResolve: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let stateCalls = 0
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      isForeground: () => foreground,
      createWsClient: () =>
        transportFrom({
          state: async () => {
            stateCalls += 1
            if (stateCalls === 1) {
              startedResolve()
              await gate
            }
            return manifestFor('device-a')
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const first = w.engine.syncAll(false)
      await started
      foreground = false
      expect(await w.engine.syncAll(false)).toEqual([])
      foreground = true
      release()
      const reports = await first
      expect(reports[0]?.ok).toBe(true)
      await waitFor(() => stateCalls === 2, 1500)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(stateCalls).toBe(2)
    } finally {
      w.engine.dispose()
    }
  })

  it('R5b: foreground flush skips a peer that just succeeded in the same resume retry round', async () => {
    let foreground = true
    let stateCalls = 0
    let failFirst = true
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      isForeground: () => foreground,
      createWsClient: () =>
        transportFrom({
          state: async () => {
            stateCalls += 1
            if (failFirst) {
              failFirst = false
              throw new SyncHttpError('http-502', 502)
            }
            return manifestFor('device-a')
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      const failed = await w.engine.syncPeer('device-a', false)
      expect(failed.ok).toBe(false)
      expect(retryOf(w)).toMatchObject({ failures: 1, stopped: false })
      foreground = false
      expect(await w.engine.syncAll(false)).toEqual([])
      foreground = true
      w.engine.resumeRetries()
      await waitFor(() => typeof peer.lastSuccessAt === 'number', 1500)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(stateCalls).toBe(2)
      expect(retryOf(w)?.failures ?? 0).toBe(0)
    } finally {
      w.engine.dispose()
    }
  })
})

class GateablePort extends MemoryPort {
  blockMatch: string | null = null
  blockStarted: () => void = () => {}
  blockGate: Promise<void> | null = null
  failMatch: string | null = null

  override async write(path: string, data: Uint8Array): Promise<void> {
    if (this.failMatch && path.includes(this.failMatch)) {
      this.failMatch = null
      throw new Error('disk-full')
    }
    if (this.blockMatch && path.includes(this.blockMatch) && this.blockGate) {
      const started = this.blockStarted
      const gate = this.blockGate
      this.blockMatch = null
      this.blockGate = null
      started()
      await gate
    }
    await super.write(path, data)
  }
}

describe('S5 locking and N1 classification', () => {
  function retryOf(node: Node, peerId = 'device-a') {
    return node.engine.status().peers.find((item) => item.peer.id === peerId)?.retry
  }

  it('busy lock failure: no lastFailure/success overwrite, report+ledger evidence, retry backoff, no candidate fallback', async () => {
    const clock = new ManualClock()
    const createdAt: string[] = []
    const w = new Node('device-b', {}, {
      clock,
      createWsClient: (opts) => {
        createdAt.push(opts.address)
        return transportFrom({ lock: async () => false })
      },
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastSuccessAt = 111
      peer.lastGoodAddress = '127.0.0.1:9902'
      peer.lastDiscoveredAddress = '127.0.0.1:9903'
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('peer-busy')
      expect(peer.lastFailure).toBeUndefined()
      expect(peer.lastSuccessAt).toBe(111)
      expect(peerConnectionState(peer)).toBe('ok')
      expect(peer.address).toBe('127.0.0.1:9901')
      expect(createdAt).toEqual(['127.0.0.1:9901'])
      expect(retryOf(w)).toMatchObject({ failures: 1, stopped: false })
      expect(clock.pendingDelays()).toEqual([5_000])
      const entries = await w.engine.ledgerTail(10)
      expect(entries.at(-1)).toMatchObject({ action: 'error', result: 'fail', detail: 'peer-busy' })
    } finally {
      w.engine.dispose()
    }
  })

  it('data-plane and apply errors never write lastFailure, never switch candidates, keep success state and back off', async () => {
    for (const code of [
      'offset-mismatch',
      'size-mismatch',
      'invalid-total',
      'hash-mismatch',
      'file-too-large',
      'path-not-syncable',
      'ENOSPC: disk full',
    ]) {
      const clock = new ManualClock()
      const createdAt: string[] = []
      const w = new Node('device-b', {}, {
        clock,
        createWsClient: (opts) => {
          createdAt.push(opts.address)
          return transportFrom({
            lock: async () => {
              throw new SyncHttpError(code)
            },
          })
        },
      })
      try {
        await w.init()
        w.addPeer({
          id: 'device-a',
          name: 'A',
          address: '127.0.0.1:9901',
          token: 'shared-token',
          platform: 'desktop',
          hasServer: true,
          transport: 'ws',
        })
        const peer = w.settings.peers.find((item) => item.id === 'device-a')!
        peer.lastSuccessAt = 77
        peer.lastGoodAddress = '127.0.0.1:9902'
        peer.lastDiscoveredAddress = '127.0.0.1:9903'
        const report = await w.engine.syncPeer('device-a', false)
        expect(report.ok, code).toBe(false)
        expect(report.error, code).toBe(code)
        expect(peer.lastFailure, code).toBeUndefined()
        expect(peer.lastSuccessAt, code).toBe(77)
        expect(peerConnectionState(peer), code).toBe('ok')
        expect(peer.address, code).toBe('127.0.0.1:9901')
        expect(createdAt, code).toEqual(['127.0.0.1:9901'])
        expect(retryOf(w), code).toMatchObject({ failures: 1, stopped: false })
        expect(clock.pendingDelays(), code).toEqual([5_000])
        const entries = await w.engine.ledgerTail(10)
        expect(entries.at(-1), code).toMatchObject({ action: 'error', result: 'fail', detail: code })
      } finally {
        w.engine.dispose()
      }
    }
  })

  it('inbound writes are busy while outbound sync is in flight and succeed after release; reads still work', async () => {
    let release: () => void = () => {}
    let startedResolve: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let stateCalls = 0
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      createWsClient: () =>
        transportFrom({
          state: async () => {
            stateCalls += 1
            if (stateCalls === 1) {
              startedResolve()
              await gate
            }
            return manifestFor('device-a')
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const syncing = w.engine.syncPeer('device-a', true)
      await started
      const bytes = new TextEncoder().encode('hello')
      await expect(w.engine.applyIncomingFile('notes/in.md', bytes)).rejects.toThrow('busy')
      await expect(w.engine.applyIncomingDelete('notes/del.md')).rejects.toThrow('busy')
      await expect(w.engine.applyIncomingData('unknown', [{ id: '1', record: {} }])).rejects.toThrow('busy')
      await expect(w.engine.recordPeerCommit('device-a', {}, {}, {})).rejects.toThrow('busy')
      expect(w.port.files.has('notes/in.md')).toBe(false)
      expect(w.engine.manifest().files['notes/in.md']).toBeUndefined()
      release()
      const report = await syncing
      expect(report.ok).toBe(true)

      await w.engine.applyIncomingFile('notes/in.md', bytes)
      expect(w.port.text('notes/in.md')).toBe('hello')
      await w.engine.applyIncomingDelete('notes/in.md')
      expect(w.port.files.has('notes/in.md')).toBe(false)
      await expect(w.engine.applyIncomingData('unknown', [])).rejects.toThrow('collection-unknown')
      await expect(w.engine.recordPeerCommit('device-a', {}, {}, {})).resolves.toBeUndefined()
    } finally {
      w.engine.dispose()
    }
  })

  it('outbound sync waits for an in-flight inbound write; other inbound writes are busy; exception releases the gate', async () => {
    const port = new GateablePort()
    let startedResolve: () => void = () => {}
    let release: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let stateCalls = 0
    const w = new Node('device-b', {}, {
      port,
      clock: new ManualClock(),
      createWsClient: () =>
        transportFrom({
          state: async () => {
            stateCalls += 1
            return manifestFor('device-a')
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      port.blockMatch = 'block.md'
      port.blockStarted = startedResolve
      port.blockGate = gate
      const inbound = w.engine.applyIncomingFile('notes/block.md', new TextEncoder().encode('inbound'))
      await started
      const syncing = w.engine.syncPeer('device-a', true)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(stateCalls).toBe(0)
      await expect(w.engine.applyIncomingFile('notes/second.md', new TextEncoder().encode('x'))).rejects.toThrow('busy')
      release()
      await inbound
      await waitFor(() => stateCalls === 1, 1500)
      expect((await syncing).ok).toBe(true)
      expect(w.port.text('notes/block.md')).toBe('inbound')

      // inbound exception releases the gate
      port.failMatch = 'fail.md'
      await expect(w.engine.applyIncomingFile('notes/fail.md', new TextEncoder().encode('x'))).rejects.toThrow('disk-full')
      await w.engine.applyIncomingFile('notes/good.md', new TextEncoder().encode('ok'))
      expect(w.port.text('notes/good.md')).toBe('ok')
    } finally {
      w.engine.dispose()
    }
  })

  it('outbound failure releases the local gate for later inbound writes', async () => {
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      createWsClient: () =>
        transportFrom({
          state: async () => {
            throw new SyncHttpError('http-502', 502)
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      await w.engine.applyIncomingFile('notes/after.md', new TextEncoder().encode('after'))
      expect(w.port.text('notes/after.md')).toBe('after')
    } finally {
      w.engine.dispose()
    }
  })

  it('two real clients: second gets busy without lastFailure, retries after backoff, and both sides converge', async () => {
    const a = new Node('device-a', { 'notes/a.md': 'from a' })
    const bClock = new ManualClock()
    let httpCalls = 0
    let pauseResolve: () => void = () => {}
    let releaseResolve: () => void = () => {}
    const paused = new Promise<void>((resolve) => {
      pauseResolve = resolve
    })
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve
    })
    const bHttp: HttpFn = async (req) => {
      httpCalls += 1
      if (httpCalls === 2) {
        pauseResolve()
        await release
      }
      return httpFn(req)
    }
    const b = new Node('device-b', { 'notes/b.md': 'from b' }, { clock: bClock, http: bHttp })
    const cClock = new ManualClock()
    const c = new Node('device-c', { 'notes/c.md': 'from c' }, { clock: cClock })
    try {
      await a.init()
      await b.init()
      await c.init()
      await a.startServer()
      const port = a.server!.port
      a.addPeer({ id: 'device-b', name: 'B', address: `127.0.0.1:${port}`, token: 'token-b', platform: 'desktop', hasServer: false })
      a.addPeer({ id: 'device-c', name: 'C', address: `127.0.0.1:${port}`, token: 'token-c', platform: 'desktop', hasServer: false })
      b.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${port}`, token: 'token-b', platform: 'desktop', hasServer: true })
      c.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${port}`, token: 'token-c', platform: 'desktop', hasServer: true })
      const cPeer = c.settings.peers.find((item) => item.id === 'device-a')!

      const bSync = b.engine.syncPeer('device-a', true)
      await paused
      const busy = await c.engine.syncPeer('device-a', false)
      expect(busy.ok).toBe(false)
      expect(busy.error).toBe('peer-busy')
      expect(cPeer.lastFailure).toBeUndefined()
      expect(cPeer.lastSuccessAt).toBeUndefined()
      expect(retryOf(c)).toMatchObject({ failures: 1, stopped: false })
      expect(cClock.pendingDelays()).toEqual([5_000])
      releaseResolve()
      expect((await bSync).ok).toBe(true)

      await cClock.advance(5_000)
      await waitFor(() => typeof cPeer.lastSuccessAt === 'number' && (retryOf(c)?.failures ?? 1) === 0, 2000)
      expect(retryOf(c)?.failures ?? 0).toBe(0)
      expect(cPeer.lastFailure).toBeUndefined()
      expect((await b.engine.syncPeer('device-a', true)).ok).toBe(true)

      for (const node of [a, b, c]) {
        expect(text(node, 'notes/a.md'), node.id).toBe('from a')
        expect(text(node, 'notes/b.md'), node.id).toBe('from b')
        expect(text(node, 'notes/c.md'), node.id).toBe('from c')
      }
    } finally {
      a.engine.dispose()
      b.engine.dispose()
      c.engine.dispose()
      a.server?.close()
    }
  })
})

describe('S5 HTTP data-plane error propagation', () => {
  it('HTTP 500 apply/write failure keeps the original data-plane code, writes no lastFailure, and recovers on retry', async () => {
    const aPort = new GateablePort()
    const a = new Node('device-a', {}, { port: aPort })
    const b = new Node('device-b', { 'notes/bad.md': 'payload' }, { clock: new ManualClock() })
    try {
      await a.init()
      await b.init()
      await a.startServer()
      const port = a.server!.port
      a.addPeer({ id: 'device-b', name: 'B', address: `127.0.0.1:${port}`, token: 'token-b', platform: 'desktop', hasServer: false })
      b.addPeer({ id: 'device-a', name: 'A', address: `127.0.0.1:${port}`, token: 'token-b', platform: 'desktop', hasServer: true })
      const peer = b.settings.peers.find((item) => item.id === 'device-a')!
      aPort.failMatch = 'bad.md'
      const failed = await b.engine.syncPeer('device-a', false)
      expect(failed.ok).toBe(false)
      expect(failed.error).toBe('disk-full')
      expect(peer.lastFailure).toBeUndefined()
      expect(peer.lastSuccessAt).toBeUndefined()
      expect(aPort.files.has('notes/bad.md')).toBe(false)
      expect(b.engine.status().peers.find((item) => item.peer.id === 'device-a')?.retry).toMatchObject({
        failures: 1,
        stopped: false,
      })
      const ok = await b.engine.syncPeer('device-a', true)
      expect(ok.ok).toBe(true)
      expect(aPort.text('notes/bad.md')).toBe('payload')
      expect(peer.lastSuccessAt).toBeTypeOf('number')
    } finally {
      a.engine.dispose()
      b.engine.dispose()
      a.server?.close()
    }
  })
})

describe('S4 review response F1-F5', () => {
  function retryOf(node: Node, peerId = 'device-a') {
    return node.engine.status().peers.find((item) => item.peer.id === peerId)?.retry
  }

  it('F1: startup scan recovers backup before scanning, keeps old target and records no deletion', async () => {
    const oldText = 'old-note'
    const port = new MemoryPort({ 'notes/a.md': oldText })
    const w = new Node('device-b', {}, { port, clock: new ManualClock() })
    try {
      const oldBytes = new TextEncoder().encode(oldText)
      w.state.files['notes/a.md'] = { hash: sha256(oldBytes), size: oldBytes.length, mtime: 1 }
      // 崩溃点：目标已移为备份、temp 已写、尚未换入
      await port.remove('notes/a.md')
      await port.write(backupFilePathFor('notes/a.md', 'crash'), oldBytes)
      await port.write(tempFilePathFor('notes/a.md', 'crash'), new TextEncoder().encode('new-note'))
      await w.engine.init()
      expect(port.text('notes/a.md')).toBe(oldText)
      expect(w.state.files['notes/a.md']?.deleted).toBeFalsy()
      expect(w.engine.manifest().files['notes/a.md']).toBeTruthy()
      expect([...port.files.keys()].filter((path) => path.includes('.bz-sync-bak') || path.includes('.bz-sync-tmp'))).toEqual([])

      // 崩溃点：temp 写完、目标仍是旧内容 → 通用 scanAll 不删在飞/孤儿 temp；受门控 rescan 才清理
      await port.write(tempFilePathFor('notes/a.md', 'orphan'), new TextEncoder().encode('newer'))
      await w.engine.scanAll()
      expect(port.files.has(tempFilePathFor('notes/a.md', 'orphan'))).toBe(true)
      await w.engine.rescan()
      expect(port.text('notes/a.md')).toBe(oldText)
      expect(port.files.has(tempFilePathFor('notes/a.md', 'orphan'))).toBe(false)
      expect(w.state.files['notes/a.md']?.deleted).toBeFalsy()
    } finally {
      w.engine.dispose()
    }
  })

  it('F2: device identity is checked before flushPending writes pending file/delete/record operations', async () => {
    const port = new MemoryPort({ 'notes/existing.md': 'existing' })
    const calls = { state: 0, putFile: 0, deleteFile: 0, putData: 0, commit: 0 }
    const w = new Node('device-b', {}, {
      port,
      clock: new ManualClock(),
      createWsClient: () =>
        transportFrom({
          state: async () => {
            calls.state += 1
            return manifestFor('device-evil', {})
          },
          putFile: async () => {
            calls.putFile += 1
          },
          deleteFile: async () => {
            calls.deleteFile += 1
          },
          putData: async () => {
            calls.putData += 1
          },
          commit: async () => {
            calls.commit += 1
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const existingBytes = new TextEncoder().encode('existing')
      w.state.files['notes/existing.md'] = { hash: sha256(existingBytes), size: existingBytes.length, mtime: 1 }
      w.state.pendingPush = [
        { peerId: 'device-a', kind: 'file', path: 'notes/existing.md' },
        { peerId: 'device-a', kind: 'file', path: 'notes/deleted.md' },
        { peerId: 'device-a', kind: 'record', path: '', collection: 'c', id: '1' },
      ]
      const pendingBefore = JSON.parse(JSON.stringify(w.state.pendingPush)) as typeof w.state.pendingPush
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('device-mismatch')
      expect(calls).toEqual({ state: 1, putFile: 0, deleteFile: 0, putData: 0, commit: 0 })
      expect(w.state.pendingPush).toEqual(pendingBefore)
      expect(retryOf(w)).toMatchObject({ failures: 1, stopped: true })
    } finally {
      w.engine.dispose()
    }
  })

  it('F3a: disabling encryption in flight stops candidate traversal before probing later candidates', async () => {
    let release: () => void = () => {}
    let startedResolve: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let stateCalls = 0
    let httpCalls = 0
    const createdAt: string[] = []
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      http: async () => {
        httpCalls += 1
        throw new Error('network')
      },
      createWsClient: (opts) => {
        createdAt.push(opts.address)
        return transportFrom({
          state: async () => {
            stateCalls += 1
            if (stateCalls === 1) {
              startedResolve()
              await gate
              throw new SyncHttpError('http-404', 404)
            }
            return manifestFor('device-a')
          },
        })
      },
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const peer = w.settings.peers.find((item) => item.id === 'device-a')!
      peer.lastGoodAddress = '127.0.0.1:9902'
      peer.lastDiscoveredAddress = '127.0.0.1:9903'
      const syncing = w.engine.syncPeer('device-a', false)
      await started
      w.settings.encryption = false
      w.engine.settingsChanged()
      release()
      const report = await syncing
      expect(report.ok).toBe(false)
      expect(report.error).toBe('http-404')
      expect(httpCalls).toBe(0)
      expect(createdAt).toEqual(['127.0.0.1:9901'])
      expect(stateCalls).toBe(1)
      expect(peer.address).toBe('127.0.0.1:9901')
      expect(peer.lastGoodAddress).toBe('127.0.0.1:9902')
    } finally {
      w.engine.dispose()
    }
  })

  it('F5: forgetPeer clears the shared download resume store for a removed peer id', async () => {
    const stores: DownloadResumeStore[] = []
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      createWsClient: (opts) => {
        if (opts.downloadSessions) stores.push(opts.downloadSessions)
        return transportFrom({ state: async () => manifestFor('device-a') })
      },
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:9901',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      expect((await w.engine.syncPeer('device-a', false)).ok).toBe(true)
      expect(stores).toHaveLength(1)
      stores[0]!.set('notes/x.md', { parts: [], received: 0, total: 10, hash: 'h', at: Date.now() })
      expect(stores[0]!.size()).toBe(1)
      w.engine.forgetPeer('device-a')
      expect((await w.engine.syncPeer('device-a', true)).ok).toBe(true)
      expect(stores).toHaveLength(2)
      expect(stores[1]).not.toBe(stores[0])
      expect(stores[1]!.size()).toBe(0)
    } finally {
      w.engine.dispose()
    }
  })
})

describe('S6 deletion protection', () => {
  function seedFiles(count: number, prefix = 'f'): Record<string, string> {
    const seed: Record<string, string> = {}
    for (let i = 1; i <= count; i += 1) seed[`notes/${prefix}${i}.md`] = `content-${prefix}${i}`
    return seed
  }

  function remoteHarness(initialPaths: string[], port: MemoryPort) {
    const files: Record<string, { bytes: Uint8Array; hash: string }> = {}
    for (const path of initialPaths) {
      const entry = port.files.get(path)
      if (!entry) continue
      const bytes = entry.data.slice()
      files[path] = { bytes, hash: sha256(bytes) }
    }
    const calls = { putFile: 0, deleteFile: 0, download: 0, commit: 0, state: 0 }
    const manifest = (): Manifest => {
      const map: Manifest['files'] = {}
      for (const [path, item] of Object.entries(files)) {
        map[path] = { hash: item.hash, size: item.bytes.length, mtime: 1 }
      }
      return manifestFor('device-a', map)
    }
    const transport = transportFrom({
      state: async () => {
        calls.state += 1
        return manifest()
      },
      download: async (path) => {
        calls.download += 1
        const item = files[path]
        if (!item) throw new SyncHttpError('http-404', 404)
        return item.bytes.slice()
      },
      putFile: async (path, bytes) => {
        calls.putFile += 1
        files[path] = { bytes: bytes.slice(), hash: sha256(bytes) }
      },
      deleteFile: async (path) => {
        calls.deleteFile += 1
        delete files[path]
      },
      commit: async () => {
        calls.commit += 1
      },
    })
    return { files, calls, transport, manifest }
  }

  function addTestPeer(w: Node, peerId = 'device-a', name = 'A'): void {
    w.addPeer({
      id: peerId,
      name,
      address: '127.0.0.1:9901',
      token: 'shared-token',
      platform: 'desktop',
      hasServer: true,
      transport: 'ws',
    })
  }

  function baseHashes(w: Node, paths: string[]): Record<string, string> {
    const out: Record<string, string> = {}
    for (const path of paths) out[path] = w.state.files[path]?.hash ?? ''
    return out
  }

  function setBase(w: Node, files: Record<string, string>, peerId = 'device-a', name = 'A'): void {
    w.state.peers[peerId] = { name, files: { ...files }, data: {}, dataDeleted: {}, lastSyncAt: 1 }
  }

  it('remote deletion is blocked for both auto and manual sync, persists one batch, survives reload, and never expires into approval', async () => {
    const seed = seedFiles(10)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const clock = new ManualClock()
    const repo = remoteHarness(paths, port)
    const w = new Node('device-b', {}, { port, clock, createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, baseHashes(w, paths))
      repo.files && Object.keys(repo.files).forEach((path) => delete repo.files[path])

      const automatic = await w.engine.syncPeer('device-a', false)
      expect(automatic.ok).toBe(false)
      expect(automatic.error).toBe('delete-guard')
      for (const path of paths) expect(port.files.has(path), path).toBe(true)
      let batches = w.engine.listDeletionBatches()
      expect(batches).toHaveLength(1)
      expect(batches[0]).toMatchObject({
        direction: 'remote',
        peerId: 'device-a',
        peerName: 'A',
        count: 10,
        total: 10,
        percent: 100,
      })
      expect(batches[0]!.files.map((item) => item.path).sort()).toEqual([...paths].sort())
      for (const item of batches[0]!.files) {
        expect(item.hash).toBe(w.state.files[item.path]!.hash)
      }
      const firstId = batches[0]!.id

      const manual = await w.engine.syncPeer('device-a', true)
      expect(manual.ok).toBe(false)
      expect(manual.error).toBe('delete-guard')
      for (const path of paths) expect(port.files.has(path), path).toBe(true)
      batches = w.engine.listDeletionBatches()
      expect(batches).toHaveLength(1)
      expect(batches[0]!.id).toBe(firstId)

      clock.advance(24 * 60 * 60 * 1000)
      expect(port.files.size).toBeGreaterThanOrEqual(10)
      expect(w.engine.listDeletionBatches()[0]!.id).toBe(firstId)

      const reloaded = new Node('device-b', {}, { port, clock: new ManualClock() })
      try {
        await reloaded.init()
        const restored = reloaded.engine.listDeletionBatches()
        expect(restored).toHaveLength(1)
        expect(restored[0]!.id).toBe(firstId)
        expect(restored[0]!.count).toBe(10)
      } finally {
        reloaded.engine.dispose()
      }
    } finally {
      w.engine.dispose()
    }
  })

  it('remote guard rejects 5/10 live files even when old tombstones exist, and percent=0 turns protection off', async () => {
    const seed = seedFiles(10)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    let repo = remoteHarness(paths, port)
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, baseHashes(w, paths))
      for (let i = 0; i < 10; i += 1) {
        w.state.files[`notes/old${i}.md`] = { hash: '', size: 0, mtime: 1, deleted: true }
      }
      const kept = paths.slice(0, 5)
      const deleted = paths.slice(5)
      for (const path of deleted) delete repo.files[path]
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.error).toBe('delete-guard')
      expect(port.files.has(deleted[0]!)).toBe(true)
      const batch = w.engine.listDeletionBatches()[0]!
      expect(batch).toMatchObject({ direction: 'remote', count: 5, total: 10, percent: 50 })
      expect(batch.files.map((item) => item.path).sort()).toEqual([...deleted].sort())
      expect(kept.every((path) => port.files.has(path))).toBe(true)
    } finally {
      w.engine.dispose()
    }

    const seed2 = seedFiles(8, 'g')
    const paths2 = Object.keys(seed2)
    const port2 = new MemoryPort(seed2)
    const w2 = new Node('device-b', {}, { port: port2, clock: new ManualClock(), createWsClient: () => repo2.transport })
    const repo2 = remoteHarness(paths2, port2)
    try {
      w2.settings.deleteGuardPercent = 0
      await w2.init()
      addTestPeer(w2)
      setBase(w2, baseHashes(w2, paths2))
      for (const path of paths2) delete repo2.files[path]
      const report = await w2.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(true)
      expect(report.deletedLocal).toBe(8)
      expect(w2.engine.listDeletionBatches()).toEqual([])
      for (const path of paths2) expect(port2.files.has(path)).toBe(false)
    } finally {
      w2.engine.dispose()
    }
  })

  it('confirming a remote batch deletes only still-matching hashes (trash + version), turning changed files into conflicts', async () => {
    const seed = seedFiles(8)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const repo = remoteHarness(paths, port)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      const originalHashes = baseHashes(w, paths)
      setBase(w, originalHashes)
      for (const path of paths) delete repo.files[path]
      await w.engine.syncPeer('device-a', false)
      const batch = w.engine.listDeletionBatches()[0]!
      expect(batch.count).toBe(8)

      const changedPath = paths[0]!
      const changedBytes = new TextEncoder().encode('locally edited after approval')
      await port.write(changedPath, changedBytes)
      expect(await w.engine.confirmDeletionBatch(batch.id)).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      expect(port.text(changedPath)).toBe('locally edited after approval')
      expect(w.state.files[changedPath]?.deleted).toBeFalsy()
      for (const path of paths.slice(1)) {
        expect(port.files.has(path), path).toBe(false)
        expect(w.state.files[path]?.deleted, path).toBe(true)
      }
      const conflicts = w.engine.listConflicts()
      expect(conflicts).toHaveLength(1)
      expect(conflicts[0]).toMatchObject({
        kind: 'file',
        path: changedPath,
        reason: 'delete-modify',
        peerId: 'device-a',
        localHash: sha256(changedBytes),
        baseHash: originalHashes[changedPath],
      })
      const trash = await w.engine.listTrash()
      expect(trash.map((item) => item.path).sort()).toEqual([...paths.slice(1)].sort())
      expect(w.engine.fileVersions(paths[1]!).some((entry) => entry.source === 'delete')).toBe(true)
    } finally {
      w.engine.dispose()
    }
  })

  it('keep local resets baseline, queues re-push for the peer, and the next sync restores remote files without a new prompt', async () => {
    const seed = seedFiles(6)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const repo = remoteHarness(paths, port)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, baseHashes(w, paths))
      for (const path of paths) delete repo.files[path]
      const blocked = await w.engine.syncPeer('device-a', false)
      expect(blocked.error).toBe('delete-guard')
      const batch = w.engine.listDeletionBatches()[0]!
      expect(batch.direction).toBe('remote')

      expect(await w.engine.keepDeletionBatch(batch.id)).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      expect(Object.keys(w.state.peers['device-a']?.files ?? {})).toEqual([])
      expect(w.state.pendingPush.filter((entry) => entry.peerId === 'device-a')).toHaveLength(6)

      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      expect(repo.calls.putFile).toBe(6)
      expect(repo.calls.deleteFile).toBe(0)
      expect(Object.keys(repo.files).sort()).toEqual([...paths].sort())
      for (const path of paths) expect(port.files.has(path)).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])

      const again = await w.engine.syncPeer('device-a', true)
      expect(again.ok).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      expect(port.files.size).toBeGreaterThanOrEqual(6)
    } finally {
      w.engine.dispose()
    }
  })

  it('auto-closes an active remote batch without executing when the peer no longer requests those deletions', async () => {
    const seed = seedFiles(6)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const repo = remoteHarness(paths, port)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, baseHashes(w, paths))
      const originalFiles = { ...repo.files }
      for (const path of paths) delete repo.files[path]
      expect((await w.engine.syncPeer('device-a', false)).error).toBe('delete-guard')
      expect(w.engine.listDeletionBatches()).toHaveLength(1)

      for (const [path, item] of Object.entries(originalFiles)) repo.files[path] = item
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      for (const path of paths) {
        expect(port.files.has(path), path).toBe(true)
        expect(w.state.files[path]?.deleted, path).toBeFalsy()
      }
      expect(await w.engine.listTrash()).toEqual([])
      expect(repo.calls.deleteFile).toBe(0)
    } finally {
      w.engine.dispose()
    }
  })

  it('local bulk deletion is held as a persisted batch; keep restores missing files from the peer without propagating deletes', async () => {
    const seed = seedFiles(30)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const repo = remoteHarness(paths, port)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, baseHashes(w, paths))
      const removed = paths.slice(0, 21)
      for (const path of removed) await port.remove(path)
      await w.engine.scanAll()
      let batches = w.engine.listDeletionBatches()
      expect(batches).toHaveLength(1)
      expect(batches[0]).toMatchObject({ direction: 'local', count: 21, total: 30, percent: 70 })
      expect(batches[0]!.files.map((item) => item.path).sort()).toEqual([...removed].sort())
      for (const path of removed) {
        expect(w.state.files[path]?.deleted, path).toBeFalsy()
        expect(port.files.has(path), path).toBe(false)
      }
      await w.engine.scanAll()
      expect(w.engine.listDeletionBatches()).toHaveLength(1)
      expect(w.engine.listDeletionBatches()[0]!.id).toBe(batches[0]!.id)

      const reloaded = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
      try {
        reloaded.state.files = Object.fromEntries(Object.entries(w.state.files).map(([key, meta]) => [key, { ...meta }]))
        await reloaded.init()
        const restoredBatches = reloaded.engine.listDeletionBatches()
        expect(restoredBatches).toHaveLength(1)
        expect(restoredBatches[0]!.id).toBe(batches[0]!.id)
        expect(restoredBatches[0]!.count).toBe(21)
      } finally {
        reloaded.engine.dispose()
      }

      const batchId = batches[0]!.id
      expect(await w.engine.keepDeletionBatch(batchId)).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      expect(report.pulled).toBe(21)
      expect(repo.calls.deleteFile).toBe(0)
      expect(repo.calls.download).toBe(21)
      for (const path of paths) {
        expect(port.files.has(path), path).toBe(true)
        expect(w.state.files[path]?.deleted, path).toBeFalsy()
      }
      expect((await w.engine.syncPeer('device-a', true)).ok).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
    } finally {
      w.engine.dispose()
    }
  })

  it('confirming a local bulk deletion tombstones missing paths and syncs those deletions to the peer', async () => {
    const seed = seedFiles(30)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const repo = remoteHarness(paths, port)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, baseHashes(w, paths))
      const removed = paths.slice(0, 21)
      for (const path of removed) await port.remove(path)
      await w.engine.scanAll()
      const batch = w.engine.listDeletionBatches()[0]!
      expect(batch.direction).toBe('local')
      expect(await w.engine.confirmDeletionBatch(batch.id)).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      for (const path of removed) {
        expect(port.files.has(path), path).toBe(false)
        expect(w.state.files[path]?.deleted, path).toBe(true)
      }
      for (const path of paths.slice(21)) {
        expect(port.files.has(path), path).toBe(true)
        expect(w.state.files[path]?.deleted, path).toBeFalsy()
      }
      const report = await w.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(true)
      expect(report.deletedRemote).toBe(21)
      expect(repo.calls.deleteFile).toBe(21)
      expect(Object.keys(repo.files).sort()).toEqual([...paths.slice(21)].sort())
      expect(w.engine.listDeletionBatches()).toEqual([])
    } finally {
      w.engine.dispose()
    }
  })

  it('small local deletions below the threshold tombstone immediately without a batch', async () => {
    const seed = seedFiles(30)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const w = new Node('device-b', {}, { port, clock: new ManualClock() })
    try {
      await w.init()
      const removed = paths.slice(0, 9)
      for (const path of removed) await port.remove(path)
      await w.engine.scanAll()
      expect(w.engine.listDeletionBatches()).toEqual([])
      for (const path of removed) expect(w.state.files[path]?.deleted, path).toBe(true)
    } finally {
      w.engine.dispose()
    }
  })

  it('renames are paired by same content hash locally and remotely and never counted as deletions', async () => {
    // Local rename scan: 6 old paths gone + 6 new paths same bytes
    const seed = seedFiles(6)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const w = new Node('device-b', {}, { port, clock: new ManualClock() })
    try {
      await w.init()
      for (const path of paths) {
        const bytes = (await port.read(path)).slice()
        const next = path.replace('/f', '/renamed-f')
        await port.write(next, bytes)
        await port.remove(path)
      }
      await w.engine.scanAll()
      expect(w.engine.listDeletionBatches()).toEqual([])
      for (const path of paths) expect(w.state.files[path]?.deleted, path).toBe(true)
      for (const path of paths) {
        const next = path.replace('/f', '/renamed-f')
        expect(w.state.files[next]?.deleted, next).toBeFalsy()
      }
    } finally {
      w.engine.dispose()
    }

    // Remote rename: old paths local + remote new paths same hashes -> no batch, old safely deleted, new pulled
    const seed2 = seedFiles(6, 'r')
    const oldPaths = Object.keys(seed2)
    const port2 = new MemoryPort(seed2)
    const newPaths = oldPaths.map((path) => path.replace('/r', '/moved-r'))
    const repo = remoteHarness(oldPaths, port2)
    // 远端把文件改名为 newPaths：直接从 files 重命名键
    for (const [index, oldPath] of oldPaths.entries()) {
      const item = repo.files[oldPath]
      if (item) {
        repo.files[newPaths[index]!] = item
        delete repo.files[oldPath]
      }
    }
    const w2 = new Node('device-b', {}, { port: port2, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w2.init()
      addTestPeer(w2)
      setBase(w2, baseHashes(w2, oldPaths))
      const report = await w2.engine.syncPeer('device-a', false)
      expect(report.ok).toBe(true)
      expect(w2.engine.listDeletionBatches()).toEqual([])
      expect(repo.calls.deleteFile).toBe(0)
      for (const oldPath of oldPaths) {
        expect(port2.files.has(oldPath), oldPath).toBe(false)
        expect(w2.state.files[oldPath]?.deleted, oldPath).toBe(true)
      }
      for (const newPath of newPaths) {
        expect(port2.files.has(newPath), newPath).toBe(true)
        expect(w2.state.files[newPath]?.deleted, newPath).toBeFalsy()
      }
    } finally {
      w2.engine.dispose()
    }
  })

  it('R1: keeping a local batch clears file pendingPush for all peers; remote keep dedupes existing push', async () => {
    const seed = seedFiles(30)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const repo = remoteHarness(paths, port)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, baseHashes(w, paths))
      const missing = paths.slice(0, 21)
      for (const path of missing) await port.remove(path)
      await w.engine.scanAll()
      const batch = w.engine.listDeletionBatches()[0]!
      expect(batch.direction).toBe('local')
      w.state.pendingPush.push(
        { peerId: 'device-a', kind: 'file', path: missing[0]! },
        { peerId: 'ghost-peer', kind: 'file', path: missing[0]! },
        { peerId: 'device-a', kind: 'file', path: paths[29]! },
      )
      expect(await w.engine.keepDeletionBatch(batch.id)).toBe(true)
      expect(w.state.pendingPush.some((entry) => entry.kind === 'file' && entry.path === missing[0])).toBe(false)
      expect(w.state.pendingPush.some((entry) => entry.peerId === 'device-a' && entry.path === paths[29])).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      expect(repo.calls.deleteFile).toBe(0)
      for (const path of missing) {
        expect(port.files.has(path), path).toBe(true)
        expect(repo.files[path], path).toBeTruthy()
      }
    } finally {
      w.engine.dispose()
    }

    const seed2 = seedFiles(6, 'q')
    const paths2 = Object.keys(seed2)
    const port2 = new MemoryPort(seed2)
    const repo2 = remoteHarness(paths2, port2)
    const w2 = new Node('device-b', {}, { port: port2, clock: new ManualClock(), createWsClient: () => repo2.transport })
    try {
      await w2.init()
      addTestPeer(w2)
      setBase(w2, baseHashes(w2, paths2))
      for (const path of paths2) delete repo2.files[path]
      expect((await w2.engine.syncPeer('device-a', false)).error).toBe('delete-guard')
      const batch = w2.engine.listDeletionBatches()[0]!
      w2.state.pendingPush.push({ peerId: 'device-a', kind: 'file', path: paths2[0]! })
      expect(await w2.engine.keepDeletionBatch(batch.id)).toBe(true)
      const pushes = w2.state.pendingPush.filter((entry) => entry.peerId === 'device-a' && entry.kind === 'file')
      expect(pushes).toHaveLength(6)
      expect(pushes.filter((entry) => entry.path === paths2[0])).toHaveLength(1)
    } finally {
      w2.engine.dispose()
    }
  })

  it('R2: confirming a remote batch re-fetches peer state; restored files close the batch without deleting and unreachable peer fails closed', async () => {
    const seed = seedFiles(8)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const repo = remoteHarness(paths, port)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, baseHashes(w, paths))
      const originalFiles = { ...repo.files }
      for (const path of paths) delete repo.files[path]
      expect((await w.engine.syncPeer('device-a', false)).error).toBe('delete-guard')
      const batch = w.engine.listDeletionBatches()[0]!
      expect(batch.direction).toBe('remote')

      // 对端已经恢复文件，但本地未重新同步：confirm 必须自校验并关闭批次，不能删除本地/远端恢复内容
      for (const [path, item] of Object.entries(originalFiles)) repo.files[path] = item
      expect(await w.engine.confirmDeletionBatch(batch.id)).toBe(false)
      expect(w.engine.listDeletionBatches()).toEqual([])
      for (const path of paths) {
        expect(port.files.has(path), path).toBe(true)
        expect(w.state.files[path]?.deleted, path).toBeFalsy()
        expect(repo.files[path], path).toBeTruthy()
      }
      const after = await w.engine.syncPeer('device-a', true)
      expect(after.ok).toBe(true)
      expect(repo.calls.deleteFile).toBe(0)
      for (const path of paths) expect(repo.files[path], path).toBeTruthy()
    } finally {
      w.engine.dispose()
    }

    const seed2 = seedFiles(6, 'z')
    const paths2 = Object.keys(seed2)
    const port2 = new MemoryPort(seed2)
    const repo2 = remoteHarness(paths2, port2)
    const w2 = new Node('device-b', {}, {
      port: port2,
      clock: new ManualClock(),
      createWsClient: () => repo2.transport,
      http: async () => {
        throw new SyncHttpError('network')
      },
    })
    try {
      await w2.init()
      addTestPeer(w2)
      setBase(w2, baseHashes(w2, paths2))
      for (const path of paths2) delete repo2.files[path]
      expect((await w2.engine.syncPeer('device-a', false)).error).toBe('delete-guard')
      const batch = w2.engine.listDeletionBatches()[0]!
      w2.settings.peers.find((peer) => peer.id === 'device-a')!.transport = 'http'
      expect(await w2.engine.confirmDeletionBatch(batch.id)).toBe(false)
      expect(w2.engine.listDeletionBatches()).toHaveLength(1)
      for (const path of paths2) {
        expect(port2.files.has(path), path).toBe(true)
        expect(w2.state.files[path]?.deleted, path).toBeFalsy()
      }
    } finally {
      w2.engine.dispose()
    }
  })

  it('R3: keep/confirm wait behind the LocalWriteGate and repeated calls are idempotent (only one succeeds)', async () => {
    const seed = seedFiles(2)
    const [p1, p2] = Object.keys(seed) as [string, string]
    const port = new MemoryPort(seed)
    const hashOf = (text: string) => sha256(new TextEncoder().encode(text))
    let releaseState: () => void = () => {}
    let stateStarted: () => void = () => {}
    const stateStartedPromise = new Promise<void>((resolve) => {
      stateStarted = resolve
    })
    const stateGate = new Promise<void>((resolve) => {
      releaseState = resolve
    })
    const remote = manifestFor('device-a', {
      [p1]: { hash: hashOf(seed[p1]!), size: seed[p1]!.length, mtime: 1 },
      [p2]: { hash: hashOf(seed[p2]!), size: seed[p2]!.length, mtime: 1 },
    })
    const w = new Node('device-b', {}, {
      port,
      clock: new ManualClock(),
      createWsClient: () =>
        transportFrom({
          state: async () => {
            stateStarted()
            await stateGate
            return remote
          },
        }),
    })
    try {
      await w.init()
      addTestPeer(w)
      const syncing = w.engine.syncPeer('device-a', true)
      await stateStartedPromise
      await port.remove(p1)
      await port.remove(p2)
      await w.engine.deletionBatches.add({
        id: 'local-keep',
        direction: 'local',
        peerId: '',
        peerName: '',
        createdAt: 1,
        files: [{ path: p1, hash: hashOf(seed[p1]!) }],
        count: 1,
        total: 2,
        percent: 50,
      })
      await w.engine.deletionBatches.add({
        id: 'local-confirm',
        direction: 'local',
        peerId: '',
        peerName: '',
        createdAt: 2,
        files: [{ path: p2, hash: hashOf(seed[p2]!) }],
        count: 1,
        total: 2,
        percent: 50,
      })
      let keepSettled = false
      let confirmSettled = false
      const keep = w.engine.keepDeletionBatch('local-keep').then((value) => {
        keepSettled = true
        return value
      })
      const confirm = w.engine.confirmDeletionBatch('local-confirm').then((value) => {
        confirmSettled = true
        return value
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(keepSettled).toBe(false)
      expect(confirmSettled).toBe(false)
      expect(w.engine.listDeletionBatches()).toHaveLength(2)
      expect(w.state.files[p1] && !w.state.files[p1]!.deleted).toBeTruthy()
      expect(w.state.files[p2] && !w.state.files[p2]!.deleted).toBeTruthy()
      releaseState()
      await syncing
      expect(await keep).toBe(true)
      expect(await confirm).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      expect(w.state.files[p1]).toBeUndefined()
      expect(w.state.files[p2]?.deleted).toBe(true)
    } finally {
      w.engine.dispose()
    }

    // 同一批次并发/重复 keep 与 confirm：只生效一次
    const seed3 = seedFiles(2, 'd')
    const [d1, d2] = Object.keys(seed3) as [string, string]
    const port3 = new MemoryPort(seed3)
    const hash3 = (text: string) => sha256(new TextEncoder().encode(text))
    const w3 = new Node('device-b', {}, { port: port3, clock: new ManualClock() })
    try {
      await w3.init()
      await port3.remove(d1)
      await port3.remove(d2)
      await w3.engine.deletionBatches.add({
        id: 'double-keep',
        direction: 'local',
        peerId: '',
        peerName: '',
        createdAt: 1,
        files: [{ path: d1, hash: hash3(seed3[d1]!) }],
        count: 1,
        total: 2,
        percent: 50,
      })
      await w3.engine.deletionBatches.add({
        id: 'double-confirm',
        direction: 'local',
        peerId: '',
        peerName: '',
        createdAt: 2,
        files: [{ path: d2, hash: hash3(seed3[d2]!) }],
        count: 1,
        total: 2,
        percent: 50,
      })
      expect(await Promise.all([w3.engine.keepDeletionBatch('double-keep'), w3.engine.keepDeletionBatch('double-keep')])).toEqual([true, false])
      expect(await Promise.all([w3.engine.confirmDeletionBatch('double-confirm'), w3.engine.confirmDeletionBatch('double-confirm')])).toEqual([true, false])
      expect(w3.engine.listDeletionBatches()).toEqual([])
    } finally {
      w3.engine.dispose()
    }
  })

  it('R3: confirm hashes the same bytes it snapshots/trashes (no second-read TOCTOU)', async () => {
    const enc = (value: string) => new TextEncoder().encode(value)
    const original = 'AAA'
    const changed = 'BBB'
    const hashA = sha256(enc(original))
    class FlipReadPort extends MemoryPort {
      armed = false
      reads = 0
      override async read(path: string): Promise<Uint8Array> {
        if (this.armed && path === 'notes/a.md') {
          this.reads += 1
          if (this.reads >= 2) return enc(changed)
        }
        return await super.read(path)
      }
    }
    const port = new FlipReadPort({ 'notes/a.md': original })
    const repo = remoteHarness(['notes/a.md'], port)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, { 'notes/a.md': hashA })
      delete repo.files['notes/a.md']
      await w.engine.deletionBatches.add({
        id: 'remote-toctou',
        direction: 'remote',
        peerId: 'device-a',
        peerName: 'A',
        createdAt: 1,
        files: [{ path: 'notes/a.md', hash: hashA }],
        count: 1,
        total: 1,
        percent: 100,
      })
      port.armed = true
      expect(await w.engine.confirmDeletionBatch('remote-toctou')).toBe(true)
      expect(port.reads).toBe(1)
      expect(port.files.has('notes/a.md')).toBe(false)
      const trash = await w.engine.listTrash()
      expect(trash).toHaveLength(1)
      const trashBytes = await w.engine.deps.store.readBinary(trash[0]!.name)
      expect(new TextDecoder().decode(trashBytes!)).toBe(original)
      const deleted = w.engine.fileVersions('notes/a.md').filter((item) => item.source === 'delete')
      expect(deleted[0]?.hash).toBe(hashA)
      expect(deleted.some((item) => item.hash === sha256(enc(changed)))).toBe(false)
    } finally {
      w.engine.dispose()
    }
  })

  it('R8: read failures abort confirm/delete/tombstone without marking success or losing the batch', async () => {
    const enc = (value: string) => new TextEncoder().encode(value)
    const original = 'AAA'
    const hashA = sha256(enc(original))
    class ThrowReadPort extends MemoryPort {
      armed = false
      override async read(path: string): Promise<Uint8Array> {
        if (this.armed && (path === 'notes/a.md' || path === 'notes/b.md')) throw new Error('io-fail')
        return await super.read(path)
      }
    }
    const port = new ThrowReadPort({ 'notes/a.md': original, 'notes/b.md': 'BBB' })
    const repo = remoteHarness(['notes/a.md'], port)
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, { 'notes/a.md': hashA })
      delete repo.files['notes/a.md']
      await w.engine.deletionBatches.add({
        id: 'remote-read-fail',
        direction: 'remote',
        peerId: 'device-a',
        peerName: 'A',
        createdAt: 1,
        files: [{ path: 'notes/a.md', hash: hashA }],
        count: 1,
        total: 1,
        percent: 100,
      })
      port.armed = true
      await expect(w.engine.confirmDeletionBatch('remote-read-fail')).rejects.toThrow('io-fail')
      expect(w.engine.listDeletionBatches().map((batch) => batch.id)).toEqual(['remote-read-fail'])
      expect(port.files.has('notes/a.md')).toBe(true)
      expect(w.state.files['notes/a.md']?.deleted).toBeFalsy()
      const ledger = await w.engine.ledger.tail(20)
      expect(ledger.some((entry) => entry.action === 'delete-local' && entry.path === 'notes/a.md' && entry.result === 'ok')).toBe(false)
      expect(await w.engine.listTrash()).toEqual([])

      await expect(w.engine.applyIncomingDelete('notes/b.md', 'device-a')).rejects.toThrow('io-fail')
      expect(port.files.has('notes/b.md')).toBe(true)
      expect(w.state.files['notes/b.md']?.deleted).toBeFalsy()
      // 同批次可重试：解除读失败后确认成功，之前不会因误记“已删除”丢文件
      port.armed = false
      expect(await w.engine.confirmDeletionBatch('remote-read-fail')).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      expect(port.files.has('notes/a.md')).toBe(false)
      expect((await w.engine.listTrash()).length).toBe(1)
      expect(w.engine.fileVersions('notes/a.md').some((item) => item.source === 'delete' && item.hash === hashA)).toBe(true)
    } finally {
      w.engine.dispose()
    }
  })

  it('R4: deleteGuardPercent=0 clears existing local batches and tombstones missing files normally', async () => {
    const seed = seedFiles(30)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const w = new Node('device-b', {}, { port, clock: new ManualClock() })
    try {
      await w.init()
      const first = paths.slice(0, 21)
      for (const path of first) await port.remove(path)
      await w.engine.scanAll()
      expect(w.engine.listDeletionBatches()).toHaveLength(1)
      expect(w.engine.listDeletionBatches()[0]!.direction).toBe('local')
      w.settings.deleteGuardPercent = 0
      const extra = paths[21]!
      await port.remove(extra)
      await w.engine.scanAll()
      expect(w.engine.listDeletionBatches()).toEqual([])
      for (const path of [...first, extra]) {
        expect(w.state.files[path]?.deleted, path).toBe(true)
      }
      for (const path of paths.slice(22)) {
        expect(w.state.files[path]?.deleted, path).toBeFalsy()
      }
    } finally {
      w.engine.dispose()
    }
  })

  it('R5: remote rename pairs when local already has the same-hash new path copies (no batch)', async () => {
    const oldSeed: Record<string, string> = {}
    const allSeed: Record<string, string> = {}
    for (let i = 1; i <= 10; i += 1) {
      const content = `rename-content-${i}`
      oldSeed[`notes/old-${i}.md`] = content
      allSeed[`notes/old-${i}.md`] = content
      allSeed[`notes/new-${i}.md`] = content
    }
    const oldPaths = Object.keys(oldSeed)
    const newPaths = oldPaths.map((path) => path.replace('/old-', '/new-'))
    const port = new MemoryPort(allSeed)
    const repo = remoteHarness(oldPaths, port)
    for (const [index, oldPath] of oldPaths.entries()) {
      const item = repo.files[oldPath]
      if (!item) continue
      repo.files[newPaths[index]!] = item
      delete repo.files[oldPath]
    }
    const w = new Node('device-b', {}, { port, clock: new ManualClock(), createWsClient: () => repo.transport })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, Object.fromEntries(oldPaths.map((path) => [path, sha256(new TextEncoder().encode(oldSeed[path]!))])))
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      expect(w.engine.listDeletionBatches()).toEqual([])
      expect(report.error).toBeUndefined()
      for (const path of oldPaths) {
        expect(port.files.has(path), path).toBe(false)
        expect(w.state.files[path]?.deleted, path).toBe(true)
      }
      for (const path of newPaths) {
        expect(port.files.has(path), path).toBe(true)
        expect(w.state.files[path]?.deleted, path).toBeFalsy()
      }
    } finally {
      w.engine.dispose()
    }
  })

  it('R6: forgetPeer removes that peer remote batches and pendingPush while leaving other peers/local batches', async () => {
    const w = new Node('device-b', {}, { clock: new ManualClock() })
    try {
      await w.init()
      const hash = 'hash'
      const remoteA = {
        id: 'remote-a', direction: 'remote' as const, peerId: 'peer-a', peerName: 'A', createdAt: 1,
        files: [{ path: 'a.md', hash }], count: 1, total: 1, percent: 100,
      }
      const remoteB = {
        id: 'remote-b', direction: 'remote' as const, peerId: 'peer-b', peerName: 'B', createdAt: 2,
        files: [{ path: 'b.md', hash }], count: 1, total: 1, percent: 100,
      }
      const local = {
        id: 'local-c', direction: 'local' as const, peerId: '', peerName: '', createdAt: 3,
        files: [{ path: 'c.md', hash }], count: 1, total: 1, percent: 100,
      }
      await w.engine.deletionBatches.add(remoteA)
      await w.engine.deletionBatches.add(remoteB)
      await w.engine.deletionBatches.add(local)
      w.state.pendingPush.push(
        { peerId: 'peer-a', kind: 'file', path: 'a.md' },
        { peerId: 'peer-b', kind: 'file', path: 'b.md' },
      )
      await w.engine.forgetPeer('peer-a')
      expect(w.engine.listDeletionBatches().map((batch) => batch.id).sort()).toEqual(['local-c', 'remote-b'])
      expect(w.state.pendingPush).toEqual([{ peerId: 'peer-b', kind: 'file', path: 'b.md' }])
    } finally {
      w.engine.dispose()
    }
  })

  it('Q3: confirm remote rejects remote manifest with protocol !== 1 and keeps the batch/files untouched', async () => {
    const seed = seedFiles(8)
    const paths = Object.keys(seed)
    const port = new MemoryPort(seed)
    const repo = remoteHarness(paths, port)
    let currentTransport: PeerTransport = repo.transport
    const w = new Node('device-b', {}, {
      port,
      clock: new ManualClock(),
      createWsClient: () => currentTransport,
    })
    try {
      await w.init()
      addTestPeer(w)
      setBase(w, baseHashes(w, paths))
      for (const path of paths) delete repo.files[path]
      expect((await w.engine.syncPeer('device-a', false)).error).toBe('delete-guard')
      const batch = w.engine.listDeletionBatches()[0]!
      expect(batch.direction).toBe('remote')
      expect(batch.files).toHaveLength(8)

      // 同 deviceId 但 protocol=2 的远端清单：confirm 必须 fail-closed，不按不兼容协议删本地
      currentTransport = {
        ...repo.transport,
        state: async () => ({ ...repo.manifest(), protocol: 2 } as unknown as Manifest),
      }
      expect(await w.engine.confirmDeletionBatch(batch.id)).toBe(false)
      expect(w.engine.listDeletionBatches().map((item) => item.id)).toEqual([batch.id])
      expect(w.engine.listDeletionBatches()[0]!.files).toHaveLength(8)
      for (const path of paths) {
        expect(port.files.has(path), path).toBe(true)
        expect(w.state.files[path]?.deleted, path).toBeFalsy()
      }
      expect(await w.engine.listTrash()).toEqual([])
      const ledger = await w.engine.ledger.tail(30)
      expect(ledger.some((entry) => entry.action === 'delete-local' && entry.result === 'ok')).toBe(false)
    } finally {
      w.engine.dispose()
    }
  })
})

describe('S5 review response G1-G3', () => {
  it('G1: gated rescan waits for an in-flight outbound sync and only recovers temp after the gate is released', async () => {
    const enc = (value: string) => new TextEncoder().encode(value)
    const port = new MemoryPort({ 'notes/a.md': 'same' })
    const hash = sha256(enc('same'))
    let releaseState: () => void = () => {}
    let stateStarted: () => void = () => {}
    const stateStartedPromise = new Promise<void>((resolve) => {
      stateStarted = resolve
    })
    const stateGate = new Promise<void>((resolve) => {
      releaseState = resolve
    })
    let transportCalls = 0
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () =>
        transportFrom({
          lock: async () => true,
          unlock: async () => {},
          state: async () => {
            transportCalls += 1
            stateStarted()
            await stateGate
            return manifestFor('device-a', { 'notes/a.md': { hash, size: 4, mtime: 1 } })
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:8747',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const syncing = w.engine.syncPeer('device-a', true)
      await stateStartedPromise
      const orphan = tempFilePathFor('notes/a.md', 'outbound-orphan')
      await port.write(orphan, enc('newer'))
      let rescanSettled = false
      const rescan = w.engine.rescan().then(() => {
        rescanSettled = true
      })
      await Promise.resolve()
      expect(transportCalls).toBe(1)
      expect(rescanSettled).toBe(false)
      expect(port.files.has(orphan)).toBe(true)
      releaseState()
      const report = await syncing
      expect(report.ok).toBe(true)
      await rescan
      expect(rescanSettled).toBe(true)
      expect(port.files.has(orphan)).toBe(false)
      expect(port.text('notes/a.md')).toBe('same')
    } finally {
      w.engine.dispose()
    }
  })

  it('G1: rescan waits for an in-flight inbound apply write and stays out of its temp/state window', async () => {
    const enc = (value: string) => new TextEncoder().encode(value)
    class PausedPort extends MemoryPort {
      private pauseArmed = true
      private paused = false
      private releaseWait: () => void = () => {}
      private startedWait: () => void = () => {}
      readonly started = new Promise<void>((resolve) => {
        this.startedWait = resolve
      })
      private readonly blocked = new Promise<void>((resolve) => {
        this.releaseWait = resolve
      })
      release(): void {
        this.releaseWait()
      }
      override async write(path: string, data: Uint8Array): Promise<void> {
        await super.write(path, data)
        if (this.pauseArmed && !this.paused && path.includes('.bz-sync-tmp')) {
          this.pauseArmed = false
          this.paused = true
          this.startedWait()
          await this.blocked
        }
      }
    }
    const port = new PausedPort()
    const w = new Node('device-b', {}, { clock: new ManualClock(), port })
    try {
      await w.init()
      const inbound = w.engine.applyIncomingFile('notes/in.md', enc('incoming'))
      await port.started
      expect(port.files.has('notes/in.md')).toBe(false)
      let rescanSettled = false
      const rescan = w.engine.rescan().then(() => {
        rescanSettled = true
      })
      await Promise.resolve()
      expect(rescanSettled).toBe(false)
      expect(port.files.has('notes/in.md')).toBe(false)
      port.release()
      await inbound
      await rescan
      expect(rescanSettled).toBe(true)
      expect(port.text('notes/in.md')).toBe('incoming')
    } finally {
      w.engine.dispose()
    }
  })

  it('G1: restoreTrash and undoEntry are local writes gated behind outbound sync and apply after release', async () => {
    const enc = (value: string) => new TextEncoder().encode(value)
    let releaseState: () => void = () => {}
    let stateStarted: () => void = () => {}
    const stateStartedPromise = new Promise<void>((resolve) => {
      stateStarted = resolve
    })
    const stateGate = new Promise<void>((resolve) => {
      releaseState = resolve
    })
    const w = new Node('device-b', { 'notes/a.md': 'current' }, {
      clock: new ManualClock(),
      createWsClient: () =>
        transportFrom({
          lock: async () => true,
          unlock: async () => {},
          state: async () => {
            stateStarted()
            await stateGate
            return manifestFor('device-a')
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:8747',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const syncing = w.engine.syncPeer('device-a', true)
      await stateStartedPromise
      const undoId = await w.engine.undo.push({
        path: 'notes/a.md',
        label: 'test',
        before: enc('old'),
      })
      await w.engine.deps.store.writeBinary('trash/2026-12-17T00-00-00-000Z/notes/trash.md', enc('from-trash'))
      let undoDone = false
      let restoreDone = false
      const undo = w.engine.undoEntry(undoId).then((value) => {
        undoDone = true
        return value
      })
      const restore = w.engine.restoreTrash('trash/2026-12-17T00-00-00-000Z/notes/trash.md').then((value) => {
        restoreDone = true
        return value
      })
      await Promise.resolve()
      expect(undoDone).toBe(false)
      expect(restoreDone).toBe(false)
      expect(text(w, 'notes/a.md')).toBe('current')
      expect(w.port.files.has('notes/trash.md')).toBe(false)
      releaseState()
      await syncing
      expect(await undo).toBe(true)
      expect(await restore).toBe('notes/trash.md')
      expect(undoDone).toBe(true)
      expect(restoreDone).toBe(true)
      expect(text(w, 'notes/a.md')).toBe('old')
      expect(text(w, 'notes/trash.md')).toBe('from-trash')
    } finally {
      w.engine.dispose()
    }
  })

  it('G3: dispose wakes a sync queued behind a local write and it returns without touching transport', async () => {
    const enc = (value: string) => new TextEncoder().encode(value)
    class PausedPort extends MemoryPort {
      private pauseArmed = true
      private paused = false
      private releaseWait: () => void = () => {}
      private startedWait: () => void = () => {}
      readonly started = new Promise<void>((resolve) => {
        this.startedWait = resolve
      })
      private readonly blocked = new Promise<void>((resolve) => {
        this.releaseWait = resolve
      })
      release(): void {
        this.releaseWait()
      }
      override async write(path: string, data: Uint8Array): Promise<void> {
        await super.write(path, data)
        if (this.pauseArmed && !this.paused && path.includes('.bz-sync-tmp')) {
          this.pauseArmed = false
          this.paused = true
          this.startedWait()
          await this.blocked
        }
      }
    }
    const port = new PausedPort()
    let transportCalls = 0
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () => {
            transportCalls += 1
            return manifestFor('device-a')
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:8747',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      const inbound = w.engine.applyIncomingFile('notes/in.md', enc('in'))
      await port.started
      const reportPromise = w.engine.syncPeer('device-a', false)
      await Promise.resolve()
      w.engine.dispose()
      port.release()
      await inbound
      const report = await reportPromise
      expect(report.error).toBe('disposed')
      expect(transportCalls).toBe(0)
    } finally {
      w.engine.dispose()
    }
  })

  it('G3/F2 positive: normal identity flush sends pending file put, file delete and record data updates', async () => {
    const enc = (value: string) => new TextEncoder().encode(value)
    const existing = 'existing'
    const port = new MemoryPort({ 'notes/existing.md': existing })
    const calls = { state: 0, putFile: 0, deleteFile: 0, putData: 0, commit: 0 }
    const callsSeen: Array<{ path?: string; id?: string }> = []
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () => {
            calls.state += 1
            return manifestFor('device-a', { 'notes/existing.md': { hash: sha256(enc(existing)), size: existing.length, mtime: 1 } })
          },
          putFile: async (path) => {
            calls.putFile += 1
            callsSeen.push({ path })
          },
          deleteFile: async (path) => {
            calls.deleteFile += 1
            callsSeen.push({ path })
          },
          putData: async (_collection, entries) => {
            calls.putData += 1
            callsSeen.push({ id: entries[0]?.id })
          },
          commit: async () => {
            calls.commit += 1
          },
        }),
    })
    try {
      await w.init()
      w.addPeer({
        id: 'device-a',
        name: 'A',
        address: '127.0.0.1:8747',
        token: 'shared-token',
        platform: 'desktop',
        hasServer: true,
        transport: 'ws',
      })
      w.state.pendingPush = [
        { peerId: 'device-a', kind: 'file', path: 'notes/existing.md' },
        { peerId: 'device-a', kind: 'file', path: 'notes/gone.md' },
        { peerId: 'device-a', kind: 'record', path: '', collection: 'c', id: '1' },
      ]
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      expect(calls.state).toBe(2)
      expect(calls.putFile).toBe(1)
      expect(calls.deleteFile).toBe(1)
      expect(calls.putData).toBe(1)
      expect(callsSeen).toEqual([
        { path: 'notes/existing.md' },
        { path: 'notes/gone.md' },
        { id: '1' },
      ])
      expect(w.state.pendingPush).toEqual([])
    } finally {
      w.engine.dispose()
    }
  })

  it('G3: disposed engine rejects rescan no-op and local UI writes with disposed, and gate refuses new entries', async () => {
    const w = new Node('device-b', {}, { clock: new ManualClock() })
    await w.init()
    w.engine.dispose()
    await expect(w.engine.rescan()).resolves.toBeUndefined()
    await expect(w.engine.restoreVersion('notes/a.md', 'hash')).rejects.toThrow('disposed')
    await expect(w.engine.undoEntry('missing')).rejects.toThrow('disposed')
    await expect(w.engine.restoreTrash('trash/none')).rejects.toThrow('disposed')
  })
})

describe('S8 restore center engine behavior', () => {
  const enc = (value: string) => new TextEncoder().encode(value)

  function peerOf(id: string, name: string): { id: string; name: string; address: string; token: string; platform: 'desktop'; hasServer: boolean; autoSync: boolean; transport: 'ws' } {
    return { id, name, address: '127.0.0.1:9901', token: 'shared-token', platform: 'desktop', hasServer: true, autoSync: true, transport: 'ws' }
  }

  it('pull records source peer/name and shared batchId for pre-snapshot and incoming content', async () => {
    const port = new MemoryPort({ 'notes/a.md': 'local-old' })
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () =>
            manifestFor('device-a', {
              'notes/a.md': { hash: sha256(enc('remote-new')), size: 10, mtime: 2 },
            }),
          download: async () => enc('remote-new'),
        }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('device-a', 'Phone'))
      w.state.peers['device-a'] = {
        name: 'Phone',
        files: { 'notes/a.md': sha256(enc('local-old')) },
        data: {},
        dataDeleted: {},
      }
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      expect(text(w, 'notes/a.md')).toBe('remote-new')
      const versions = w.engine.fileVersions('notes/a.md')
      const pulled = versions.filter((item) => item.source === 'pull')
      expect(pulled.length).toBe(2)
      for (const item of pulled) {
        expect(item.peerId).toBe('device-a')
        expect(item.peerName).toBe('Phone')
        expect(item.batchId).toBeTruthy()
      }
      expect(pulled[0]!.batchId).toBe(pulled[1]!.batchId)
      expect(new Set(pulled.map((item) => item.hash))).toEqual(new Set([sha256(enc('local-old')), sha256(enc('remote-new'))]))
    } finally {
      w.engine.dispose()
    }
  })

  it('auto-merge records both snapshots as merge from the peer with one batchId', async () => {
    const base = 'line1\nline2\n'
    const local = 'LINE1\nline2\n'
    const remote = 'line1\nline2 changed\n'
    const port = new MemoryPort({ 'notes/a.md': local })
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () =>
            manifestFor('device-a', {
              'notes/a.md': { hash: sha256(enc(remote)), size: remote.length, mtime: 2 },
            }),
          download: async () => enc(remote),
        }),
    })
    try {
      await w.init()
      await w.engine.blobs.putText(sha256(enc(base)), base)
      w.addPeer(peerOf('device-a', 'Phone'))
      w.state.peers['device-a'] = {
        name: 'Phone',
        files: { 'notes/a.md': sha256(enc(base)) },
        data: {},
        dataDeleted: {},
      }
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      expect(text(w, 'notes/a.md')).toBe('LINE1\nline2 changed\n')
      const merged = w.engine.fileVersions('notes/a.md').filter((item) => item.source === 'merge')
      expect(merged.length).toBe(2)
      expect(merged.every((item) => item.peerId === 'device-a' && item.peerName === 'Phone')).toBe(true)
      expect(merged[0]!.batchId).toBeTruthy()
      expect(merged[0]!.batchId).toBe(merged[1]!.batchId)
    } finally {
      w.engine.dispose()
    }
  })

  it('push and remote delete snapshots record the triggering peer; inbound write/delete propagate peer via apply methods', async () => {
    const port = new MemoryPort({ 'notes/push.md': 'pushed', 'notes/del.md': 'will-delete', 'notes/in.md': 'old' })
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () =>
            manifestFor('device-a', {
              'notes/push.md': { hash: sha256(enc('old-remote')), size: 10, mtime: 1 },
            }),
          download: async () => enc('old-remote'),
        }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('device-a', 'Phone'))
      w.state.peers['device-a'] = {
        name: 'Phone',
        files: {
          'notes/push.md': sha256(enc('old-remote')),
          'notes/del.md': sha256(enc('will-delete')),
        },
        data: {},
        dataDeleted: {},
      }
      const report = await w.engine.syncPeer('device-a', true)
      expect(report.ok).toBe(true)
      const pushed = w.engine.fileVersions('notes/push.md').filter((item) => item.source === 'push')
      expect(pushed[0]).toMatchObject({ peerId: 'device-a', peerName: 'Phone' })
      expect(pushed[0]!.batchId).toBeTruthy()
      const deleted = w.engine.fileVersions('notes/del.md').filter((item) => item.source === 'delete')
      expect(deleted[0]).toMatchObject({ peerId: 'device-a', peerName: 'Phone' })
      expect(deleted[0]!.batchId).toBeTruthy()
      expect(deleted[0]!.batchId).toBe(pushed[0]!.batchId)

      await w.engine.applyIncomingFile('notes/in.md', enc('new-in'), 'device-a')
      let incoming = w.engine.fileVersions('notes/in.md').filter((item) => item.source === 'pull')
      expect(incoming.length).toBe(1)
      expect(incoming[0]).toMatchObject({ peerId: 'device-a', peerName: 'Phone' })
      // 新路径（之前没有同 hash 版本）同时记录恢复前旧内容与新内容，且共享 incoming batch
      await port.write('notes/in-new.md', enc('old-new'))
      await w.engine.applyIncomingFile('notes/in-new.md', enc('new-new'), 'device-a')
      incoming = w.engine.fileVersions('notes/in-new.md').filter((item) => item.source === 'pull')
      expect(incoming.length).toBe(2)
      expect(incoming.every((item) => item.peerId === 'device-a' && item.peerName === 'Phone')).toBe(true)
      expect(incoming[0]!.batchId).toBe(incoming[1]!.batchId)
      await w.engine.applyIncomingDelete('notes/in.md', 'device-a')
      const removed = w.engine.fileVersions('notes/in.md').filter((item) => item.source === 'delete')
      expect(removed[0]).toMatchObject({ peerId: 'device-a', peerName: 'Phone' })
    } finally {
      w.engine.dispose()
    }
  })

  it('real HTTP file-put/file-del snapshots record the sending peer through API ctx', async () => {
    const a = new Node('device-a', { 'notes/a.md': 'old' })
    await a.init()
    await a.startServer()
    const b = new Node('device-b', { 'notes/a.md': 'old' })
    await b.init()
    try {
      a.settings.peers.push(peerOf('device-b', 'Phone B'))
      b.settings.peers.push({ ...peerOf('device-a', 'Desktop A'), address: `127.0.0.1:${a.server!.port}` })
      b.state.peers['device-a'] = { name: 'Desktop A', files: { 'notes/a.md': sha256(enc('old')) }, data: {}, dataDeleted: {} }
      await b.port.write('notes/a.md', enc('new-from-b'))
      await b.engine.scanAll()
      const pushed = await b.engine.syncPeer('device-a', true)
      expect(pushed.ok).toBe(true)
      const received = a.engine.fileVersions('notes/a.md').filter((item) => item.source === 'pull')
      expect(received.length).toBeGreaterThanOrEqual(1)
      expect(received.every((item) => item.peerId === 'device-b' && item.peerName === 'Phone B')).toBe(true)
      expect(a.engine.fileVersions('notes/a.md').some((item) => item.peerName === 'Phone B' && item.batchId)).toBe(true)
      // b 删除并推送 -> a 的删除前快照来自 device-b
      await b.port.remove('notes/a.md')
      await b.engine.scanAll()
      const deleted = await b.engine.syncPeer('device-a', true)
      expect(deleted.ok).toBe(true)
      const snap = a.engine.fileVersions('notes/a.md').filter((item) => item.source === 'delete')
      expect(snap[0]).toMatchObject({ peerId: 'device-b', peerName: 'Phone B' })
      expect(snap[0]!.batchId).toBeTruthy()
    } finally {
      a.engine.dispose()
      b.engine.dispose()
      a.server?.close()
    }
  })

  it('restoreVersion snapshots current first, queues pendingPush to all peers, writes undo, rolls back, and GC keeps restored/history hashes', async () => {
    const oldBytes = enc('version-old')
    const oldHash = sha256(oldBytes)
    const currentBytes = enc('current-now')
    const currentHash = sha256(currentBytes)
    const port = new MemoryPort({ 'notes/a.md': 'current-now' })
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () => transportFrom({ lock: async () => false }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      w.addPeer(peerOf('peer-2', 'Phone Two'))
      await w.engine.blobs.put(oldHash, oldBytes)
      await w.engine.versions.record({ path: 'notes/a.md', hash: oldHash, size: oldBytes.length, mtime: 1, at: Date.now(), source: 'pull', peerId: 'peer-1', peerName: 'Phone One', batchId: 'old-batch' })
      await w.engine.restoreVersion('notes/a.md', oldHash)
      expect(text(w, 'notes/a.md')).toBe('version-old')
      const versions = w.engine.fileVersions('notes/a.md')
      const restoredBatch = versions.find((item) => item.hash === oldHash && item.batchId && item.batchId !== 'old-batch')
      const beforeSnapshot = versions.find((item) => item.hash === currentHash)
      expect(restoredBatch).toBeTruthy()
      expect(beforeSnapshot).toBeTruthy()
      expect(beforeSnapshot!.batchId).toBe(restoredBatch!.batchId)
      expect(beforeSnapshot!.source).toBe('snapshot')
      expect(beforeSnapshot!.peerId).toBeUndefined()
      expect(w.state.pendingPush).toEqual(expect.arrayContaining([
        { peerId: 'peer-1', kind: 'file', path: 'notes/a.md' },
        { peerId: 'peer-2', kind: 'file', path: 'notes/a.md' },
      ]))
      const undoList = await w.engine.undo.list()
      expect(undoList[0]).toMatchObject({ path: 'notes/a.md', label: 'restore-version' })
      expect(new TextDecoder().decode(w.engine.undo.beforeBytes(undoList[0]!))).toBe('current-now')
      expect(await w.engine.undoEntry(undoList[0]!.id)).toBe(true)
      expect(text(w, 'notes/a.md')).toBe('current-now')
      // GC 保留恢复后的 hash、恢复前快照 hash 与历史 hash
      await w.engine.blobs.put(hashOfText('only-history'), enc('only-history'))
      await w.engine.versions.record({ path: 'notes/history.md', hash: hashOfText('only-history'), size: 12, mtime: 1, at: Date.now(), source: 'pull' })
      await w.engine.gcBlobs()
      expect(await w.engine.blobs.has(oldHash)).toBe(true)
      expect(await w.engine.blobs.has(currentHash)).toBe(true)
      expect(await w.engine.blobs.has(hashOfText('only-history'))).toBe(true)
    } finally {
      w.engine.dispose()
    }
  })

  it('engine versionRetentionDays getter controls retention via injected clock and 0 disables age expiry', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const clock = new ManualClock(100 * DAY)
    const w = new Node('device-b', {}, { clock })
    try {
      await w.init()
      expect(w.settings.versionRetentionDays).toBe(30)
      await w.engine.versions.record({ path: 'notes/a.md', hash: 'too-old', size: 1, mtime: 1, at: clock.time - 31 * DAY, source: 'pull' })
      expect(w.engine.fileVersions('notes/a.md')).toEqual([])
      await w.engine.versions.record({ path: 'notes/a.md', hash: 'edge', size: 1, mtime: 1, at: clock.time - 30 * DAY, source: 'pull' })
      expect(w.engine.fileVersions('notes/a.md').map((item) => item.hash)).toEqual(['edge'])
      w.settings.versionRetentionDays = 0
      await w.engine.versions.record({ path: 'notes/b.md', hash: 'ancient', size: 1, mtime: 1, at: 1, source: 'pull' })
      expect(w.engine.fileVersions('notes/b.md').map((item) => item.hash)).toEqual(['ancient'])
      w.settings.versionRetentionDays = 30
      expect(w.engine.versionUsage().count).toBe(1)
    } finally {
      w.engine.dispose()
    }
  })

  it('restoreTrash also snapshots current content and records undo so it can be rolled back', async () => {
    const port = new MemoryPort({ 'notes/a.md': 'current-before-trash' })
    const w = new Node('device-b', {}, { clock: new ManualClock(), port, createWsClient: () => transportFrom({ lock: async () => false }) })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      await w.engine.deps.store.writeBinary('trash/2026-12-17T00-00-00-000Z/notes/a.md', enc('from-trash'))
      const path = await w.engine.restoreTrash('trash/2026-12-17T00-00-00-000Z/notes/a.md')
      expect(path).toBe('notes/a.md')
      expect(text(w, 'notes/a.md')).toBe('from-trash')
      const versions = w.engine.fileVersions('notes/a.md')
      expect(versions.some((item) => item.hash === sha256(enc('current-before-trash')) && item.source === 'snapshot')).toBe(true)
      expect(w.state.pendingPush).toContainEqual({ peerId: 'peer-1', kind: 'file', path: 'notes/a.md' })
      const undo = (await w.engine.undo.list())[0]!
      expect(undo.label).toBe('restore-trash')
      expect(await w.engine.undoEntry(undo.id)).toBe(true)
      expect(text(w, 'notes/a.md')).toBe('current-before-trash')
    } finally {
      w.engine.dispose()
    }
  })

  it('blob missing reports version-missing and never deletes current content or writes undo', async () => {
    const w = new Node('device-b', { 'notes/a.md': 'keep-me' })
    try {
      await w.init()
      await w.engine.versions.record({ path: 'notes/a.md', hash: 'missing-blob', size: 10, mtime: 1, at: Date.now(), source: 'snapshot' })
      await expect(w.engine.restoreVersion('notes/a.md', 'missing-blob')).rejects.toThrow('version-missing')
      expect(text(w, 'notes/a.md')).toBe('keep-me')
      expect(await w.engine.undo.list()).toEqual([])
      expect(w.state.pendingPush).toEqual([])
    } finally {
      w.engine.dispose()
    }
  })

  it('restoreVersions restores each item, reports partial failures, and shares batchId across the batch', async () => {
    const good1 = enc('good-one')
    const good2 = enc('good-two')
    const w = new Node('device-b', { 'notes/a.md': 'a-current', 'notes/b.md': 'b-current', 'notes/c.md': 'c-current' }, {
      clock: new ManualClock(),
      createWsClient: () => transportFrom({ lock: async () => false }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      await w.engine.blobs.put(hashOfText('good-one'), good1)
      await w.engine.blobs.put(hashOfText('good-two'), good2)
      await w.engine.versions.record({ path: 'notes/a.md', hash: hashOfText('good-one'), size: good1.length, mtime: 1, at: Date.now(), source: 'pull', peerId: 'peer-1', peerName: 'Phone One', batchId: 'batch-x' })
      await w.engine.versions.record({ path: 'notes/b.md', hash: 'gone-blob', size: 4, mtime: 1, at: Date.now(), source: 'pull', peerId: 'peer-1', peerName: 'Phone One', batchId: 'batch-x' })
      await w.engine.versions.record({ path: 'notes/c.md', hash: hashOfText('good-two'), size: good2.length, mtime: 1, at: Date.now(), source: 'pull', peerId: 'peer-1', peerName: 'Phone One', batchId: 'batch-x' })
      const reports = await w.engine.restoreVersions([
        { path: 'notes/a.md', hash: hashOfText('good-one') },
        { path: 'notes/b.md', hash: 'gone-blob' },
        { path: 'notes/c.md', hash: hashOfText('good-two') },
      ])
      expect(reports).toEqual([
        { path: 'notes/a.md', hash: hashOfText('good-one'), ok: true },
        { path: 'notes/b.md', hash: 'gone-blob', ok: false, error: 'version-missing' },
        { path: 'notes/c.md', hash: hashOfText('good-two'), ok: true },
      ])
      expect(text(w, 'notes/a.md')).toBe('good-one')
      expect(text(w, 'notes/c.md')).toBe('good-two')
      expect(text(w, 'notes/b.md')).toBe('b-current')
      const restoredBatches = [
        ...w.engine.fileVersions('notes/a.md').filter((item) => item.batchId?.startsWith('restore-batch-')),
        ...w.engine.fileVersions('notes/c.md').filter((item) => item.batchId?.startsWith('restore-batch-')),
      ]
      expect(restoredBatches.length).toBeGreaterThanOrEqual(2)
      expect(restoredBatches.every((item) => item.batchId === restoredBatches[0]!.batchId)).toBe(true)
      expect(w.state.pendingPush.filter((entry) => entry.peerId === 'peer-1').map((entry) => entry.path).sort()).toEqual(['notes/a.md', 'notes/c.md'])
      expect((await w.engine.undo.list()).length).toBe(2)
    } finally {
      w.engine.dispose()
    }
  })

  it('H1: pull batch marks before/after and duplicate restore input never lets old snapshot overwrite result state', async () => {
    const localOld = enc('local-old')
    const remoteNew = enc('remote-new')
    const port = new MemoryPort({ 'notes/a.md': 'local-old' })
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () => manifestFor('device-a', { 'notes/a.md': { hash: sha256(remoteNew), size: remoteNew.length, mtime: 2 } }),
          download: async () => remoteNew,
        }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('device-a', 'Phone'))
      w.state.peers['device-a'] = { name: 'Phone', files: { 'notes/a.md': sha256(localOld) }, data: {}, dataDeleted: {} }
      expect((await w.engine.syncPeer('device-a', true)).ok).toBe(true)
      expect(text(w, 'notes/a.md')).toBe('remote-new')
      const pull = w.engine.fileVersions('notes/a.md').filter((item) => item.source === 'pull')
      expect(pull.length).toBe(2)
      expect(pull.find((item) => item.hash === sha256(localOld))?.role).toBe('before')
      expect(pull.find((item) => item.hash === sha256(remoteNew))?.role).toBe('after')
      expect(pull[0]!.batchId).toBe(pull[1]!.batchId)
      const group = groupVersionEntries(pull, () => 'Phone')[0]!
      expect(planGroupRestore(group).map((item) => item.version.hash)).toEqual([sha256(remoteNew)])

      // 调用方传重复路径且把旧 hash 放最后：引擎按版本元数据选 after，不被旧数据覆盖
      await port.write('notes/a.md', enc('changed-again'))
      const reports1 = await w.engine.restoreVersions([
        { path: 'notes/a.md', hash: sha256(remoteNew) },
        { path: 'notes/a.md', hash: sha256(localOld) },
      ])
      expect(reports1).toEqual([{ path: 'notes/a.md', hash: sha256(remoteNew), ok: true }])
      expect(text(w, 'notes/a.md')).toBe('remote-new')
      // 反序也一样（新在前旧在后）
      await port.write('notes/a.md', enc('changed-third'))
      const reports2 = await w.engine.restoreVersions([
        { path: 'notes/a.md', hash: sha256(localOld) },
        { path: 'notes/a.md', hash: sha256(remoteNew) },
      ])
      expect(reports2).toEqual([{ path: 'notes/a.md', hash: sha256(remoteNew), ok: true }])
      expect(text(w, 'notes/a.md')).toBe('remote-new')
    } finally {
      w.engine.dispose()
    }
  })

  it('H1: merge batch marks before/after and result state is the merged content, not local-before', async () => {
    const base = 'line1\nline2\n'
    const local = 'LINE1\nline2\n'
    const remote = 'line1\nline2 changed\n'
    const merged = 'LINE1\nline2 changed\n'
    const port = new MemoryPort({ 'notes/a.md': local })
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () => manifestFor('device-a', { 'notes/a.md': { hash: sha256(enc(remote)), size: remote.length, mtime: 2 } }),
          download: async () => enc(remote),
        }),
    })
    try {
      await w.init()
      await w.engine.blobs.putText(sha256(enc(base)), base)
      w.addPeer(peerOf('device-a', 'Phone'))
      w.state.peers['device-a'] = { name: 'Phone', files: { 'notes/a.md': sha256(enc(base)) }, data: {}, dataDeleted: {} }
      expect((await w.engine.syncPeer('device-a', true)).ok).toBe(true)
      expect(text(w, 'notes/a.md')).toBe(merged)
      const merge = w.engine.fileVersions('notes/a.md').filter((item) => item.source === 'merge')
      expect(merge.find((item) => item.hash === sha256(enc(local)))?.role).toBe('before')
      expect(merge.find((item) => item.hash === sha256(enc(merged)))?.role).toBe('after')
      expect(merge[0]!.batchId).toBe(merge[1]!.batchId)
      const group = groupVersionEntries(merge, () => 'Phone')[0]!
      expect(planGroupRestore(group).map((item) => item.version.hash)).toEqual([sha256(enc(merged))])
      await port.write('notes/a.md', enc('changed-again'))
      const reports = await w.engine.restoreVersions([
        { path: 'notes/a.md', hash: sha256(enc(merged)) },
        { path: 'notes/a.md', hash: sha256(enc(local)) },
      ])
      expect(reports).toEqual([{ path: 'notes/a.md', hash: sha256(enc(merged)), ok: true }])
      expect(text(w, 'notes/a.md')).toBe(merged)
    } finally {
      w.engine.dispose()
    }
  })

  it('H1/L2: restore batch records before/after and restore report lists success and failure per path', async () => {
    const oldA = enc('old-a')
    const oldB = enc('old-b')
    const w = new Node('device-b', { 'notes/a.md': 'cur-a', 'notes/b.md': 'cur-b' }, {
      clock: new ManualClock(),
      createWsClient: () => transportFrom({ lock: async () => false }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      await w.engine.blobs.put(hashOfText('old-a'), oldA)
      await w.engine.blobs.put(hashOfText('old-b'), oldB)
      const reports = await w.engine.restoreVersions([
        { path: 'notes/a.md', hash: hashOfText('old-a') },
        { path: 'notes/b.md', hash: 'missing-blob' },
      ])
      expect(reports).toEqual([
        { path: 'notes/a.md', hash: hashOfText('old-a'), ok: true },
        { path: 'notes/b.md', hash: 'missing-blob', ok: false, error: 'version-missing' },
      ])
      const versions = w.engine.fileVersions('notes/a.md')
      const before = versions.find((item) => item.hash === hashOfText('cur-a'))
      const after = versions.find((item) => item.hash === hashOfText('old-a'))
      expect(before?.role).toBe('before')
      expect(after?.role).toBe('after')
      expect(before?.batchId).toBe(after?.batchId)
      expect(before?.batchId?.startsWith('restore-batch-')).toBe(true)
    } finally {
      w.engine.dispose()
    }
  })

  it('M2/L3: engine-written versions use injected clock, expire after advance, and GC persists pruned index', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const clock = new ManualClock(100 * DAY)
    const oldBytes = enc('old-version')
    const currentBytes = enc('current-version')
    const port = new MemoryPort({ 'notes/a.md': 'current-version' })
    const w = new Node('device-b', {}, { clock, port, createWsClient: () => transportFrom({ lock: async () => false }) })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      await w.engine.blobs.put(hashOfText('old-version'), oldBytes)
      await w.engine.restoreVersion('notes/a.md', hashOfText('old-version'))
      const versions = w.engine.fileVersions('notes/a.md')
      expect(versions.length).toBeGreaterThanOrEqual(2)
      expect(versions.every((item) => item.at === clock.time)).toBe(true)
      clock.time += 31 * DAY
      expect(w.engine.fileVersions('notes/a.md')).toEqual([])
      expect(w.engine.versionUsage().count).toBe(0)
      await w.engine.gcBlobs()
      expect(await w.engine.deps.store.readJson('versions/index.json', null)).toEqual({})
      expect(await w.engine.blobs.has(sha256(currentBytes))).toBe(false)
    } finally {
      w.engine.dispose()
    }
  })

  it('M3: batch restore with two successful paths triggers exactly one sync round (two state calls) and one save', async () => {
    let stateCalls = 0
    let putCalls = 0
    const oldA = enc('old-a')
    const oldB = enc('old-b')
    const port = new MemoryPort({ 'notes/a.md': 'cur-a', 'notes/b.md': 'cur-b' })
    const w = new Node('device-b', {}, {
      clock: new ManualClock(),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () => {
            stateCalls += 1
            return manifestFor('peer-1', {
              'notes/a.md': { hash: hashOfText('old-a'), size: oldA.length, mtime: 1 },
              'notes/b.md': { hash: hashOfText('old-b'), size: oldB.length, mtime: 1 },
            })
          },
          putFile: async () => {
            putCalls += 1
          },
        }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      await w.engine.blobs.put(hashOfText('old-a'), oldA)
      await w.engine.blobs.put(hashOfText('old-b'), oldB)
      const beforeStateCalls = stateCalls
      const reports = await w.engine.restoreVersions([
        { path: 'notes/a.md', hash: hashOfText('old-a') },
        { path: 'notes/b.md', hash: hashOfText('old-b') },
      ])
      expect(reports.every((item) => item.ok)).toBe(true)
      expect(text(w, 'notes/a.md')).toBe('old-a')
      expect(text(w, 'notes/b.md')).toBe('old-b')
      await waitFor(() => stateCalls >= beforeStateCalls + 2 && putCalls >= 2)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(stateCalls - beforeStateCalls).toBe(2)
      expect(putCalls).toBe(2)
    } finally {
      w.engine.dispose()
    }
  })

  it('M3: one failed and one successful batch item reports both and still triggers only one sync round', async () => {
    let stateCalls = 0
    const w = new Node('device-b', { 'notes/a.md': 'cur-a', 'notes/b.md': 'cur-b' }, {
      clock: new ManualClock(),
      createWsClient: () =>
        transportFrom({
          state: async () => {
            stateCalls += 1
            return manifestFor('peer-1', {})
          },
          putFile: async () => {},
        }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      await w.engine.blobs.put(hashOfText('old-a'), enc('old-a'))
      const before = stateCalls
      const reports = await w.engine.restoreVersions([
        { path: 'notes/a.md', hash: hashOfText('old-a') },
        { path: 'notes/b.md', hash: 'missing-blob' },
      ])
      expect(reports).toEqual([
        { path: 'notes/a.md', hash: hashOfText('old-a'), ok: true },
        { path: 'notes/b.md', hash: 'missing-blob', ok: false, error: 'version-missing' },
      ])
      expect(text(w, 'notes/b.md')).toBe('cur-b')
      await waitFor(() => stateCalls >= before + 2)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(stateCalls - before).toBe(2)
      expect(await w.engine.undo.list()).toHaveLength(1)
    } finally {
      w.engine.dispose()
    }
  })

  it('M4: undo of restoring a previously non-existent path deletes the file and propagates a delete, never an empty file', async () => {
    let stateCalls = 0
    let deleteCalls = 0
    let putCalls = 0
    const oldBytes = enc('restored-from-history')
    const oldHash = sha256(oldBytes)
    const port = new MemoryPort()
    const w = new Node('device-b', {}, {
      clock: new ManualClock(2000),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () => {
            stateCalls += 1
            return manifestFor('peer-1', {
              'notes/gone.md': { hash: oldHash, size: oldBytes.length, mtime: 1 },
            })
          },
          deleteFile: async () => {
            deleteCalls += 1
          },
          putFile: async () => {
            putCalls += 1
          },
        }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      await w.engine.blobs.put(oldHash, oldBytes)
      await w.engine.restoreVersion('notes/gone.md', oldHash)
      expect(text(w, 'notes/gone.md')).toBe('restored-from-history')
      const undo = (await w.engine.undo.list())[0]!
      expect(undo).toMatchObject({ beforeExisted: false, path: 'notes/gone.md' })
      expect(undo.groupId).toBeTruthy()
      const restoredVersions = w.engine.fileVersions('notes/gone.md')
      expect(restoredVersions.find((item) => item.hash === oldHash)?.role).toBe('after')
      // 等恢复触发的首轮同步落定，再清零计数验证撤销轮只传播删除
      await waitFor(() => stateCalls >= 2 && putCalls >= 1)
      await new Promise((resolve) => setTimeout(resolve, 20))
      stateCalls = 0
      deleteCalls = 0
      putCalls = 0
      const result = await w.engine.undoLatest()
      expect(result).toEqual({ ok: true, count: 1, paths: ['notes/gone.md'] })
      expect(port.files.has('notes/gone.md')).toBe(false)
      expect(w.state.files['notes/gone.md']?.deleted).toBe(true)
      expect(await w.engine.undo.list()).toEqual([])
      await waitFor(() => deleteCalls >= 1)
      expect(deleteCalls).toBeGreaterThanOrEqual(1)
      expect(putCalls).toBe(0)
    } finally {
      w.engine.dispose()
    }
  })

  it('M4: undo restores an existing empty file as empty, and legacy undo without beforeExisted still writes before', async () => {
    const port = new MemoryPort({ 'notes/zero.md': '' })
    const w = new Node('device-b', {}, { clock: new ManualClock(3000), port, createWsClient: () => transportFrom({ lock: async () => false }) })
    try {
      await w.init()
      await w.engine.blobs.put(hashOfText('filled'), enc('filled'))
      await w.engine.restoreVersion('notes/zero.md', hashOfText('filled'))
      const undo = (await w.engine.undo.list())[0]!
      expect(undo).toMatchObject({ path: 'notes/zero.md', beforeExisted: true })
      const result = await w.engine.undoLatest()
      expect(result).toEqual({ ok: true, count: 1, paths: ['notes/zero.md'] })
      expect(port.files.has('notes/zero.md')).toBe(true)
      expect((await port.read('notes/zero.md')).length).toBe(0)
      expect(w.state.files['notes/zero.md']?.deleted).toBeFalsy()

      await port.write('notes/legacy.md', enc('current-legacy'))
      await w.engine.deps.store.writeJson('undo/legacy-entry.json', {
        id: 'legacy-entry',
        at: 9000,
        path: 'notes/legacy.md',
        label: 'legacy',
        before: toBase64(enc('legacy-before')),
      })
      const legacy = await w.engine.undoLatest()
      expect(legacy).toEqual({ ok: true, count: 1, paths: ['notes/legacy.md'] })
      expect(text(w, 'notes/legacy.md')).toBe('legacy-before')
    } finally {
      w.engine.dispose()
    }
  })

  it('M4/M3: batch restore shares undo groupId; undoLatest rolls back all paths and triggers one sync round; undo ids deterministically grouped', async () => {
    let stateCalls = 0
    const port = new MemoryPort({ 'notes/a.md': 'cur-a', 'notes/b.md': 'cur-b' })
    const w = new Node('device-b', {}, {
      clock: new ManualClock(4000),
      port,
      createWsClient: () =>
        transportFrom({
          state: async () => {
            stateCalls += 1
            return manifestFor('peer-1', {
              'notes/a.md': { hash: hashOfText('old-a'), size: 5, mtime: 1 },
              'notes/b.md': { hash: hashOfText('old-b'), size: 5, mtime: 1 },
            })
          },
        }),
    })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      await w.engine.blobs.put(hashOfText('old-a'), enc('old-a'))
      await w.engine.blobs.put(hashOfText('old-b'), enc('old-b'))
      await w.engine.restoreVersions([
        { path: 'notes/a.md', hash: hashOfText('old-a') },
        { path: 'notes/b.md', hash: hashOfText('old-b') },
      ])
      const undoEntries = await w.engine.undo.list()
      expect(undoEntries).toHaveLength(2)
      expect(undoEntries[0]!.groupId).toBeTruthy()
      expect(undoEntries[0]!.groupId).toBe(undoEntries[1]!.groupId)
      await waitFor(() => stateCalls >= 2)
      await new Promise((resolve) => setTimeout(resolve, 30))
      stateCalls = 0
      const result = await w.engine.undoLatest()
      expect(result.ok).toBe(true)
      expect(result.count).toBe(2)
      expect(result.paths.sort()).toEqual(['notes/a.md', 'notes/b.md'])
      expect(text(w, 'notes/a.md')).toBe('cur-a')
      expect(text(w, 'notes/b.md')).toBe('cur-b')
      expect(await w.engine.undo.list()).toEqual([])
      await waitFor(() => stateCalls >= 2)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(stateCalls).toBe(2)
    } finally {
      w.engine.dispose()
    }
  })

  it('L1: restoreVersion/restoreVersions/restoreTrash read failure fails item without writes, undo, or propagation; batch continues others', async () => {
    class ReadFailPort extends MemoryPort {
      failPaths = new Set<string>()
      override async read(path: string): Promise<Uint8Array> {
        if (this.failPaths.has(path)) throw new Error('disk read failed')
        return await super.read(path)
      }
    }
    const port = new ReadFailPort({ 'notes/a.md': 'cur-a', 'notes/b.md': 'cur-b' })
    const w = new Node('device-b', {}, { clock: new ManualClock(5000), port, createWsClient: () => transportFrom({ lock: async () => false }) })
    try {
      await w.init()
      w.addPeer(peerOf('peer-1', 'Phone One'))
      await w.engine.blobs.put(hashOfText('old-a'), enc('old-a'))
      await w.engine.blobs.put(hashOfText('old-b'), enc('old-b'))
      await w.engine.deps.store.writeBinary('trash/2026-12-17T00-00-00-000Z/notes/a.md', enc('trash-a'))
      port.failPaths.add('notes/a.md')

      await expect(w.engine.restoreVersion('notes/a.md', hashOfText('old-a'))).rejects.toThrow('disk read failed')
      expect(text(w, 'notes/a.md')).toBe('cur-a')
      expect(await w.engine.undo.list()).toEqual([])
      expect(w.state.pendingPush).toEqual([])

      const reports = await w.engine.restoreVersions([
        { path: 'notes/a.md', hash: hashOfText('old-a') },
        { path: 'notes/b.md', hash: hashOfText('old-b') },
      ])
      expect(reports).toEqual([
        { path: 'notes/a.md', hash: hashOfText('old-a'), ok: false, error: 'disk read failed' },
        { path: 'notes/b.md', hash: hashOfText('old-b'), ok: true },
      ])
      expect(text(w, 'notes/a.md')).toBe('cur-a')
      expect(text(w, 'notes/b.md')).toBe('old-b')
      expect((await w.engine.undo.list()).map((item) => item.path)).toEqual(['notes/b.md'])
      expect(w.state.pendingPush.filter((item) => item.path === 'notes/a.md')).toEqual([])
      expect(w.state.pendingPush.some((item) => item.path === 'notes/b.md')).toBe(true)

      await expect(w.engine.restoreTrash('trash/2026-12-17T00-00-00-000Z/notes/a.md')).rejects.toThrow('disk read failed')
      expect(text(w, 'notes/a.md')).toBe('cur-a')
      expect((await w.engine.listTrash()).map((item) => item.name)).toContain('trash/2026-12-17T00-00-00-000Z/notes/a.md')
      expect((await w.engine.undo.list()).map((item) => item.path)).toEqual(['notes/b.md'])
    } finally {
      w.engine.dispose()
    }
  })
})

function hashOfText(value: string): string {
  return sha256(new TextEncoder().encode(value))
}

describe('S7 review response M2 retry classification', () => {
  it('data-plane 5xx text containing invalid token/timeout only backs off and never marks stopped; exact connection code still stops', async () => {
    const attempt = async (error: Error) => {
      const w = new Node('device-b', {}, {
        clock: new ManualClock(),
        createWsClient: () => transportFrom({ state: async () => { throw error } }),
      })
      try {
        await w.init()
        w.addPeer({
          id: 'device-a',
          name: 'A',
          address: '127.0.0.1:8747',
          token: 'shared-token',
          platform: 'desktop',
          hasServer: true,
          transport: 'ws',
        })
        const report = await w.engine.syncPeer('device-a', false)
        const retry = w.engine.status().peers.find((peer) => peer.peer.id === 'device-a')?.retry
        return { report, retry }
      } finally {
        w.engine.dispose()
      }
    }
    for (const text of ['apply failed: upstream timeout', 'invalid token while writing note']) {
      const err = new SyncHttpError(text, 500)
      err.dataPlane = true
      const { report, retry } = await attempt(err)
      expect(report.ok).toBe(false)
      expect(report.error).toBe(text)
      expect(retry?.failures).toBe(1)
      expect(retry?.stopped ?? false).toBe(false)
    }
    const auth = await attempt(new SyncHttpError('unauthorized', 401))
    expect(auth.report.error).toBe('unauthorized')
    expect(auth.retry?.stopped).toBe(true)
  })
})

describe('S8 review-2 R2: gcBlobs never deletes blobs when version index flush fails', () => {
  const DAY = 24 * 60 * 60 * 1000
  const enc = (value: string) => new TextEncoder().encode(value)
  it('first index flush failure keeps expired blob; retry flush succeeds then GC deletes it', async () => {
    class FailingIndexWritePort extends MemoryPort {
      failRemaining = 0
      override async write(path: string, data: Uint8Array): Promise<void> {
        if (this.failRemaining > 0 && path.includes('versions/index.json.tmp-')) {
          this.failRemaining -= 1
          throw new Error('disk full')
        }
        return await super.write(path, data)
      }
    }
    const clock = new ManualClock(100 * DAY)
    const port = new FailingIndexWritePort()
    const w = new Node('device-b', {}, {
      port,
      clock,
      createWsClient: () => transportFrom({ lock: async () => false }),
    })
    try {
      await w.init()
      w.addPeer({ id: 'peer-1', name: 'Phone', address: '127.0.0.1:9901', token: 'shared-token', platform: 'desktop', hasServer: true, transport: 'ws' })
      const expired = enc('expired-blob')
      await w.engine.blobs.put('expired-hash', expired)
      w.settings.versionRetentionDays = 0
      await w.engine.versions.record({
        path: 'notes/a.md', hash: 'expired-hash', size: expired.length, mtime: 1,
        at: clock.time - 40 * DAY, source: 'pull', batchId: 'old',
      })
      w.settings.versionRetentionDays = 30
      port.failRemaining = 1
      // flush 失败：gcBlobs 必须跳过 blob GC（不抛未处理 rejection），过期 blob 仍在
      await w.engine.gcBlobs()
      expect(await w.engine.blobs.has('expired-hash')).toBe(true)
      expect(w.engine.versions.hashes()).toEqual([])
      // 磁盘失败恢复后 flush 重试成功：磁盘索引干净，再 GC 才删除 blob
      await w.engine.versions.flush()
      expect(await w.engine.deps.store.readJson('versions/index.json', null)).toEqual({})
      await w.engine.gcBlobs()
      expect(await w.engine.blobs.has('expired-hash')).toBe(false)
      // retention=0 重新加载也不复活已过期条目
      w.settings.versionRetentionDays = 0
      await w.engine.versions.load()
      expect(w.engine.fileVersions('notes/a.md')).toEqual([])
    } finally {
      w.engine.dispose()
    }
  })
})

describe('p2p sync entry', () => {
  it('p2p 设备的 syncPeer / syncAll 不再报 peer-not-paired，而是进入注入的 P2P 客户端', async () => {
    const port = new MemoryPort({ 'note.md': '# note' })
    const state = emptyState('0011223344556677')
    const remoteId = 'a1b2c3d4e5f60718'
    const settings = defaultSettings('本机')
    settings.deviceName = '本机'
    settings.peers.push({
      id: remoteId,
      name: '云上',
      address: `p2p:${remoteId}`,
      token: 'p2p-token',
      platform: 'desktop',
      hasServer: false,
      autoSync: true,
      transport: 'p2p',
    })
    const calls: Array<{ address: string; token: string; deviceId: string; encryption: boolean }> = []
    const engine = new SyncEngine({
      port,
      store: new PluginStore(port, '.obsidian/plugins/bz-sync'),
      configDir: '.obsidian',
      settings: () => settings,
      state,
      saveState: async () => {},
      saveSettings: async () => {},
      http: async () => {
        throw new Error('http-must-not-be-used')
      },
      createP2pClient: (opts) => {
        calls.push({ address: opts.address, token: opts.token, deviceId: opts.deviceId, encryption: opts.encryption })
        throw new Error('p2p-unavailable')
      },
      shouldInitiate: (peer) => peer.transport === 'p2p',
      isMobile: false,
      platform: 'desktop',
      deviceName: () => settings.deviceName,
      notify: () => {},
      reloadPlugin: async () => {},
      onStatus: () => {},
      log: () => {},
    })
    await engine.init()
    try {
      const report = await engine.syncPeer(remoteId, true)
      expect(report.ok).toBe(false)
      expect(report.error).toBe('p2p-unavailable')
      expect(calls).toEqual([
        { address: `p2p:${remoteId}`, token: 'p2p-token', deviceId: '0011223344556677', encryption: true },
      ])

      // 非加密模式：p2p 是当前地址，不被候补过滤丢掉
      settings.encryption = false
      const plain = await engine.syncPeer(remoteId, true)
      expect(plain.error).toBe('p2p-unavailable')
      expect(calls).toHaveLength(2)
      expect(calls[1]?.encryption).toBe(false)

      const reports = await engine.syncAll(true)
      expect(reports.map((item) => item.error)).toEqual(['p2p-unavailable'])
      expect(calls).toHaveLength(3)
    } finally {
      engine.dispose()
    }
  })

})
