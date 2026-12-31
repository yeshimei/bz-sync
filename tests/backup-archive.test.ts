import { describe, expect, it } from 'vitest'
import { strToU8, unzipSync, zipSync } from 'fflate'

import {
  createBackup,
  inspectBackup,
  listBackups,
  pruneBackups,
  restoreBackup,
  DEFAULT_BACKUP_KEEP,
} from '../src/platform/backup-archive'
import { backupDirOf } from '../src/platform/data-root'
import type { FilePort } from '../src/platform/file-port'
import { MemoryPort } from './helpers/memory-port'

function seedRoot(port: MemoryPort): void {
  port.set('bz-sync/versions/index.json', new TextEncoder().encode('{"a":[]}'))
  port.set('bz-sync/conflicts/index.json', new TextEncoder().encode('[]'))
  port.set('bz-sync/backup/old.zip', new TextEncoder().encode('stale'))
}

describe('createBackup', () => {
  it('打包数据根（不含 backup 自身）并带上 data.json，写身份清单', async () => {
    const port = new MemoryPort()
    seedRoot(port)
    const dataJson = new TextEncoder().encode('{"licenseKey":"BZS2…xxxx"}')
    const result = await createBackup(port, 'bz-sync', { dataJson, now: 1_700_000_000_000 })

    expect(result.files).toBe(2)
    expect(result.bytes).toBeGreaterThan(0)
    expect(result.path).toMatch(/^bz-sync\/backup\/bz-sync-\d{8}-\d{6}\.zip$/)

    const zip = unzipSync(await port.read(result.path))
    expect(zip['versions/index.json']).toEqual(new TextEncoder().encode('{"a":[]}'))
    expect(zip['conflicts/index.json']).toEqual(new TextEncoder().encode('[]'))
    // backup/ 自身不进包
    expect(Object.keys(zip)).not.toContain('backup/old.zip')
    expect(zip['data.json']).toEqual(dataJson)
    const manifest = JSON.parse(new TextDecoder().decode(zip['bz-backup.json']!))
    expect(manifest).toMatchObject({ app: 'bz-sync', version: 1, files: 2 })
  })

  it('同一秒内重复备份加序号，不覆盖上一份', async () => {
    const port = new MemoryPort()
    seedRoot(port)
    const first = await createBackup(port, 'bz-sync', { now: 1_700_000_000_000 })
    const second = await createBackup(port, 'bz-sync', { now: 1_700_000_000_000 })
    expect(second.path).toContain('-2.zip')
    expect(first.path).not.toBe(second.path)
  })
})

describe('pruneBackups / listBackups', () => {
  it('超出保留份数只删本插件旧包，新的在前', async () => {
    const port = new MemoryPort()
    const dir = backupDirOf('bz-sync')
    for (let i = 1; i <= 25; i += 1) {
      const stamp = `20260101-${String(100_000 + i)}`
      port.set(`${dir}/bz-sync-${stamp}.zip`, new TextEncoder().encode('x'))
    }
    await pruneBackups(port, dir, DEFAULT_BACKUP_KEEP)
    const list = await listBackups(port, 'bz-sync')
    expect(list).toHaveLength(DEFAULT_BACKUP_KEEP)
    // 最新的一份保留（序号最大）
    expect(list[0]?.stamp).toBe('20260101-100025')
  })

  it('用户放进备份目录的其它文件不动', async () => {
    const port = new MemoryPort()
    const dir = backupDirOf('bz-sync')
    port.set(`${dir}/bz-sync-20260101-000001.zip`, new TextEncoder().encode('x'))
    port.set(`${dir}/note.txt`, new TextEncoder().encode('用户自留'))
    await pruneBackups(port, dir, 1)
    expect(await port.exists(`${dir}/note.txt`)).toBe(true)
  })
})

describe('inspectBackup', () => {
  it('认本插件包并返回文件数；损坏/外来包返回 null', async () => {
    const port = new MemoryPort()
    seedRoot(port)
    const result = await createBackup(port, 'bz-sync')
    const info = inspectBackup(await port.read(result.path))
    expect(info).toMatchObject({ app: 'bz-sync', version: 1, files: 2 })
    expect(inspectBackup(new Uint8Array([1, 2, 3]))).toBeNull()
  })
})

describe('restoreBackup', () => {
  it('替换恢复：写回包里文件、清掉包里没有的旧文件、交还 data.json', async () => {
    const port = new MemoryPort()
    seedRoot(port)
    const dataJson = new TextEncoder().encode('{"licenseKey":"BZS2…xxxx"}')
    const created = await createBackup(port, 'bz-sync', { dataJson })

    // 恢复前数据根里多出一份旧文件（包里没有）
    port.set('bz-sync/versions/old-snapshot.json', new TextEncoder().encode('stale'))
    let restoredData: Uint8Array | null = null
    const restored = await restoreBackup(port, 'bz-sync', await port.read(created.path), {
      onDataJson: async (bytes) => {
        restoredData = bytes
      },
    })
    expect(restored.files).toBe(2)
    expect(restored.restoredDataJson).toBe(true)
    expect(restoredData).toEqual(dataJson)
    // 包里没有的旧文件已清掉
    expect(await port.exists('bz-sync/versions/old-snapshot.json')).toBe(false)
  })

  it('拒绝包里的上跳路径，不写到库外', async () => {
    const evil = zipSync({
      'bz-backup.json': strToU8(JSON.stringify({ app: 'bz-sync', version: 1, files: 1 })),
      '../evil.md': strToU8('evil'),
      'versions/index.json': strToU8('{"a":[]}'),
    })
    const port = new MemoryPort()
    seedRoot(port)
    const restored = await restoreBackup(port, 'bz-sync', new Uint8Array(evil))
    expect(restored.files).toBe(1)
    expect(await port.exists('evil.md')).toBe(false)
    expect(await port.exists('../evil.md')).toBe(false)
  })

  it('坏 zip / 外来包 / 版本不符都抛错，不落任何文件', async () => {
    const port = new MemoryPort()
    seedRoot(port)
    await expect(restoreBackup(port, 'bz-sync', new Uint8Array([9, 9, 9]))).rejects.toThrow()

    const foreign = zipSync({
      'bz-backup.json': strToU8(JSON.stringify({ app: 'other', version: 1 })),
      'x': strToU8('y'),
    })
    await expect(restoreBackup(port, 'bz-sync', new Uint8Array(foreign))).rejects.toThrow('不是 bz sync')

    const badVersion = zipSync({
      'bz-backup.json': strToU8(JSON.stringify({ app: 'bz-sync', version: 99 })),
      'x': strToU8('y'),
    })
    await expect(restoreBackup(port, 'bz-sync', new Uint8Array(badVersion))).rejects.toThrow('版本不支持')
  })

  it('空包拒绝恢复', async () => {
    const empty = zipSync({
      'bz-backup.json': strToU8(JSON.stringify({ app: 'bz-sync', version: 1, files: 0 })),
    })
    const port: FilePort = new MemoryPort()
    await expect(restoreBackup(port, 'bz-sync', new Uint8Array(empty))).rejects.toThrow('空')
  })
})
