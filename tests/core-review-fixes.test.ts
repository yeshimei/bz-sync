/**
 * c-core 审查收口测试：
 * - JSON discover 切片 off-by-one 往返；
 * - 分层凭据主存写失败回退兜底；
 * - LWW 落败值记录级恢复（不落 `#` 文件、记录级推送）；
 * - 数组条目子路径冲突定位与精准取舍；
 * - 时间戳字段类型保留；
 * - GC 失败不占节流窗口；批量解决失败记台账。
 */
import { describe, expect, it } from 'vitest'

import { SyncEngine } from '../src/core/engine'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import { canonical, hashRecord, mergeRecord, resolveRecord, fieldDiff, fieldMatches } from '../src/core/record'
import { JsonDocAdapter, mergeJsonDoc, resolveJsonDoc } from '../src/core/adapters/json-doc'
import {
  LayeredCredentialStore,
  MemoryCredentialStore,
  ObsidianSecretStore,
  type CredentialStore,
} from '../src/core/secret-store'
import { PluginStore } from '../src/platform/storage'
import { sha256 } from '../src/core/hash'
import { utf8Encode } from '../src/core/bytes'
import type { JsonRecord, PeerConfig, StorageConfig } from '../src/core/types'
import type { DataRecordSet } from '../src/core/adapters/bz-bill'
import { MemoryPort } from './helpers/memory-port'

const COLLECTION = 'bz:memo.json'
const DOC_PATH = 'bz/storage/memo.json'
const RECORD_ID = 'memo.json'

