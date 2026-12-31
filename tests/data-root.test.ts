import { describe, expect, it } from 'vitest'

import {
  backupDirOf,
  conflictsDirOf,
  diagnosticsDirOf,
  ensureDataRoot,
  isInsideDataRoot,
  legacyStoreDirOf,
  manifestPathOf,
  normalizeDataRoot,
  readManifest,
  rootOf,
  summarizeUsage,
  versionsDirOf,
} from '../src/platform/data-root'
import { MemoryPort } from './helpers/memory-port'

describe('normalizeDataRoot', () => {
  it('空值回默认容器，合法多级路径保留', () => {
    expect(normalizeDataRoot('')).toBe('bz-sync')
    expect(normalizeDataRoot('   ')).toBe('bz-sync')
    expect(normalizeDataRoot('bz-sync/')).toBe('bz-sync')
    expect(normalizeDataRoot('notes/bz-sync')).toBe('notes/bz-sync')
  })

  it('拒绝绝对路径 / 盘符 / 上跳 / 点目录 / 空段，回落默认容器', () => {
    for (const bad of ['/abs/path', '\\abs', 'C:/x', '../outside', 'a/../b', '.hidden', 'a/./b', 'a//b']) {
      expect(normalizeDataRoot(bad), bad).toBe('bz-sync')
    }
  })
})

describe('ensureDataRoot', () => {
  it('建好固定子目录并写 manifest；重复初始化不覆盖 createdAt', async () => {
    const port = new MemoryPort()
    const root = await ensureDataRoot(port, 'bz-sync', 1_700_000_000_000)
    expect(root).toBe('bz-sync')
    // 子目录口径固定（内存端口不落目录条目，真实适配器由 mkdir 建目录）
    expect(versionsDirOf(root)).toBe('bz-sync/versions')
    expect(conflictsDirOf(root)).toBe('bz-sync/conflicts')
    expect(backupDirOf(root)).toBe('bz-sync/backup')
    expect(diagnosticsDirOf(root)).toBe('bz-sync/diagnostics')
    const manifest = await readManifest(port, root)
    expect(manifest).toEqual({ schema: 1, plugin: 'bz-sync', createdAt: 1_700_000_000_000 })

    await ensureDataRoot(port, 'bz-sync', 1_800_000_000_000)
    const again = await readManifest(port, root)
    expect(again?.createdAt).toBe(1_700_000_000_000)
  })

  it('manifest 损坏或不属于本插件时按未初始化处理', async () => {
    const port = new MemoryPort({
      [manifestPathOf('bz-sync')]: '{broken json',
    })
    expect(await readManifest(port, 'bz-sync')).toBeNull()
    const port2 = new MemoryPort({
      [manifestPathOf('bz-sync')]: JSON.stringify({ schema: 1, plugin: 'other', createdAt: 1 }),
    })
    expect(await readManifest(port2, 'bz-sync')).toBeNull()
  })
})

describe('summarizeUsage', () => {
  it('按子目录统计份数与字节数并合计', async () => {
    const port = new MemoryPort({
      'bz-sync/versions/index.json': '{"a":1}',
      'bz-sync/versions/blobs/hash1': 'hello',
      'bz-sync/conflicts/index.json': '[]',
      'bz-sync/backup/old.zip': 'binary',
    })
    const usage = await summarizeUsage(port, 'bz-sync')
    expect(usage.root).toBe('bz-sync')
    const byDir = Object.fromEntries(usage.dirs.map((item) => [item.dir, item]))
    expect(byDir.versions?.files).toBe(2)
    expect(byDir.conflicts?.files).toBe(1)
    expect(byDir.backup?.files).toBe(1)
    expect(usage.total.files).toBe(4)
    expect(usage.total.bytes).toBeGreaterThan(0)
  })

  it('空容器全部按 0 计，不抛错', async () => {
    const usage = await summarizeUsage(new MemoryPort(), 'bz-sync')
    expect(usage.total).toEqual({ files: 0, bytes: 0 })
  })
})

describe('isInsideDataRoot', () => {
  it('识别根目录、子目录与库外路径', () => {
    expect(isInsideDataRoot('bz-sync', 'bz-sync')).toBe(true)
    expect(isInsideDataRoot('bz-sync/versions/index.json', 'bz-sync')).toBe(true)
    expect(isInsideDataRoot('notes/a.md', 'bz-sync')).toBe(false)
    expect(isInsideDataRoot('bz-sync-other/x', 'bz-sync')).toBe(false)
  })

  it('拒绝上跳与绝对路径伪装', () => {
    expect(isInsideDataRoot('bz-sync/../evil', 'bz-sync')).toBe(false)
    expect(isInsideDataRoot('/bz-sync/x', 'bz-sync')).toBe(false)
    expect(isInsideDataRoot('', 'bz-sync')).toBe(false)
  })
})

describe('legacyStoreDirOf', () => {
  it('拼出旧插件配置目录下的 .store 路径', () => {
    expect(legacyStoreDirOf('.obsidian')).toBe('.obsidian/plugins/bz-sync/.store')
  })

  it('rootOf 收敛空值与尾斜杠', () => {
    expect(rootOf('')).toBe('bz-sync')
    expect(rootOf('custom/')).toBe('custom')
  })
})
