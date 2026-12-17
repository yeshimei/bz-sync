import { describe, expect, it } from 'vitest'

import { PluginStore, UndoStore, VersionStore } from '../src/platform/storage'
import { MemoryPort } from './helpers/memory-port'

const dir = '.obsidian/plugins/bz-sync/.store'
const DAY = 24 * 60 * 60 * 1000

function entry(path: string, hash: string, at: number, size = 4, source: 'pull' | 'push' | 'merge' | 'snapshot' | 'delete' = 'pull') {
  return { path, hash, size, mtime: at, at, source }
}

describe('S8 VersionStore metadata and retention', () => {
  it('writes/reads optional peerId/peerName/batchId and loads old index without these fields', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const versions = new VersionStore(store, 20, 100 * 1024 * 1024, 0)
    await versions.record({
      ...entry('notes/a.md', 'h-new', 10),
      peerId: 'phone-1',
      peerName: 'Phone',
      batchId: 'batch-1',
    })
    const persisted = await store.readJson<Record<string, Array<Record<string, unknown>>>>('versions/index.json', {})
    expect(persisted['notes/a.md']?.[0]).toMatchObject({
      peerId: 'phone-1',
      peerName: 'Phone',
      batchId: 'batch-1',
      source: 'pull',
    })
    const reopened = new VersionStore(new PluginStore(port, dir), 20, 100 * 1024 * 1024, 0)
    await reopened.load()
    expect(reopened.list('notes/a.md')[0]).toMatchObject({
      hash: 'h-new',
      peerId: 'phone-1',
      peerName: 'Phone',
      batchId: 'batch-1',
    })

    // 旧索引没有可选字段、甚至 source 缺失/坏值：可读且坏值兜底，不崩
    const oldPort = new MemoryPort({
      [`${dir}/versions/index.json`]: JSON.stringify({
        'notes/old.md': [
          { hash: 'legacy', size: 5, mtime: 2, at: 3, source: 'pull' },
          { hash: 'bad', size: 'oops', mtime: 'bad', at: null, source: 'weird', peerId: 7, peerName: null, batchId: { x: 1 } },
          { path: 'notes/old.md', hash: '', size: 1, at: 1, source: 'pull' },
          'not-an-entry',
        ],
        'notes/garbage.md': 'not-an-array',
      }),
    })
    const old = new VersionStore(new PluginStore(oldPort, dir), 20, 100 * 1024 * 1024, 0)
    await old.load()
    const list = old.list('notes/old.md')
    expect(list).toHaveLength(2)
    expect(list.find((item) => item.hash === 'legacy')).toMatchObject({ path: 'notes/old.md', size: 5, at: 3, source: 'pull' })
    expect(list.find((item) => item.hash === 'legacy')?.peerId).toBeUndefined()
    expect(list.find((item) => item.hash === 'legacy')?.batchId).toBeUndefined()
    expect(list.find((item) => item.hash === 'bad')).toMatchObject({
      path: 'notes/old.md',
      size: 0,
      mtime: 0,
      at: 0,
      source: 'snapshot',
    })
    expect(list.find((item) => item.hash === 'bad')?.peerId).toBeUndefined()
    expect(old.list('notes/garbage.md')).toEqual([])
  })

  it('retains exactly 30-day-old entries and expires strictly older; 0 disables age expiry', async () => {
    let now = 100 * DAY
    const versions = new VersionStore(
      new PluginStore(new MemoryPort(), dir),
      20,
      100 * 1024 * 1024,
      30,
      () => now,
    )
    await versions.record(entry('a.md', 'old', now - 31 * DAY))
    await versions.record(entry('a.md', 'edge', now - 30 * DAY))
    await versions.record(entry('a.md', 'recent', now - 1 * DAY))
    expect(versions.list('a.md').map((item) => item.hash)).toEqual(['recent', 'edge'])
    now += 1
    expect(versions.list('a.md').map((item) => item.hash)).toEqual(['recent'])
    // 边界后重新写入不会复活已过期条目
    await versions.record(entry('b.md', 'fresh', now))
    expect(versions.hashes().sort()).toEqual(['fresh', 'recent'])

    const unlimited = new VersionStore(
      new PluginStore(new MemoryPort(), dir),
      20,
      100 * 1024 * 1024,
      0,
      () => now + 1000 * DAY,
    )
    await unlimited.record(entry('a.md', 'ancient', 1))
    expect(unlimited.list('a.md').map((item) => item.hash)).toEqual(['ancient'])
  })

  it('combines 20 per-path / 100MB quota with retention and keeps oldest-first eviction', async () => {
    let now = 200 * DAY
    const versions = new VersionStore(
      new PluginStore(new MemoryPort(), dir),
      3,
      100 * 1024 * 1024,
      30,
      () => now,
    )
    await versions.record(entry('p/a.md', 'a1', now - 20 * DAY))
    await versions.record(entry('p/b.md', 'b1', now - 10 * DAY))
    await versions.record(entry('p/b.md', 'b2', now - 5 * DAY))
    await versions.record(entry('p/a.md', 'a2', now - 2 * DAY))
    await versions.record(entry('p/a.md', 'a3', now - 1 * DAY))
    // perPath=3: a 保留 a1,a2,a3；b 保留 b1,b2
    expect(versions.list('p/a.md').map((item) => item.hash)).toEqual(['a3', 'a2', 'a1'])
    await versions.record(entry('p/a.md', 'a4', now))
    expect(versions.list('p/a.md').map((item) => item.hash)).toEqual(['a4', 'a3', 'a2'])
    // 过期淘汰与容量共同作用：a1 已被 perPath 淘汰；推进 20 天后 b1 恰好 30 天仍保留
    now += 20 * DAY
    expect(versions.hashes().sort()).toEqual(['a2', 'a3', 'a4', 'b1', 'b2'])
    now += 1
    expect(versions.hashes().sort()).toEqual(['a2', 'a3', 'a4', 'b2'])
    expect(versions.list('p/b.md').map((item) => item.hash)).toEqual(['b2'])

    const cap = new VersionStore(
      new PluginStore(new MemoryPort(), dir),
      20,
      8,
      0,
      () => now,
    )
    await cap.record(entry('x.md', 'x1', 1, 4))
    await cap.record(entry('y.md', 'y2', 2, 4))
    await cap.record(entry('z.md', 'z3', 3, 4))
    expect(cap.hashes().sort()).toEqual(['y2', 'z3'])

    // 单条超过总配额：保留最新一条，不清空历史
    const single = new VersionStore(
      new PluginStore(new MemoryPort(), dir),
      20,
      8,
      0,
      () => now,
    )
    await single.record(entry('huge.md', 'huge', 1, 100))
    expect(single.hashes()).toEqual(['huge'])
    expect(single.usage()).toEqual({ count: 1, bytes: 100 })

    // M1：超配额旧条目最旧 + 新小版本 → 淘汰旧大条目只留新小版本
    const hugeOld = new VersionStore(new PluginStore(new MemoryPort(), dir), 20, 8, 0)
    await hugeOld.record(entry('a.md', 'huge-old', 1, 100))
    await hugeOld.record(entry('b.md', 'small-new', 2, 4))
    expect(hugeOld.hashes()).toEqual(['small-new'])
    expect(hugeOld.usage()).toEqual({ count: 1, bytes: 4 })
    // 对称方向：小旧 + 大新 → 只留最新大条目（单条超配额保护）
    const hugeNew = new VersionStore(new PluginStore(new MemoryPort(), dir), 20, 8, 0)
    await hugeNew.record(entry('a.md', 'small-old', 1, 4))
    await hugeNew.record(entry('b.md', 'huge-new', 2, 100))
    expect(hugeNew.hashes()).toEqual(['huge-new'])
    // 多条超配额：依次淘汰直到只剩最后一条
    const manyHuge = new VersionStore(new PluginStore(new MemoryPort(), dir), 20, 8, 0)
    await manyHuge.record(entry('a.md', 'huge-1', 1, 100))
    await manyHuge.record(entry('b.md', 'huge-2', 2, 100))
    await manyHuge.record(entry('c.md', 'small-last', 3, 4))
    expect(manyHuge.hashes()).toEqual(['small-last'])
  })

  it('L3 pruned read path persists disk index before GC/reload so expired entries cannot revive', async () => {
    let now = 100 * DAY
    let days = 0
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const versions = new VersionStore(store, 20, 100 * 1024 * 1024, () => days, () => now)
    await versions.record({ ...entry('a.md', 'expired-hash', now - 40 * DAY), role: 'before' })
    days = 30
    // 读路径触发内存裁剪并异步落盘；flush 显式等待写入完成后才允许 GC 删除 blob
    expect(versions.hashes()).toEqual([])
    await versions.flush()
    // 之后即使改回 retention=0/时钟回拨，重新 load 也不复活已过期条目
    days = 0
    const reloaded = new VersionStore(new PluginStore(port, dir), 20, 100 * 1024 * 1024, () => days, () => now)
    await reloaded.load()
    expect(reloaded.list('a.md')).toEqual([])
    expect(await store.readJson('versions/index.json', null)).toEqual({})
  })

  it('R1: delayed async prune write is serialized before record and can never overwrite fresh index', async () => {
    let now = 100 * DAY
    let days = 0
    class DelayedIndexWritePort extends MemoryPort {
      delay = false
      private releaseWrite!: () => void
      private markStarted!: () => void
      readonly started: Promise<void>
      constructor() {
        super()
        this.started = new Promise<void>((resolve) => {
          this.markStarted = resolve
        })
      }
      release(): void {
        this.releaseWrite?.()
      }
      override async write(path: string, data: Uint8Array): Promise<void> {
        if (this.delay && path.includes('versions/index.json.tmp-')) {
          this.delay = false
          this.markStarted()
          await new Promise<void>((resolve) => {
            this.releaseWrite = resolve
          })
        }
        return await super.write(path, data)
      }
    }
    const port = new DelayedIndexWritePort()
    const store = new PluginStore(port, dir)
    const versions = new VersionStore(store, 20, 100 * 1024 * 1024, () => days, () => now)
    await versions.record(entry('a.md', 'expired-old', now - 40 * DAY))
    days = 30
    port.delay = true
    expect(versions.usage().count).toBe(0)
    await port.started
    // 旧裁剪异步写被延迟在 temp 写；此时 record 新条目
    const pending = versions.record(entry('b.md', 'fresh-hash', now))
    await new Promise((resolve) => setTimeout(resolve, 20))
    port.release()
    await pending
    const disk = await store.readJson<Record<string, Array<{ hash: string }>>>('versions/index.json', {})
    expect(disk['a.md']).toBeUndefined()
    expect(disk['b.md']?.[0]?.hash).toBe('fresh-hash')
    const reloaded = new VersionStore(new PluginStore(port, dir), 20, 100 * 1024 * 1024, () => days, () => now)
    await reloaded.load()
    expect(reloaded.list('b.md').map((item) => item.hash)).toEqual(['fresh-hash'])
  })

  it('R2: persist failure logs summary, keeps dirty; flush retries, throws while failing, then persists and prevents GC/alive-bad-index', async () => {
    let now = 100 * DAY
    let days = 0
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
    const port = new FailingIndexWritePort()
    const store = new PluginStore(port, dir)
    const logs: string[] = []
    const versions = new VersionStore(store, 20, 100 * 1024 * 1024, () => days, () => now, (message) => logs.push(message))
    await versions.record(entry('a.md', 'expired-old', now - 40 * DAY))
    days = 30
    port.failRemaining = 2
    expect(versions.usage().count).toBe(0)
    // 第一次后台写失败：日志摘要、不抛未处理、dirty 保留
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(logs.some((line) => line.includes('persist failed'))).toBe(true)
    expect(logs.join('\n')).not.toContain('disk full')
    // flush 重试再次失败必须向上抛；此时磁盘旧索引仍在、blob 不应被 GC 删除（由 engine 用例验证）
    await expect(versions.flush()).rejects.toThrow('disk full')
    expect(await store.readJson('versions/index.json', null)).not.toEqual({})
    // 第三次成功：dirty 重试落盘，retention=0 重新 load 不复活
    await versions.flush()
    expect(await store.readJson('versions/index.json', null)).toEqual({})
    days = 0
    const reloaded = new VersionStore(new PluginStore(port, dir), 20, 100 * 1024 * 1024, () => days, () => now)
    await reloaded.load()
    expect(reloaded.list('a.md')).toEqual([])
  })

  it('H1/M4 sanitize keeps optional role and UndoStore persists beforeExisted/groupId with deterministic order', async () => {
    const port = new MemoryPort({
      [`${dir}/versions/index.json`]: JSON.stringify({
        'a.md': [{ hash: 'h', path: 'a.md', size: 1, mtime: 1, at: 1, source: 'pull', role: 'after' }],
        'b.md': [{ hash: 'h2', path: 'b.md', size: 1, mtime: 1, at: 1, source: 'pull', role: 'weird' }],
      }),
    })
    const store = new PluginStore(port, dir)
    const versions = new VersionStore(store, 20, 100 * 1024 * 1024, 0)
    await versions.load()
    expect(versions.list('a.md')[0]?.role).toBe('after')
    expect(versions.list('b.md')[0]?.role).toBeUndefined()

    const undo = new UndoStore(store)
    await undo.push({ path: 'b.md', label: 'restore-version', before: new Uint8Array(), at: 100, groupId: 'g1', beforeExisted: false })
    await undo.push({ path: 'a.md', label: 'restore-version', before: new Uint8Array([1]), at: 100, groupId: 'g1', beforeExisted: true })
    await undo.push({ path: 'z.md', label: 'restore-version', before: new Uint8Array([2]), at: 100, groupId: 'g2' })
    const list = await undo.list()
    expect(list.map((item) => `${item.groupId}:${item.path}:${String(item.beforeExisted)}`)).toEqual([
      'g1:a.md:true',
      'g1:b.md:false',
      'g2:z.md:undefined',
    ])
  })

  it('usage counts only retained entries and follows settings changes via retention getter', async () => {
    let days = 0
    let now = 500 * DAY
    const versions = new VersionStore(
      new PluginStore(new MemoryPort(), dir),
      20,
      100 * 1024 * 1024,
      () => days,
      () => now,
    )
    await versions.record(entry('a.md', 'a-old', now - 40 * DAY, 10))
    await versions.record(entry('a.md', 'a-edge', now - 30 * DAY, 20))
    await versions.record(entry('b.md', 'b-new', now - DAY, 30))
    // 0 = 不限：40 天前的版本仍在
    expect(versions.usage()).toEqual({ count: 3, bytes: 60 })
    days = 30
    expect(versions.usage()).toEqual({ count: 2, bytes: 50 })
    expect(versions.list().map((item) => item.hash).sort()).toEqual(['a-edge', 'b-new'])
  })
})