function makeEngine(seed: Record<string, string> = {}) {
  const port = new MemoryPort(seed)
  const store = new PluginStore(port, '.obsidian/plugins/bz-sync')
  const state = emptyState('device-x')
  const settings = defaultSettings('device-x')
  settings.syncBillData = true
  settings.autoReloadBill = false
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

describe('P1: JsonDocAdapter.discover 切片往返', () => {
  it('collection 冒号后段完整保留，resolvePath 收到文件名，set.key 与 collection 一致', async () => {
    let resolvedArg: string | null = null
    const adapter = new JsonDocAdapter({
      id: 'bz',
      label: 'bz 数据',
      listFiles: async () => [],
      resolvePath: async (id) => {
        resolvedArg = id
        return `bz/storage/${id}`
      },
    })
    const port = new MemoryPort()
    const set = await adapter.discover(COLLECTION, port, '.obsidian')
    expect(set).toBeDefined()
    expect(set!.key).toBe(COLLECTION)
    expect(resolvedArg).toBe('memo.json')
    expect(set!.path).toBe(DOC_PATH)
  })

  it('engine discoverDataSet 链路能收下远端独有集合', async () => {
    const { engine, settings } = makeEngine()
    settings.peers.push(makePeer())
    const set = await (
      engine as unknown as { discoverDataSet: (c: string) => Promise<DataRecordSet | undefined> }
    ).discoverDataSet(COLLECTION)
    expect(set).toBeDefined()
    expect(set!.key).toBe(COLLECTION)
    const dataSets = (engine as unknown as { dataSets: Map<string, DataRecordSet> }).dataSets
    expect(dataSets.has(COLLECTION)).toBe(true)
    engine.dispose()
  })
})

describe('P1: 分层凭据主存写失败兜底', () => {
  it('主存静默写不进去时，凭据落到 fallback 且副本不被清；回读仍可取到', async () => {
    const primary: CredentialStore = {
      async get() {
        return null
      },
      async set() {
        /* 静默吞错：不落盘 */
      },
      async delete() {},
      async list() {
        return []
      },
    }
    const fallback = new MemoryCredentialStore()
    await fallback.set('k', 'old')
    const layered = new LayeredCredentialStore(primary, fallback)

    await layered.set('k', 'new')
    expect(await layered.get('k')).toBe('new')
    expect(await fallback.get('k')).toBe('new')
    expect(await primary.get('k')).toBeNull()
  })

  it('主存回读校验通过后才清 fallback 副本', async () => {
    const primary = new MemoryCredentialStore()
    const fallback = new MemoryCredentialStore()
    await fallback.set('k', 'old')
    const layered = new LayeredCredentialStore(primary, fallback)

    await layered.set('k', 'new')
    expect(await primary.get('k')).toBe('new')
    expect(await fallback.get('k')).toBeNull()
  })

  it('ObsidianSecretStore 缺 setSecret 时不可用（走非剥离兜底路径）', () => {
    const store = new ObsidianSecretStore({ getSecret: async () => '' })
    expect(store.available).toBe(false)
    const full = new ObsidianSecretStore({
      getSecret: async () => '',
      setSecret: async () => {},
    })
    expect(full.available).toBe(true)
  })
})

describe('P1: LWW 落败值记录级恢复', () => {
  async function seedLoser(
    engine: SyncEngine,
    envelope: Record<string, unknown>,
  ): Promise<{ path: string; hash: string }> {
    const bytes = utf8Encode(canonical(envelope))
    const hash = sha256(bytes)
    await engine.blobs.put(hash, bytes)
    const path = `${DOC_PATH}#${RECORD_ID}`
    await engine.versions.record({
      path,
      hash,
      size: bytes.length,
      mtime: Date.now(),
      at: Date.now(),
      source: 'merge',
      role: 'before',
    })
    return { path, hash }
  }

  it('恢复后落败字段写回原记录，赢家其它字段保留；不产生 # 文件，推送为记录级', async () => {
    const { engine, port, settings } = makeEngine()
    const peer = makePeer()
    settings.peers.push(peer)

    const record: JsonRecord = {
      items: [{ id: 'x', title: 'R', note: 'keep' }],
    }
    const set: DataRecordSet = {
      key: COLLECTION,
      label: '备忘录',
      path: DOC_PATH,
      format: 'json',
      idField: 'id',
      timestampField: 'updatedAt',
      records: new Map([[RECORD_ID, record]]),
      order: [RECORD_ID],
      valid: true,
      fileHash: '',
      mtime: 0,
    }
    ;(engine as unknown as { dataSets: Map<string, DataRecordSet> }).dataSets.set(COLLECTION, set)

    // winner=remote：远端 R 胜出，落败侧为本机 L，恢复时把 L 写回 title。
    const envelope = {
      kind: 'lww-loser',
      collection: COLLECTION,
      recordId: RECORD_ID,
      field: 'items[id:id:x].title',
      winner: 'remote' as const,
      base: '旧',
      local: 'L',
      remote: 'R',
      reason: 'timestamp',
      at: Date.now(),
    }
    const { path, hash } = await seedLoser(engine, envelope)

    await engine.restoreVersion(path, hash)

    const restored = set.records.get(RECORD_ID)!
    const items = restored.items as Array<Record<string, unknown>>
    expect(items[0]!.title).toBe('L')
    // 同条目自动合并字段保留
    expect(items[0]!.note).toBe('keep')

    // 库内不存在任何 # 文件名
    const vaultFiles = [...port.files.keys()]
    expect(vaultFiles.some((name) => name.includes('#'))).toBe(false)

    // 推送为记录级条目，指向原 collection/record，而非文件级 # 路径
    const recordPushes = engine.deps.state.pendingPush.filter((p) => p.kind === 'record')
    expect(recordPushes).toHaveLength(1)
    expect(recordPushes[0]!.collection).toBe(COLLECTION)
    expect(recordPushes[0]!.id).toBe(RECORD_ID)
    expect(recordPushes[0]!.resolved).toBe(true)
    const filePushes = engine.deps.state.pendingPush.filter((p) => p.kind === 'file')
    expect(filePushes.some((p) => p.path.includes('#'))).toBe(false)

    engine.dispose()
  })

  it('集合/记录不可用时抛 lww-loser-unrecoverable，不写任何文件', async () => {
    const { engine, port } = makeEngine()
    const envelope = {
      kind: 'lww-loser',
      collection: 'bz:missing.json',
      recordId: 'missing.json',
      field: 'note',
      winner: 'local' as const,
      base: null,
      local: { note: 'L' },
      remote: { note: 'R' },
      reason: 'timestamp',
      at: Date.now(),
    }
    const { path, hash } = await seedLoser(engine, envelope)

    await expect(engine.restoreVersion(path, hash)).rejects.toThrow('lww-loser-unrecoverable')
    expect([...port.files.keys()].some((name) => name.includes('#'))).toBe(false)
    engine.dispose()
  })
})

describe('P1: 数组条目子路径冲突定位与精准取舍', () => {
  const base: JsonRecord = {
    items: [
      { id: 'x', title: '旧', note: 'keep' },
      { id: 'y', v: 0 },
    ],
  }
  const local: JsonRecord = {
    items: [
      { id: 'x', title: 'L', note: 'keep' },
      { id: 'y', v: 1 },
    ],
  }
  const remote: JsonRecord = {
    items: [
      { id: 'x', title: 'R', note: 'note-r' },
      { id: 'y', v: 2 },
    ],
  }

  it('fieldDiff 产出与 json-doc 一致的 [id:...] 子路径，fieldMatches 命中', () => {
    const diffs = fieldDiff(base, local, remote)
    const titles = diffs.filter((d) => fieldMatches(['items[id:id:x].title'], d.field))
    expect(titles.map((d) => d.field)).toEqual(['items[id:id:x].title'])
    // 未被选中的兄弟条目冲突仍在 diff 列表里
    expect(diffs.some((d) => d.field === 'items[id:id:y].v')).toBe(true)
  })

  it('record.resolveRecord 只替换所选条目字段，保留同条目兄弟字段与其它条目', () => {
    const merged = mergeRecord(base, local, remote)
    expect(merged.conflicts).toContain('items[id:id:x].title')
    const resolved = resolveRecord(base, local, remote, undefined, { 'items[id:id:x].title': 'remote' })
    const items = resolved.items as Array<Record<string, unknown>>
    expect(items[0]).toMatchObject({ id: 'x', title: 'R', note: 'note-r' })
    expect(items[1]).toMatchObject({ id: 'y', v: 1 })
  })

  it('resolveJsonDoc 按子路径精准替换，兄弟条目/字段不被整组覆盖', () => {
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toContain('items[id:id:x].title')
    const resolved = resolveJsonDoc(base, local, remote, { 'items[id:id:x].title': 'remote' })
    const items = resolved.items as Array<Record<string, unknown>>
    expect(items[0]).toMatchObject({ id: 'x', title: 'R', note: 'note-r' })
    // 未选的兄弟条目保持本地（冲突默认保本机），不被整组覆盖
    expect(items[1]).toMatchObject({ id: 'y', v: 1 })
  })
})

describe('P2: 时间戳字段保留原始类型', () => {
  it('ISO 字符串戳取较新一侧后仍写回字符串', () => {
    const base = { updatedAt: '2027-01-01T10:00:00Z' }
    const local = { updatedAt: '2027-01-02T10:00:00Z' }
    const remote = { updatedAt: '2027-01-03T10:00:00Z' }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.record.updatedAt).toBe('2027-01-03T10:00:00Z')
    expect(typeof res.record.updatedAt).toBe('string')
  })

  it('epoch 数字戳取较新一侧后仍写回数字', () => {
    const base = { updatedAt: 1 }
    const local = { updatedAt: 2 }
    const remote = { updatedAt: 3 }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.record.updatedAt).toBe(3)
    expect(typeof res.record.updatedAt).toBe('number')
  })
})

