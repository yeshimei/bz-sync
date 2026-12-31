import { describe, expect, it } from 'vitest'

import {
  cutoffOf,
  expiredItems,
  isExpired,
  pruneConflicts,
  pruneToCount,
  pruneTrash,
  pruneUndoSnapshots,
  runRetention,
} from '../src/platform/retention'
import type { FilePort } from '../src/platform/file-port'
import { MemoryPort } from './helpers/memory-port'

const NOW = 1_700_000_000_000
const DAY = 24 * 60 * 60 * 1000

describe('纯选择逻辑', () => {
  it('cutoffOf：0/负数/坏值=不限；正数按天数算截止点', () => {
    expect(cutoffOf(NOW, 0)).toBe(0)
    expect(cutoffOf(NOW, -5)).toBe(0)
    expect(cutoffOf(NOW, 30)).toBe(NOW - 30 * DAY)
  })

  it('isExpired：边界点保留，更老才淘汰', () => {
    const cutoff = NOW - 30 * DAY
    expect(isExpired(cutoff, cutoff)).toBe(false)
    expect(isExpired(cutoff - 1, cutoff)).toBe(true)
    expect(isExpired(cutoff + 1, cutoff)).toBe(false)
    expect(isExpired(NOW, 0)).toBe(false)
  })

  it('expiredItems 按时间挑过期；pruneToCount 只留最新 N 条', () => {
    const items = [
      { id: 'a', at: NOW - 10 * DAY },
      { id: 'b', at: NOW - 40 * DAY },
      { id: 'c', at: NOW - 5 * DAY },
    ]
    const cutoff = NOW - 30 * DAY
    expect(expiredItems(items, (item) => item.at, cutoff).map((item) => item.id)).toEqual(['b'])
    expect(pruneToCount(items, (item) => item.at, 2).map((item) => item.id)).toEqual(['c', 'a'])
    expect(pruneToCount(items, (item) => item.at, 0)).toHaveLength(3)
  })
})

describe('pruneConflicts', () => {
  it('超过天数的冲突条目连同暂存二进制一起删，近期保留', async () => {
    const port = new MemoryPort()
    const index = [
      { id: 'old1', createdAt: NOW - 40 * DAY, status: 'open' },
      { id: 'new1', createdAt: NOW - 5 * DAY, status: 'open' },
    ]
    port.set('bz-sync/conflicts/index.json', new TextEncoder().encode(JSON.stringify(index)))
    port.set('bz-sync/conflicts/old1/base', new TextEncoder().encode('old'))
    port.set('bz-sync/conflicts/new1/local', new TextEncoder().encode('new'))

    const removed = await pruneConflicts(port, 'bz-sync/conflicts', 30, NOW)
    expect(removed).toBe(1)
    const kept = JSON.parse(new TextDecoder().decode(await port.read('bz-sync/conflicts/index.json')))
    expect(kept.map((item: { id: string }) => item.id)).toEqual(['new1'])
    expect(await port.exists('bz-sync/conflicts/old1/base')).toBe(false)
    expect(await port.exists('bz-sync/conflicts/new1/local')).toBe(true)
  })

  it('天数 0 = 不限，一条不删', async () => {
    const port = new MemoryPort()
    port.set(
      'bz-sync/conflicts/index.json',
      new TextEncoder().encode(JSON.stringify([{ id: 'old1', createdAt: NOW - 400 * DAY }])),
    )
    expect(await pruneConflicts(port, 'bz-sync/conflicts', 0, NOW)).toBe(0)
    expect(await port.exists('bz-sync/conflicts/index.json')).toBe(true)
  })

  it('索引读坏不抹原文件', async () => {
    const port = new MemoryPort()
    port.set('bz-sync/conflicts/index.json', new TextEncoder().encode('{broken'))
    expect(await pruneConflicts(port, 'bz-sync/conflicts', 30, NOW)).toBe(0)
  })
})

describe('pruneUndoSnapshots', () => {
  it('过期快照整份删，近期保留', async () => {
    const port = new MemoryPort()
    port.set('bz-sync/recovery/old.json', new TextEncoder().encode(JSON.stringify({ id: 'old', at: NOW - 40 * DAY })))
    port.set('bz-sync/recovery/new.json', new TextEncoder().encode(JSON.stringify({ id: 'new', at: NOW - 2 * DAY })))
    const removed = await pruneUndoSnapshots(port, 'bz-sync/recovery', 30, NOW)
    expect(removed).toBe(1)
    expect(await port.exists('bz-sync/recovery/old.json')).toBe(false)
    expect(await port.exists('bz-sync/recovery/new.json')).toBe(true)
  })
})

describe('pruneTrash', () => {
  it('按 mtime 淘汰过期回收站副本；不限天数不动', async () => {
    const port = new MemoryPort()
    port.set('bz-sync/trash/2026/a.md', new TextEncoder().encode('a'))
    // now 推到 40 天后，30 天窗口内的旧副本算过期
    expect(await pruneTrash(port, 'bz-sync/trash', 30, NOW + 40 * DAY)).toBe(1)
    expect(await port.exists('bz-sync/trash/2026/a.md')).toBe(false)

    const fresh = new MemoryPort()
    fresh.set('bz-sync/trash/2026/b.md', new TextEncoder().encode('b'))
    expect(await pruneTrash(fresh, 'bz-sync/trash', 0, NOW)).toBe(0)
  })
})

describe('runRetention', () => {
  it('一趟跑完冲突 / 快照 / 回收站，单项失败不阻断其余', async () => {
    const port = new MemoryPort()
    port.set(
      'bz-sync/conflicts/index.json',
      new TextEncoder().encode(JSON.stringify([{ id: 'old1', createdAt: NOW - 40 * DAY }])),
    )
    const result = await runRetention(
      port,
      'bz-sync',
      {
        versionRetentionDays: 30,
        versionRetentionCount: 100,
        conflictRetentionDays: 30,
        trashRetentionDays: 30,
        backupKeep: 20,
      },
      NOW,
    )
    expect(result.conflicts).toBe(1)
    expect(result.undo).toBe(0)
    expect(result.trash).toBe(0)
  })

  it('端口读失败时各项回落 0，不抛错', async () => {
    const broken: FilePort = {
      list: async () => [],
      read: async () => {
        throw new Error('io')
      },
      write: async () => undefined,
      remove: async () => undefined,
      exists: async () => false,
      mkdir: async () => undefined,
      stat: async () => null,
      rename: async () => undefined,
    }
    const result = await runRetention(
      broken,
      'bz-sync',
      { versionRetentionDays: 30, versionRetentionCount: 100, conflictRetentionDays: 30, trashRetentionDays: 30, backupKeep: 20 },
      NOW,
    )
    expect(result).toEqual({ conflicts: 0, undo: 0, trash: 0 })
  })
})
