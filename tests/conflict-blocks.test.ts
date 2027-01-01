/**
 * 冲突块模型 + 「保留完整记录 / 撤回」引擎闭环。
 * - conflict-blocks：文本 merge3 拆块与 gap、删改 / 无底稿 / 二进制整份兜底、记录按字段拆块与自动合并计数；
 * - 引擎：resolve 记 choices、listResolvedConflicts 倒序、revertResolvedConflict 还原本地并重开冲突（文件 / 记录）。
 */
import { describe, expect, it } from 'vitest'

import {
  buildFileBlocks,
  buildRecordBlocks,
  formatBlockValue,
  leafLabel,
  summarizeChoices,
  toFieldChoices,
  type BlockSide,
} from '../src/core/conflict-blocks'
import { SyncEngine } from '../src/core/engine'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import { hashRecord, canonical } from '../src/core/record'
import { sha256 } from '../src/core/hash'
import { utf8Encode, utf8Decode } from '../src/core/bytes'
import type { ConflictRecord, JsonRecord, Settings, SyncState } from '../src/core/types'
import type { DataRecordSet } from '../src/core/adapters/bz-bill'
import { PluginStore } from '../src/platform/storage'
import { MemoryPort } from './helpers/memory-port'

const BASE = 'a\nb\nc\n'
const LOCAL = 'a\nL\nc\n'
const REMOTE = 'a\nR\nc\n'

describe('conflict-blocks: 文本文件拆块', () => {
  it('merge3 冲突块 → 独立块 + 相同行 gap（含首尾），行号 1 基', () => {
    const r = buildFileBlocks({ path: 'notes/a.md', base: BASE, local: LOCAL, remote: REMOTE })
    expect(r.mode).toBe('merge')
    expect(r.blocks).toHaveLength(1)
    const b = r.blocks[0]!
    expect(b.key).toBe('b1')
    expect(b.variant).toBe('code')
    expect(b.lineFrom).toBe(2)
    expect(b.lineTo).toBe(2)
    expect(b.base).toBe('b')
    expect(b.local).toBe('L')
    expect(b.remote).toBe('R')
    expect(r.gaps.map((g) => `${g.key}:${g.from}-${g.to}@${g.before}`)).toEqual(['g1:1-1@0', 'g2:3-3@1'])
    expect(r.gaps[0]!.text).toBe('a')
    expect(r.gaps[1]!.text).toBe('c')
    expect(r.merged!.text).toBe('a\nL\nc\n')
  })

  it('多块冲突各自独立编号，块间 gap 的 before 指向后续块', () => {
    const base = '1\n2\n3\n4\n5\n'
    const local = '1\nL2\n3\n4\nL5\n'
    const remote = '1\nR2\n3\n4\nR5\n'
    const r = buildFileBlocks({ path: 'notes/b.md', base, local, remote })
    expect(r.blocks).toHaveLength(2)
    expect(r.blocks.map((b) => b.key)).toEqual(['b1', 'b2'])
    expect(r.blocks[1]!.lineFrom).toBe(5)
    expect(r.gaps.some((g) => g.text.includes('3\n4'))).toBe(true)
  })

  it('两边同一位置各自新增：块标记 inserted，无 base 原文', () => {
    const r = buildFileBlocks({ path: 'notes/c.md', base: 'top\n', local: 'top\nL1\nL2\n', remote: 'top\nR1\n' })
    expect(r.mode).toBe('merge')
    expect(r.blocks.length).toBeGreaterThanOrEqual(1)
    const add = r.blocks.find((b) => b.inserted)
    expect(add).toBeTruthy()
    expect(add!.local).toContain('L1')
    expect(add!.remote).toContain('R1')
    expect(add!.base ?? '').toBe('')
    expect(add!.lineFrom).toBe(add!.lineTo)
  })

  it('两边改动不重叠：没有冲突块，直接给出自动合并结果', () => {
    const r = buildFileBlocks({ path: 'notes/d.md', base: BASE, local: 'a\nb\nc\nd\n', remote: 'X\na\nb\nc\n' })
    expect(r.mode).toBe('merge')
    expect(r.blocks).toHaveLength(0)
    expect(r.merged!.text).toBe('X\na\nb\nc\nd\n')
    expect(r.gaps.length).toBeGreaterThan(0)
  })

  it('一侧删除 → 整份一块（deleted），删除侧 missing、另一侧给全文', () => {
    const r = buildFileBlocks({ path: 'notes/e.md', base: BASE, local: null, remote: REMOTE, localMissing: true })
    expect(r.mode).toBe('whole')
    expect(r.wholeReason).toBe('deleted')
    expect(r.merged).toBeNull()
    expect(r.blocks).toHaveLength(1)
    expect(r.blocks[0]!.key).toBe('whole')
    expect(r.blocks[0]!.localMissing).toBe(true)
    expect(r.blocks[0]!.remote).toBe(REMOTE)
  })

  it('无共同底稿（两端各自新增同名文件）→ 整份一块 no-base', () => {
    const r = buildFileBlocks({ path: 'notes/new.md', base: null, local: 'L', remote: 'R' })
    expect(r.mode).toBe('whole')
    expect(r.wholeReason).toBe('no-base')
    expect(r.blocks[0]!.variant).toBe('code')
    expect(r.blocks[0]!.local).toBe('L')
  })

  it('二进制 / 不可读文本 → 整份一块 meta，只带大小', () => {
    const r = buildFileBlocks({ path: 'assets/pic.png', base: null, local: null, remote: null, localBytes: 2048, remoteBytes: 1024 })
    expect(r.mode).toBe('whole')
    expect(r.wholeReason).toBe('binary')
    expect(r.blocks[0]!.variant).toBe('meta')
    expect(r.blocks[0]!.localBytes).toBe(2048)
    expect(r.blocks[0]!.remoteBytes).toBe(1024)
    // 超大文本（调用方解码为 null）
    const big = buildFileBlocks({ path: 'notes/big.md', base: null, local: null, remote: 'r', remoteMissing: false, localBytes: 5_000_000 })
    expect(big.mode).toBe('whole')
    expect(big.wholeReason).toBe('binary')
    expect(big.blocks[0]!.variant).toBe('meta')
  })
})

