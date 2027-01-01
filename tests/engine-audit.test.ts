/**
 * 引擎接线审计测试：
 * - 条目 19：LWW 落败值进恢复中心（blob + VersionStore 索引 + 预览可读 + 去重）；
 * - 条目 16：文件冲突 subPath 定位到冲突块行号；
 * - 条目 24：墓碑批量裁剪台账计数与失败安全；
 * - 条目 8：远端孤儿 blob GC 节流触发、异常被吞。
 */
import { describe, expect, it } from 'vitest'

import { SyncEngine } from '../src/core/engine'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import { canonical, hashRecord, mergeRecord, resolveRecord } from '../src/core/record'
import type {
  JsonRecord,
  Manifest,
  PeerConfig,
  StorageConfig,
} from '../src/core/types'
import type { DataRecordSet } from '../src/core/adapters/bz-bill'
import type { PlanItem } from '../src/core/planner'
import type { PeerTransport } from '../src/platform/client'
import { PluginStore } from '../src/platform/storage'
import { sha256 } from '../src/core/hash'
import { mergeTexts, resolveMerge } from '../src/core/merge3'
import { MemoryPort } from './helpers/memory-port'

const COLLECTION = 'bz:memo.json'
const DOC_PATH = 'bz/storage/memo.json'
const RECORD_ID = 'r1'

function makeEngine() {
  const port = new MemoryPort()
  const store = new PluginStore(port, '.obsidian/plugins/bz-sync')
  const state = emptyState('device-x')
  const settings = defaultSettings('device-x')
  settings.syncBillData = true
  const engine = new SyncEngine({
    port,
    store,
    configDir: '.obsidian',
    settings: () => settings,
    state,
    saveState: async () => {},
    saveSettings: async () => {},
    http: async () => ({ status: 500, text: '' }),
    isMobile: false,
    platform: 'desktop',
    deviceName: () => settings.deviceName,
    notify: () => {},
    reloadPlugin: async () => {},
    onStatus: () => {},
    log: () => {},
  })
  return { engine, port, state, settings }
}

function makePeer(): PeerConfig {
  return {
    id: 'peer-a',
    name: 'A',
    address: '127.0.0.1:1',
    token: 'shared-token',
    platform: 'desktop',
    hasServer: true,
    autoSync: true,
  }
}

function makeSet(local: JsonRecord): DataRecordSet {
  return {
    key: COLLECTION,
    label: '备忘录',
    path: DOC_PATH,
    format: 'json',
    idField: 'id',
    timestampField: 'updatedAt',
    records: new Map([[RECORD_ID, local]]),
    order: [RECORD_ID],
    valid: true,
    fileHash: '',
    mtime: 0,
    mergeRecord: (b, l, r) => mergeRecord(b, l, r, 'updatedAt'),
    resolveRecord: (b, l, r, _f, choices) => resolveRecord(b, l, r, 'updatedAt', choices),
  }
}

async function seedBaseBlob(engine: SyncEngine, base: JsonRecord): Promise<string> {
  const hash = hashRecord(base)
  await engine.blobs.putText(hash, canonical(base))
  return hash
}

