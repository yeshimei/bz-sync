import { describe, expect, it } from 'vitest'

import { migrateLegacyStore, migrateLegacyStoreIfNeeded } from '../src/platform/store-migration'
import { legacyStoreDirOf } from '../src/platform/data-root'
import type { FileEntry, FilePort } from '../src/platform/file-port'
import { MemoryPort } from './helpers/memory-port'

const LEGACY = '.obsidian/plugins/bz-sync/.store'

function seedLegacy(port: MemoryPort): void {
  port.set(`${LEGACY}/state.json`, new TextEncoder().encode('{"deviceId":"d1"}'))
  port.set(`${LEGACY}/versions/index.json`, new TextEncoder().encode('{"a":[]}'))
  port.set(`${LEGACY}/blobs/hash1`, new TextEncoder().encode('hello blob'))
  port.set(`${LEGACY}/undo/abc.json`, new TextEncoder().encode('{"at":1}'))
}

describe('migrateLegacyStore', () => {
  it('没有旧目录时记 missingLegacy，不建容器内容', async () => {
    const port = new MemoryPort()
    const result = await migrateLegacyStore(port, LEGACY, 'bz-sync')
    expect(result).toEqual({ moved: 0, alreadyMigrated: false, missingLegacy: true })
  })

  it('旧 .store 整树拷进数据根、校验通过后删旧并落标记，幂等可重试', async () => {
    const port = new MemoryPort()
    seedLegacy(port)

    const first = await migrateLegacyStore(port, LEGACY, 'bz-sync', 1_700_000_000_000)
    expect(first.moved).toBe(4)
    expect(await port.read(`${'bz-sync'}/state.json`)).toEqual(new TextEncoder().encode('{"deviceId":"d1"}'))
    expect(await port.exists(`${'bz-sync'}/versions/index.json`)).toBe(true)
    expect(await port.exists(`${'bz-sync'}/blobs/hash1`)).toBe(true)
    // 旧文件已清掉
    expect(await port.exists(`${LEGACY}/state.json`)).toBe(false)

    // 二次启动：有标记直接跳过，不会再搬
    const second = await migrateLegacyStore(port, LEGACY, 'bz-sync')
    expect(second).toEqual({ moved: 0, alreadyMigrated: true, missingLegacy: false })
  })

  it('上次中断留下半份副本时，重试补齐并覆盖同名旧文件', async () => {
    const port = new MemoryPort()
    seedLegacy(port)
    // 目标已有半截旧副本（旧内容），重试应覆盖
    port.set('bz-sync/state.json', new TextEncoder().encode('{"stale":true}'))

    const result = await migrateLegacyStore(port, LEGACY, 'bz-sync')
    expect(result.moved).toBe(4)
    expect(new TextDecoder().decode(await port.read('bz-sync/state.json'))).toBe('{"deviceId":"d1"}')
    expect(await port.exists(`${LEGACY}/versions/index.json`)).toBe(false)
  })

  it('复制校验失败时中断并保留旧数据，目标半截副本留待重试', async () => {
    const memory = new MemoryPort()
    seedLegacy(memory)
    // 写第二份文件时抛错，模拟磁盘写失败
    const failing: FilePort = {
      list: () => memory.list(),
      listDir: (dir) => memory.listDir(dir),
      read: (p) => memory.read(p),
      async write(path: string, data: Uint8Array): Promise<void> {
        if (path.endsWith('versions/index.json')) throw new Error('disk full')
        await memory.write(path, data)
      },
      remove: (p) => memory.remove(p),
      exists: (p) => memory.exists(p),
      mkdir: () => memory.mkdir(),
      stat: (p) => memory.stat(p),
      rename: (f, t) => memory.rename(f, t),
    }

    await expect(migrateLegacyStore(failing, LEGACY, 'bz-sync')).rejects.toThrow()
    // 旧目录原样保留
    expect(await memory.exists(`${LEGACY}/state.json`)).toBe(true)
    expect(await memory.exists(`${LEGACY}/versions/index.json`)).toBe(true)
    // 已写过去的半截副本还在，下次重试覆盖
    expect(await memory.exists('bz-sync/state.json')).toBe(true)
  })

  it('读回校验不一致时抛错并保留旧数据', async () => {
    const memory = new MemoryPort()
    seedLegacy(memory)
    // 写成功，但读回目标时返回被污染的字节（模拟写入后被改坏）
    const corruptRead: FilePort = {
      list: () => memory.list(),
      listDir: (dir) => memory.listDir(dir),
      async read(path: string): Promise<Uint8Array> {
        if (path.startsWith('bz-sync/')) {
          const source = await memory.read(path)
          const tainted = source.slice()
          if (tainted.length > 0) tainted[0] = (tainted[0] ?? 0) ^ 0xff
          return tainted
        }
        return memory.read(path)
      },
      write: (p, d) => memory.write(p, d),
      remove: (p) => memory.remove(p),
      exists: (p) => memory.exists(p),
      mkdir: () => memory.mkdir(),
      stat: (p) => memory.stat(p),
      rename: (f, t) => memory.rename(f, t),
    }

    await expect(migrateLegacyStore(corruptRead, LEGACY, 'bz-sync')).rejects.toThrow('迁移校验失败')
    expect(await memory.exists(`${LEGACY}/state.json`)).toBe(true)
    expect(await memory.exists(`${LEGACY}/blobs/hash1`)).toBe(true)
  })

  it('按 configDir 拼旧目录并走同一套迁移', async () => {
    const port = new MemoryPort()
    seedLegacy(port)
    const result = await migrateLegacyStoreIfNeeded(port, '.obsidian', 'bz-sync')
    expect(result.moved).toBe(4)
    expect(legacyStoreDirOf('.obsidian')).toBe(LEGACY)
  })
})

/** 兜底：listFilesUnder 对没有 listDir 的端口也能工作（文件清单来自 list()） */
describe('listFilesUnder 兜底', () => {
  it('端口只实现 list() 时迁移照样枚举旧文件', async () => {
    const memory = new MemoryPort()
    seedLegacy(memory)
    const plain: FilePort = {
      list: (): Promise<FileEntry[]> => memory.list(),
      read: (p) => memory.read(p),
      write: (p, d) => memory.write(p, d),
      remove: (p) => memory.remove(p),
      exists: (p) => memory.exists(p),
      mkdir: () => memory.mkdir(),
      stat: (p) => memory.stat(p),
      rename: (f, t) => memory.rename(f, t),
    }
    const result = await migrateLegacyStore(plain, LEGACY, 'bz-sync')
    expect(result.moved).toBe(4)
  })
})
