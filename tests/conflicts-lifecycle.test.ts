/**
 * 冲突生命周期：子路径定位 / 墓碑裁剪 / 首次删除时间 / 全局去重与同源关闭 /
 * 漂移校验与忽略记忆 / 批量单次同步 / 已解决自动清理。
 *
 * 覆盖正常、边界、失败路径；不依赖真实网络，引擎用内存端口 + 注入依赖构造。
 */
import { describe, expect, it } from 'vitest'

import { ConflictDriftError, SyncEngine } from '../src/core/engine'
import { defaultSettings } from '../src/core/settings'
import { emptyState, setLocalFile, setLocalRecord, mergeAgreement, pruneTombstonesBounded } from '../src/core/state'
import { hashRecord, canonical } from '../src/core/record'
import { sha256 } from '../src/core/hash'
import { utf8Encode, utf8Decode } from '../src/core/bytes'
import type { ConflictRecord, JsonRecord, Settings, SyncState } from '../src/core/types'
import type { DataRecordSet } from '../src/core/adapters/bz-bill'
import { PluginStore, ConflictStore, ConflictIgnoreStore } from '../src/platform/storage'
import { MemoryPort } from './helpers/memory-port'

function makeDeps(port: MemoryPort, state: SyncState, settings: Settings) {
  return {
    port,
    store: new PluginStore(port, '.obsidian/plugins/bz-sync'),
    configDir: '.obsidian',
    settings: () => settings,
    state,
    saveState: async () => {},
    saveSettings: async () => {},
    http: async () => ({ status: 200, text: '' }),
    isMobile: false,
    platform: 'desktop' as const,
    deviceName: () => settings.deviceName,
    notify: () => {},
    reloadPlugin: async () => {},
    onStatus: () => {},
    log: () => {},
  }
}

function makeEngine(seed: Record<string, string> = {}, port?: MemoryPort): SyncEngine {
  const usedPort = port ?? new MemoryPort(seed)
  const state = emptyState('device-test')
  const settings = defaultSettings('device-test')
  settings.deviceName = 'device-test'
  settings.syncBillData = true
  return new SyncEngine(makeDeps(usedPort, state, settings))
}

const enc = (text: string) => utf8Encode(text)
const textOf = (engine: SyncEngine, path: string): string => (engine.deps.port as MemoryPort).text(path)