describe('conflict-blocks: 记录拆块', () => {
  const base: JsonRecord = { a: 1, b: 'x', c: { k: 1 } }
  const local: JsonRecord = { a: 2, b: 'y', c: { k: 2 } }
  const remote: JsonRecord = { a: 3, b: 'x', c: { k: 3 } }

  it('按 fieldDiff 叶子路径拆块；fields 过滤自动合并字段并计数', () => {
    const all = buildRecordBlocks({ base, local, remote })
    expect(all.mode).toBe('record')
    expect(all.blocks.map((b) => b.key)).toEqual(['a', 'c.k'])
    expect(all.blocks[1]!.label).toBe('k')
    expect(all.blocks[0]!.variant).toBe('value')
    expect(all.blocks[0]!.local).toBe('2')
    expect(all.blocks[0]!.remote).toBe('3')
    expect(all.blocks[0]!.base).toBe('1')

    const filtered = buildRecordBlocks({ base, local, remote, fields: ['a'] })
    expect(filtered.blocks.map((b) => b.key)).toEqual(['a'])
    // b 单边改动 1 个 + c.k 被自动合并 1 个
    expect(filtered.autoMerged).toBe(2)
  })

  it('一侧删除 → 整份一块 deleted', () => {
    const r = buildRecordBlocks({ base, local: undefined, remote })
    expect(r.mode).toBe('whole')
    expect(r.wholeReason).toBe('deleted')
    expect(r.blocks[0]!.key).toBe('whole')
    expect(r.blocks[0]!.localMissing).toBe(true)
    expect(r.blocks[0]!.remote).toContain('"a": 3')
  })

  it('登记了字段但找不到任何差异 → whole no-fields 兜底，不自动取本地', () => {
    const same = { a: 1, b: 'x' }
    const r = buildRecordBlocks({ base: same, local: same, remote: { a: 1, b: 'x' }, fields: ['a'] })
    expect(r.mode).toBe('whole')
    expect(r.wholeReason).toBe('no-fields')
    expect(r.blocks).toHaveLength(1)
  })

  it('toFieldChoices 只收集已选字段；summarizeChoices / formatBlockValue / leafLabel', () => {
    const blocks = buildRecordBlocks({ base, local, remote }).blocks
    const picks: Array<BlockSide | null> = ['remote', null]
    expect(toFieldChoices(blocks, picks)).toEqual({ a: 'remote' })
    expect(toFieldChoices(blocks, ['local', 'remote'])).toEqual({ a: 'local', 'c.k': 'remote' })
    expect(summarizeChoices(['local', 'remote', 'remote'])).toEqual({ local: 1, remote: 2, total: 3 })
    expect(summarizeChoices([])).toBeNull()
    expect(summarizeChoices(undefined)).toBeNull()
    expect(formatBlockValue(undefined)).toBe('')
    expect(formatBlockValue('text')).toBe('text')
    expect(formatBlockValue(null)).toBe('null')
    expect(formatBlockValue(12)).toBe('12')
    expect(formatBlockValue(false)).toBe('false')
    expect(formatBlockValue({ a: 1 })).toBe('{"a":1}')
    expect(leafLabel('books[id:x].progress')).toBe('progress')
    expect(leafLabel('items[id:x]')).toBe('items[id:x]')
    expect(leafLabel('plain')).toBe('plain')
  })
})

/* ─────────────────────────── 引擎：保留记录与撤回 ─────────────────────────── */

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

function makeEngine(seed: Record<string, string> = {}): SyncEngine {
  const port = new MemoryPort(seed)
  const state = emptyState('device-test')
  const settings = defaultSettings('device-test')
  settings.deviceName = 'device-test'
  settings.syncBillData = true
  return new SyncEngine(makeDeps(port, state, settings))
}