describe('条目 19：LWW 落败值进恢复中心', () => {
  it('时间戳决胜：落败值进版本索引、预览可读、不覆盖赢家、重复同步不重复写入', async () => {
    const { engine, state, settings } = makeEngine()
    const peer = makePeer()
    settings.peers.push(peer)
    state.peers[peer.id] = { name: peer.name, files: {}, data: {}, dataDeleted: {} }

    const base: JsonRecord = { id: RECORD_ID, note: '旧', updatedAt: 1 }
    const local: JsonRecord = { id: RECORD_ID, note: 'L', updatedAt: 2 }
    const remote: JsonRecord = { id: RECORD_ID, note: 'R', updatedAt: 3 }
    const lh = hashRecord(local)
    const rh = hashRecord(remote)
    const bh = await seedBaseBlob(engine, base)

    state.data[COLLECTION] = { [RECORD_ID]: lh }
    state.peers[peer.id]!.data[COLLECTION] = { [RECORD_ID]: bh }

    const set = makeSet(local)
    ;(engine as unknown as { dataSets: Map<string, DataRecordSet> }).dataSets.set(COLLECTION, set)

    const transport = {
      getData: async () => ({ [RECORD_ID]: remote }),
      putData: async () => {},
      commit: async () => {},
    } as unknown as PeerTransport
    const manifest: Manifest = {
      protocol: 1,
      deviceId: 'peer-a',
      deviceName: 'A',
      platform: 'desktop',
      hasServer: true,
      rev: 1,
      files: {},
      data: { [COLLECTION]: { [RECORD_ID]: rh } },
      dataDeleted: {},
    }

    await (engine as unknown as { syncData: (c: PeerTransport, p: PeerConfig, m: Manifest) => Promise<unknown> }).syncData(
      transport,
      peer,
      manifest,
    )

    // 赢家（远端较新）落库，落败值不覆盖
    expect(set.records.get(RECORD_ID)!.note).toBe('R')

    const path = `${DOC_PATH}#${RECORD_ID}`
    const versions = engine.versions.list(path)
    expect(versions).toHaveLength(1)
    expect(versions[0]!.source).toBe('merge')
    expect(versions[0]!.role).toBe('before')

    const preview = await engine.previewVersion(versions[0]!.hash)
    expect(preview.kind).toBe('text')
    const envelope = JSON.parse(preview.text) as {
      kind: string
      collection: string
      recordId: string
      field: string
      winner: string
      local: string
      remote: string
      reason: string
    }
    expect(envelope.kind).toBe('lww-loser')
    expect(envelope.collection).toBe(COLLECTION)
    expect(envelope.recordId).toBe(RECORD_ID)
    expect(envelope.field).toBe('note')
    expect(envelope.winner).toBe('remote')
    expect(envelope.local).toBe('L')
    expect(envelope.remote).toBe('R')
    expect(envelope.reason).toBe('timestamp')

    const tail = await engine.ledger.tail()
    expect(tail.some((entry) => entry.detail?.startsWith('lww-loser note'))).toBe(true)

    // 第二轮同步：同一 loser 不重复写索引
    await (engine as unknown as { syncData: (c: PeerTransport, p: PeerConfig, m: Manifest) => Promise<unknown> }).syncData(
      transport,
      peer,
      manifest,
    )
    expect(engine.versions.list(path)).toHaveLength(1)
  })

  it('两边改不同字段自动合并：无 losers，不产生多余版本', async () => {
    const { engine, state, settings } = makeEngine()
    const peer = makePeer()
    settings.peers.push(peer)
    state.peers[peer.id] = { name: peer.name, files: {}, data: {}, dataDeleted: {} }

    const base: JsonRecord = { id: RECORD_ID, a: 0, b: 0 }
    const local: JsonRecord = { id: RECORD_ID, a: 1, b: 0 }
    const remote: JsonRecord = { id: RECORD_ID, a: 0, b: 1 }
    const lh = hashRecord(local)
    const rh = hashRecord(remote)
    const bh = await seedBaseBlob(engine, base)

    state.data[COLLECTION] = { [RECORD_ID]: lh }
    state.peers[peer.id]!.data[COLLECTION] = { [RECORD_ID]: bh }

    const set = makeSet(local)
    ;(engine as unknown as { dataSets: Map<string, DataRecordSet> }).dataSets.set(COLLECTION, set)

    const transport = {
      getData: async () => ({ [RECORD_ID]: remote }),
      putData: async () => {},
      commit: async () => {},
    } as unknown as PeerTransport
    const manifest: Manifest = {
      protocol: 1,
      deviceId: 'peer-a',
      deviceName: 'A',
      platform: 'desktop',
      hasServer: true,
      rev: 1,
      files: {},
      data: { [COLLECTION]: { [RECORD_ID]: rh } },
      dataDeleted: {},
    }

    await (engine as unknown as { syncData: (c: PeerTransport, p: PeerConfig, m: Manifest) => Promise<unknown> }).syncData(
      transport,
      peer,
      manifest,
    )

    expect(set.records.get(RECORD_ID)).toMatchObject({ a: 1, b: 1 })
    expect(engine.versions.list(`${DOC_PATH}#${RECORD_ID}`)).toHaveLength(0)
  })
})