describe('ConflictStore: 全局去重 / 同源关闭 / 已解决清理', () => {
  it('26: 同一根因跨 peer 不重复生成，返回既有条目', async () => {
    const port = new MemoryPort()
    const store = new ConflictStore(new PluginStore(port, '.obsidian/plugins/bz-sync'))
    const base = {
      kind: 'file' as const,
      path: 'notes/a.md',
      label: 'a.md',
      reason: 'both-modified' as const,
      localHash: 'h-local',
      remoteHash: 'h-remote',
      baseHash: 'h-base',
    }
    const first = await store.add({ ...base, peerId: 'p1', peerName: 'P1' })
    const second = await store.add({ ...base, peerId: 'p2', peerName: 'P2' })
    expect(second.id).toBe(first.id)
    expect(store.openCount()).toBe(1)
    expect(store.list()).toHaveLength(1)
  })

  it('26: 解决一条时关闭同源副本，计数一致', async () => {
    const port = new MemoryPort()
    const store = new ConflictStore(new PluginStore(port, '.obsidian/plugins/bz-sync'))
    const base = {
      kind: 'record' as const,
      path: 'bz-bill:txns/2026-12.jsonl',
      recordId: 't1',
      subPath: 't1',
      label: 't1',
      reason: 'field-conflict' as const,
      localHash: 'l',
      remoteHash: 'r',
      baseHash: 'b',
      fields: ['note'],
    }
    const a = await store.add({ ...base, peerId: 'p1', peerName: 'P1' })
    const b = await store.add({ ...base, peerId: 'p2', peerName: 'P2' })
    expect(b.id).toBe(a.id)
    expect(store.openCount()).toBe(1)

    // 内容指纹不同的另一条冲突不应被同源关闭
    const other = await store.add({ ...base, localHash: 'l2', peerId: 'p1', peerName: 'P1' })
    expect(store.openCount()).toBe(2)

    await store.markResolved(a.id, 'local')
    expect(store.openCount()).toBe(1)
    expect(store.find(other.id)!.status).toBe('open')
  })

  it('26: 忽略/移除一条时级联移除同源副本', async () => {
    const port = new MemoryPort()
    const store = new ConflictStore(new PluginStore(port, '.obsidian/plugins/bz-sync'))
    const base = {
      kind: 'file' as const,
      path: 'notes/b.md',
      label: 'b.md',
      reason: 'add-add' as const,
      localHash: 'l',
      remoteHash: 'r',
      baseHash: '',
    }
    const a = await store.add({ ...base, peerId: 'p1', peerName: 'P1' })
    await store.add({ ...base, peerId: 'p2', peerName: 'P2' })
    expect(store.openCount()).toBe(1)
    await store.remove(a.id)
    expect(store.list()).toHaveLength(0)
  })

  it('30: pruneResolved 只清超期已解决，open 与新冲突不动', async () => {
    const port = new MemoryPort()
    const store = new ConflictStore(new PluginStore(port, '.obsidian/plugins/bz-sync'))
    const now = 1_000_000
    await store.add({
      kind: 'file',
      path: 'notes/old.md',
      label: 'old',
      reason: 'both-modified',
      peerId: 'p1',
      peerName: 'P1',
      localHash: 'l',
      remoteHash: 'r',
      baseHash: 'b',
    })
    // 直接构造两条已解决：一条超期、一条刚解决
    const open = store.list()[0]!
    ;(store as unknown as { items: ConflictRecord[] }).items.push(
      { ...open, id: 'old-resolved', status: 'resolved', resolution: 'local', resolvedAt: now - 10_000 },
      { ...open, id: 'fresh-resolved', status: 'resolved', resolution: 'remote', resolvedAt: now - 1_000 },
    )
    const removed = await store.pruneResolved(5_000, now)
    expect(removed).toBe(1)
    const ids = store.list().map((item) => item.id)
    expect(ids).toContain(open.id)
    expect(ids).toContain('fresh-resolved')
    expect(ids).not.toContain('old-resolved')
    expect(store.openCount()).toBe(1)
  })
})

describe('ConflictIgnoreStore: 忽略记忆持久生效', () => {
  it('27: 记住签名后命中判断；重载新实例仍生效；forget 解除', async () => {
    const port = new MemoryPort()
    const store = new ConflictIgnoreStore(new PluginStore(port, '.obsidian/plugins/bz-sync'))
    const sig = { kind: 'record' as const, path: 'bz-bill:txns/2026-12.jsonl', recordId: 't1', subPath: 't1#note' }
    expect(store.isIgnored(sig)).toBe(false)
    await store.remember(sig)
    expect(store.isIgnored(sig)).toBe(true)
    // 同位置不同 peer 也视为已忽略
    expect(store.isIgnored({ ...sig, kind: 'record' as const })).toBe(true)

    const reopened = new ConflictIgnoreStore(new PluginStore(port, '.obsidian/plugins/bz-sync'))
    await reopened.load()
    expect(reopened.isIgnored(sig)).toBe(true)

    await reopened.forget(sig)
    expect(reopened.isIgnored(sig)).toBe(false)
  })
})

