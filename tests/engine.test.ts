import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SyncEngine } from '../src/core/engine'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import type { Settings, SyncState } from '../src/core/types'
import { MemoryPort } from './helpers/memory-port'
import { PluginStore } from '../src/platform/storage'
import { keyIdOf, startSyncServer, type SyncServer } from '../src/platform/server'
import type { HttpFn, PeerTransport } from '../src/platform/client'
import { SyncHttpError } from '../src/platform/client'
import { sha256 } from '../src/core/hash'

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
  id: string

  constructor(id: string, seed: Record<string, string> = {}) {
    this.id = id
    this.port = new MemoryPort(seed)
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
      http: httpFn,
      isMobile: false,
      platform: 'desktop',
      deviceName: () => this.settings.deviceName,
      notify: () => {},
      reloadPlugin: async () => {},
      onStatus: () => {},
      log: () => {},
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
        writeFile: (path, bytes) => this.engine.applyIncomingFile(path, bytes),
        deleteFile: (path) => this.engine.applyIncomingDelete(path),
        getData: async (collection, ids) => this.engine.incomingData(collection, ids),
        putData: (collection, entries) => this.engine.applyIncomingData(collection, entries),
        commit: (peerId, req) =>
          this.engine.recordPeerCommit(peerId, req.files, req.data, req.dataDeleted),
        getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
        pair: async (info) => ({ token: 'shared-token', peerId: info.deviceId }),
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
    expect(peer.transport).toBe('http')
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