describe('engine: 完整保留 + 撤回', () => {
  it('文件冲突：解决记 choices 且保留三份内容；撤回还原本地全文并让冲突回到待处理', async () => {
    const engine = makeEngine({ 'notes/a.md': LOCAL })
    await engine.init()
    const conflict = await engine.conflicts.add({
      kind: 'file',
      path: 'notes/a.md',
      subPath: 'notes/a.md',
      label: 'a.md',
      reason: 'both-modified',
      peerId: 'p1',
      peerName: 'P1',
      localHash: sha256(utf8Encode(LOCAL)),
      remoteHash: sha256(utf8Encode(REMOTE)),
      baseHash: sha256(utf8Encode(BASE)),
    }, { base: utf8Encode(BASE), local: utf8Encode(LOCAL), remote: utf8Encode(REMOTE) })

    const merged = 'a\nR\nc\n'
    await engine.resolveFileConflict(conflict.id, 'merge', utf8Encode(merged), ['remote'])
    const resolved = engine.listResolvedConflicts()
    expect(resolved.map((r) => r.id)).toEqual([conflict.id])
    expect(resolved[0]!.choices).toEqual(['remote'])
    expect(resolved[0]!.resolvedAt).toBeGreaterThan(0)
    // 三份内容不随解决删除
    expect(utf8Decode((await engine.conflicts.content(conflict.id, 'base'))!)).toBe(BASE)
    expect(utf8Decode((await engine.conflicts.content(conflict.id, 'local'))!)).toBe(LOCAL)
    expect(utf8Decode((await engine.conflicts.content(conflict.id, 'remote'))!)).toBe(REMOTE)

    // 解决后用户又改了文件：撤回要把当前内容先记进 undo 栈，再写回「处理前本地版」
    await engine.deps.port.write('notes/a.md', utf8Encode('edited after resolve\n'))
    const ok = await engine.revertResolvedConflict(conflict.id)
    expect(ok).toBe(true)
    expect(utf8Decode((await engine.deps.port.read('notes/a.md'))!)).toBe(LOCAL)
    const reopened = engine.conflicts.find(conflict.id)!
    expect(reopened.status).toBe('open')
    expect(reopened.choices).toBeUndefined()
    expect(reopened.resolvedAt).toBeUndefined()
    expect(engine.listResolvedConflicts()).toEqual([])
    // 撤回后冲突仍在待处理列表里
    expect(engine.listConflicts().filter((c) => (c.status ?? 'open') === 'open').map((c) => c.id)).toContain(conflict.id)
    engine.dispose()
  })

  it('记录冲突：解决记 choices；撤回把记录还原为本地版本并重开冲突', async () => {
    const engine = makeEngine()
    await engine.init()
    const localRec: JsonRecord = { id: 't1', note: '本地备注', amount: -100, updatedAt: 1 }
    const remoteRec: JsonRecord = { id: 't1', note: '远端备注', amount: -100, updatedAt: 1 }
    const baseRec: JsonRecord = { id: 't1', note: '原始备注', amount: -100, updatedAt: 1 }
    const set: DataRecordSet = {
      key: 'bz-bill:txns/2026-12.jsonl',
      label: '账单 2026-12',
      path: 'bz-bill/txns/2026-12.jsonl',
      format: 'jsonl',
      idField: 'id',
      timestampField: 'updatedAt',
      records: new Map([['t1', { ...localRec }]]),
      order: ['t1'],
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

    await engine.resolveRecordConflict(conflict.id, { note: 'remote' }, undefined, ['remote'])
    expect(set.records.get('t1')!.note).toBe('远端备注')
    const resolved = engine.listResolvedConflicts()
    expect(resolved[0]!.choices).toEqual(['remote'])

    const ok = await engine.revertResolvedConflict(conflict.id)
    expect(ok).toBe(true)
    expect(set.records.get('t1')!.note).toBe('本地备注')
    expect(engine.conflicts.find(conflict.id)!.status).toBe('open')
    expect(engine.listResolvedConflicts()).toEqual([])
    engine.dispose()
  })

  it('listResolvedConflicts 按解决时间倒序；只含 resolved；revert 未知 id 返回 false', async () => {
    const engine = makeEngine({ 'notes/a.md': LOCAL })
    await engine.init()
    const mk = async (id: string, at: number) => {
      const rec: ConflictRecord = {
        id, kind: 'file', path: `notes/${id}.md`, subPath: `notes/${id}.md`, label: `${id}.md`, reason: 'both-modified',
        peerId: 'p1', peerName: 'P1', localHash: 'l', remoteHash: 'r', baseHash: 'b', createdAt: at, status: 'resolved',
        resolvedAt: at, resolution: 'local', choices: ['local'],
      }
      ;(engine.conflicts as unknown as { items: ConflictRecord[] }).items.push(rec)
    }
    await mk('old', 1000)
    await mk('new', 5000)
    expect(engine.listResolvedConflicts().map((r) => r.id)).toEqual(['new', 'old'])
    expect(await engine.revertResolvedConflict('nope')).toBe(false)
    engine.dispose()
  })
})