describe('条目 16：文件冲突 subPath 定位冲突块', () => {
  it('文本冲突记录 subPath 为 path#Lx-y，可定位到冲突块', async () => {
    const { engine, state, settings } = makeEngine()
    const peer = makePeer()
    settings.peers.push(peer)
    state.peers[peer.id] = { name: peer.name, files: {}, data: {}, dataDeleted: {} }

    const baseText = 'line1\nline2\nline3\nline4\n'
    const localText = 'line1\nlocal-line2\nline3\nline4\n'
    const remoteText = 'line1\nremote-line2\nline3\nline4\n'
    const enc = new TextEncoder()

    const item: PlanItem = {
      path: 'note.md',
      action: 'conflict',
      localHash: 'l',
      remoteHash: 'r',
      baseHash: 'b',
      reason: 'both-modified',
    }
    const transport = { download: async () => new Uint8Array() } as unknown as PeerTransport

    await (
      engine as unknown as {
        createFileConflict: (
          c: PeerTransport,
          p: PeerConfig,
          item: PlanItem,
          _r?: unknown,
          local?: Uint8Array,
          remote?: Uint8Array,
          base?: Uint8Array | null,
        ) => Promise<boolean>
      }
    ).createFileConflict(transport, peer, item, undefined, enc.encode(localText), enc.encode(remoteText), enc.encode(baseText))

    const conflict = engine.conflicts.list()[0]!
    expect(conflict).toBeDefined()
    expect(conflict.kind).toBe('file')
    expect(conflict.subPath).toMatch(/^note\.md#L\d+-\d+$/)
  })

  it('merge 解决只落传入的精准合并结果：自动行保留，冲突块按所选侧替换', async () => {
    const { engine, port, state, settings } = makeEngine()
    const peer = makePeer()
    settings.peers.push(peer)
    state.peers[peer.id] = { name: peer.name, files: {}, data: {}, dataDeleted: {} }

    const baseText = 'auto-line\nconflict-base\n'
    const localText = 'auto-line\nlocal-line\n'
    const remoteText = 'auto-line\nremote-line\n'
    const enc = new TextEncoder()
    const localHash = sha256(enc.encode(localText))

    const item: PlanItem = {
      path: 'note.md',
      action: 'conflict',
      localHash,
      remoteHash: 'r',
      baseHash: 'b',
      reason: 'both-modified',
    }
    const transport = { download: async () => new Uint8Array() } as unknown as PeerTransport

    await (
      engine as unknown as {
        createFileConflict: (
          c: PeerTransport,
          p: PeerConfig,
          item: PlanItem,
          _r?: unknown,
          local?: Uint8Array,
          remote?: Uint8Array,
          base?: Uint8Array | null,
        ) => Promise<boolean>
      }
    ).createFileConflict(transport, peer, item, undefined, enc.encode(localText), enc.encode(remoteText), enc.encode(baseText))

    const conflict = engine.conflicts.list()[0]!
    await port.write('note.md', enc.encode(localText))

    const mergedResult = mergeTexts(baseText, localText, remoteText)
    const merged = resolveMerge(mergedResult, ['remote'], '\n', true)
    await engine.resolveFileConflict(conflict.id, 'merge', enc.encode(merged))

    expect(port.text('note.md')).toBe(merged)
    expect(merged).toContain('auto-line')
    expect(merged).toContain('remote-line')
    expect(merged).not.toContain('local-line')
  })
})

describe('条目 24：墓碑批量裁剪审计', () => {
  it('复活的存活记录摘掉墓碑并写台账计数；仍删除的记录保留墓碑', async () => {
    const { engine, state } = makeEngine()
    state.dataDeleted[COLLECTION] = { r1: 111, dead: 222 }
    state.data[COLLECTION] = { r1: 'alive-hash' }

    await (engine as unknown as { pruneTombstonesBatched: () => Promise<void> }).pruneTombstonesBatched()

    expect(state.dataDeleted[COLLECTION]?.r1).toBeUndefined()
    expect(state.dataDeleted[COLLECTION]?.dead).toBe(222)

    const tail = await engine.ledger.tail()
    expect(tail.some((entry) => entry.detail?.startsWith('prune-tombstones'))).toBe(true)
  })

  it('大批量裁剪：存活项复活、死亡项保留；saveState 失败不抛错、不丢墓碑', async () => {
    const { engine, state } = makeEngine()
    const tombstones: Record<string, number> = {}
    const alive: Record<string, string> = {}
    for (let i = 0; i < 600; i += 1) {
      tombstones[`id-${i}`] = 1000 + i
      if (i % 2 === 0) alive[`id-${i}`] = `hash-${i}`
    }
    state.dataDeleted[COLLECTION] = tombstones
    state.data[COLLECTION] = alive

    engine.deps.saveState = async () => {
      throw new Error('disk-full')
    }

    await expect(
      (engine as unknown as { pruneTombstonesBatched: () => Promise<void> }).pruneTombstonesBatched(),
    ).resolves.toBeUndefined()

    const kept = Object.keys(state.dataDeleted[COLLECTION] ?? {})
    expect(kept).toHaveLength(300)
    expect(kept.every((id) => Number(id.slice(3)) % 2 === 1)).toBe(true)
  })
})

describe('条目 8：远端孤儿 blob GC 节流调度', () => {
  it('首轮同步后触发一次 GC；节流内不重复调用；异常被吞不影响结果', async () => {
    const { engine } = makeEngine()
    const cfg: StorageConfig = {
      id: 'stor-1',
      name: 'dav',
      kind: 'webdav',
      autoSync: true,
      endpoint: 'http://127.0.0.1',
      spaceCode: 'BZS1.space-key',
    }

    let calls = 0
    const okSpace = {
      gcOrphanBlobs: async () => {
        calls += 1
        return { scanned: 5, protected: 5, deleted: 2, failed: 0, deletedBytes: 10 }
      },
    }
    const seam = engine as unknown as {
      maybeGcStorageBlobs: (c: StorageConfig, space: unknown) => Promise<void>
    }

    await seam.maybeGcStorageBlobs(cfg, okSpace)
    expect(calls).toBe(1)
    // 节流窗口内第二轮不再触发
    await seam.maybeGcStorageBlobs(cfg, okSpace)
    expect(calls).toBe(1)

    // GC 抛错：被吞，不向上 reject
    const badSpace = { gcOrphanBlobs: async () => { throw new Error('boom') } }
    await expect(seam.maybeGcStorageBlobs({ ...cfg, id: 'stor-2' }, badSpace)).resolves.toBeUndefined()

    const tail = await engine.ledger.tail()
    expect(tail.some((entry) => entry.detail?.startsWith('gc-orphans'))).toBe(true)
  })
})