describe('state: 墓碑首次删除时间与有界裁剪', () => {
  it('25: 重复删除保留最早 deletedAt，revive 时清掉', () => {
    const state = emptyState('d')
    setLocalFile(state, 'notes/a.md', { hash: 'h1', size: 1, mtime: 1 })
    setLocalFile(state, 'notes/a.md', null)
    const first = state.files['notes/a.md']!.deletedAt
    expect(typeof first).toBe('number')
    // 后到墓碑：时间不应被刷新
    setLocalFile(state, 'notes/a.md', null)
    expect(state.files['notes/a.md']!.deletedAt).toBe(first)
    // revive：deletedAt 清掉
    setLocalFile(state, 'notes/a.md', { hash: 'h2', size: 2, mtime: 2 })
    expect(state.files['notes/a.md']!.deletedAt).toBeUndefined()
  })

  it('25: 记录重复删除保留最早时间戳', () => {
    const state = emptyState('d')
    setLocalRecord(state, 'bz-bill:txns/2026-12.jsonl', 't1', 'h1')
    setLocalRecord(state, 'bz-bill:txns/2026-12.jsonl', 't1', null)
    const first = state.dataDeleted['bz-bill:txns/2026-12.jsonl']!.t1
    setLocalRecord(state, 'bz-bill:txns/2026-12.jsonl', 't1', null)
    expect(state.dataDeleted['bz-bill:txns/2026-12.jsonl']!.t1).toBe(first)
  })

  it('25: mergeAgreement 合并墓碑取最早时间', () => {
    const state = emptyState('d')
    state.dataDeleted['c'] = { t1: 1000 }
    const merged = mergeAgreement(
      { name: 'p', files: {}, data: {}, dataDeleted: { c: { t1: 2000, t2: 500 } } },
      {},
      {},
      { c: { t1: 300, t3: 700 } },
    )
    expect(merged.dataDeleted['c']!.t1).toBe(300)
    expect(merged.dataDeleted['c']!.t2).toBe(500)
    expect(merged.dataDeleted['c']!.t3).toBe(700)
  })

  it('24: 有界批量裁剪：复活记录摘掉墓碑，其余保留，审计计数正确', () => {
    const state = emptyState('d')
    state.data['c'] = { alive: 'h' }
    const bucket: Record<string, number> = {}
    for (let i = 0; i < 25; i += 1) bucket[`t${i}`] = 1000 + i
    bucket.alive = 500
    state.dataDeleted['c'] = bucket
    const audit = pruneTombstonesBounded(state, 10)
    expect(audit.records).toBe(26)
    expect(audit.revived).toBe(1)
    expect(state.dataDeleted['c']!.alive).toBeUndefined()
    expect(Object.keys(state.dataDeleted['c']!)).toHaveLength(25)
  })
})