describe('P2: GC 失败不占节流窗口，下轮可重试', () => {
  it('抛错后不记录节流时间戳，第二次调用仍触发 GC', async () => {
    const { engine } = makeEngine()
    const cfg: StorageConfig = {
      id: 'stor-gc',
      name: 'dav',
      kind: 'webdav',
      autoSync: true,
      endpoint: 'http://127.0.0.1',
      spaceCode: 'BZS1.space-key',
    }
    let calls = 0
    let fail = true
    const space = {
      gcOrphanBlobs: async () => {
        calls += 1
        if (fail) throw new Error('boom')
        return { scanned: 1, protected: 1, deleted: 0, failed: 0, deletedBytes: 0 }
      },
    }
    const seam = engine as unknown as {
      maybeGcStorageBlobs: (c: StorageConfig, s: unknown) => Promise<void>
    }
    await seam.maybeGcStorageBlobs(cfg, space)
    expect(calls).toBe(1)
    fail = false
    await seam.maybeGcStorageBlobs(cfg, space)
    expect(calls).toBe(2)
    engine.dispose()
  })
})

describe('P2: 批量解决单条失败记台账，不计入成功数', () => {
  it('漂移拒绝后 ledger 记 resolve/fail，done 只计成功', async () => {
    const { engine, port } = makeEngine({ 'notes/a.md': 'a\n' })
    await engine.init()
    const local = new TextEncoder().encode('a\n')
    const conflict = await engine.conflicts.add(
      {
        kind: 'file',
        path: 'notes/a.md',
        subPath: 'notes/a.md',
        label: 'a.md',
        reason: 'both-modified',
        peerId: 'p1',
        peerName: 'P1',
        localHash: sha256(local),
        remoteHash: 'r',
        baseHash: '',
      },
      { local },
    )
    // 打开后漂移：批量中应被跳过
    await port.write('notes/a.md', new TextEncoder().encode('changed\n'))

    const done = await engine.resolveConflictsBatch('local')
    expect(done).toBe(0)
    expect(engine.conflicts.find(conflict.id)!.status).toBe('open')

    const tail = await engine.ledger.tail()
    const failEntry = tail.find((entry) => entry.action === 'resolve' && entry.result === 'fail')
    expect(failEntry).toBeDefined()
    expect(failEntry!.detail).toContain('resolve-fail:')
    engine.dispose()
  })
})