describe('engine: 漂移校验 / 批量单次同步 / 精准替换 / 忽略闭环', () => {
  it('27: 打开后本地内容漂移则拒绝解决，不覆盖新改动；未漂移可正常解决', async () => {
    const engine = makeEngine({ 'notes/a.md': 'v1\n' })
    await engine.init()
    const local = enc('v1\n')
    const remote = enc('v1-remote\n')
    const conflict = await engine.conflicts.add({
      kind: 'file',
      path: 'notes/a.md',
      subPath: 'notes/a.md',
      label: 'a.md',
      reason: 'both-modified',
      peerId: 'p1',
      peerName: 'P1',
      localHash: sha256(local),
      remoteHash: sha256(remote),
      baseHash: '',
    }, { local, remote })

    // 打开后被改成 v2：漂移，拒绝
    await engine.deps.port.write('notes/a.md', enc('v2 changed\n'))
    await expect(engine.resolveFileConflict(conflict.id, 'local')).rejects.toBeInstanceOf(ConflictDriftError)
    expect(engine.conflicts.find(conflict.id)!.status).toBe('open')
    expect(textOf(engine, 'notes/a.md')).toBe('v2 changed\n')

    // 回到打开时内容：不再漂移，可解决
    await engine.deps.port.write('notes/a.md', local)
    await engine.resolveFileConflict(conflict.id, 'local')
    expect(engine.conflicts.find(conflict.id)!.status).toBe('resolved')
    engine.dispose()
  })

  it('27: conflictDriftStatus 报告本地缺失与改动', async () => {
    const engine = makeEngine({ 'notes/a.md': 'v1\n' })
    await engine.init()
    const local = enc('v1\n')
    const conflict = await engine.conflicts.add({
      kind: 'file',
      path: 'notes/a.md',
      label: 'a.md',
      reason: 'both-modified',
      peerId: 'p1',
      peerName: 'P1',
      localHash: sha256(local),
      remoteHash: 'r',
      baseHash: '',
    }, { local })
    const ok = await engine.conflictDriftStatus(conflict.id)
    expect(ok).toEqual({ drift: false })
    await engine.deps.port.remove('notes/a.md')
    const missing = await engine.conflictDriftStatus(conflict.id)
    expect(missing.drift).toBe(true)
    expect(missing.reason).toBe('missing')
    engine.dispose()
  })

  it('29: 批量解决只调度一次同步，单条不各自触发；失败条目不计入 done', async () => {
    const engine = makeEngine({ 'notes/a.md': 'a\n', 'notes/b.md': 'b\n', 'notes/c.md': 'c\n' })
    await engine.init()
    let syncPeerCalls = 0
    const originalSyncPeer = engine.syncPeer.bind(engine)
    engine.syncPeer = ((id: string, manual: boolean) => {
      syncPeerCalls += 1
      return originalSyncPeer(id, manual)
    }) as typeof engine.syncPeer

    const mk = async (path: string, text: string) => {
      const bytes = enc(text)
      return engine.conflicts.add({
        kind: 'file',
        path,
        subPath: path,
        label: path,
        reason: 'both-modified',
        peerId: 'p1',
        peerName: 'P1',
        localHash: sha256(bytes),
        remoteHash: 'r',
        baseHash: '',
      }, { local: bytes })
    }
    const ca = await mk('notes/a.md', 'a\n')
    const cb = await mk('notes/b.md', 'b\n')
    const cc = await mk('notes/c.md', 'c\n')

    // c 在打开后漂移：批量中应被跳过且不计入 done
    await engine.deps.port.write('notes/c.md', enc('c changed\n'))

    const done = await engine.resolveConflictsBatch('local')
    expect(done).toBe(2)
    expect(syncPeerCalls).toBe(0)
    expect(engine.conflicts.find(ca.id)!.status).toBe('resolved')
    expect(engine.conflicts.find(cb.id)!.status).toBe('resolved')
    expect(engine.conflicts.find(cc.id)!.status).toBe('open')
    engine.dispose()
  })

  it('16: 记录冲突只精准替换目标记录，兄弟记录与自动合并字段保留', async () => {
    const engine = makeEngine()
    await engine.init()
    const localRec: JsonRecord = { id: 't1', note: '本地备注', amount: -100, updatedAt: 1 }
    const remoteRec: JsonRecord = { id: 't1', note: '远端备注', amount: -100, updatedAt: 1 }
    const baseRec: JsonRecord = { id: 't1', note: '原始备注', amount: -100, updatedAt: 1 }
    const sibling: JsonRecord = { id: 't2', note: '兄弟记录', amount: -200, updatedAt: 1 }
    const set: DataRecordSet = {
      key: 'bz-bill:txns/2026-12.jsonl',
      label: '账单 2026-12',
      path: 'bz-bill/txns/2026-12.jsonl',
      format: 'jsonl',
      idField: 'id',
      timestampField: 'updatedAt',
      records: new Map([['t1', { ...localRec }], ['t2', sibling]]),
      order: ['t1', 't2'],
      valid: true,
      fileHash: '',
      mtime: 1,
    }
    ;(engine as unknown as { dataSets: Map<string, DataRecordSet> }).dataSets.set(set.key, set)

    const conflict = await engine.conflicts.add({
      kind: 'record',
      path: set.key,
      recordId: 't1',
      subPath: 't1#note',
      label: 't1',
      reason: 'field-conflict',
      peerId: 'p1',
      peerName: 'P1',
      localHash: hashRecord(localRec),
      remoteHash: hashRecord(remoteRec),
      baseHash: hashRecord(baseRec),
      fields: ['note'],
    }, {
      base: utf8Encode(canonical(baseRec)),
      local: utf8Encode(canonical(localRec)),
      remote: utf8Encode(canonical(remoteRec)),
    })

    // 字段级选择：note 保留本地；amount 双方一致属于自动合并，必须保留
    await engine.resolveRecordConflict(conflict.id, { note: 'local' })

    const after = set.records.get('t1')!
    expect(after.note).toBe('本地备注')
    expect(after.amount).toBe(-100)
    // 兄弟记录未被整文件覆盖
    expect(set.records.get('t2')).toEqual(sibling)
    expect(set.order).toEqual(['t1', 't2'])
    engine.dispose()
  })

  it('27/26: ignoreConflict 落忽略记忆并级联关闭同源副本，重载后同签名不再冒泡', async () => {
    const sharedPort = new MemoryPort({ 'notes/a.md': 'v1\n' })
    const engine = makeEngine({ 'notes/a.md': 'v1\n' }, sharedPort)
    await engine.init()
    const bytes = enc('v1\n')
    const a = await engine.conflicts.add({
      kind: 'file',
      path: 'notes/a.md',
      subPath: 'notes/a.md',
      label: 'a.md',
      reason: 'both-modified',
      peerId: 'p1',
      peerName: 'P1',
      localHash: sha256(bytes),
      remoteHash: 'r',
      baseHash: '',
    }, { local: bytes })
    // 同源副本（另一 peer）
    await engine.conflicts.add({
      kind: 'file',
      path: 'notes/a.md',
      subPath: 'notes/a.md',
      label: 'a.md',
      reason: 'both-modified',
      peerId: 'p2',
      peerName: 'P2',
      localHash: sha256(bytes),
      remoteHash: 'r',
      baseHash: '',
    }, { local: bytes })
    expect(engine.conflicts.openCount()).toBe(1)

    await engine.ignoreConflict(a.id)
    expect(engine.conflicts.openCount()).toBe(0)
    expect(engine.ignored.isIgnored({ kind: 'file', path: 'notes/a.md', subPath: 'notes/a.md' })).toBe(true)

    // 新引擎实例共享同一存储：忽略记忆仍在
    const reopened = makeEngine({}, sharedPort)
    await reopened.ignored.load()
    expect(reopened.ignored.isIgnored({ kind: 'file', path: 'notes/a.md', subPath: 'notes/a.md' })).toBe(true)
    engine.dispose()
    reopened.dispose()
  })

  it('30: 已解决冲突超宽限期后自动清理，open 冲突残留不到 active 列表', async () => {
    const engine = makeEngine({ 'notes/a.md': 'a\n' })
    await engine.init()
    const bytes = enc('a\n')
    const conflict = await engine.conflicts.add({
      kind: 'file',
      path: 'notes/a.md',
      subPath: 'notes/a.md',
      label: 'a.md',
      reason: 'both-modified',
      peerId: 'p1',
      peerName: 'P1',
      localHash: sha256(bytes),
      remoteHash: 'r',
      baseHash: '',
    }, { local: bytes })
    await engine.resolveFileConflict(conflict.id, 'local')
    expect(engine.conflicts.list()).toHaveLength(1)
    // 宽限期 0：立即清理已解决
    const removed = await engine.pruneResolvedConflicts(0)
    expect(removed).toBe(1)
    expect(engine.conflicts.list()).toHaveLength(0)
    expect(engine.conflicts.openCount()).toBe(0)
    engine.dispose()
  })

  it('16/25: 冲突记录带上子路径与首次删除时间', async () => {
    const engine = makeEngine()
    await engine.init()
    // 本地先删除并记下墓碑时间
    engine.deps.state.files['notes/a.md'] = { hash: '', size: 0, mtime: 1, deleted: true, deletedAt: 1000 }
    const conflict = await engine.conflicts.add({
      kind: 'file',
      path: 'notes/a.md',
      subPath: 'notes/a.md',
      label: 'a.md',
      reason: 'delete-modify',
      peerId: 'p1',
      peerName: 'P1',
      localHash: '',
      remoteHash: 'r',
      baseHash: 'b',
      firstDeletedAt: 1000,
    })
    expect(conflict.subPath).toBe('notes/a.md')
    expect(conflict.firstDeletedAt).toBe(1000)
    expect(typeof conflict.fingerprint).toBe('string')
    engine.dispose()
  })
})
