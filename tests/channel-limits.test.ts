import { describe, expect, it } from 'vitest'

import type { App } from 'obsidian'

import {
  DEFAULT_MAX_FILE_MB,
  MAX_FILE_LIMIT_MB,
  MAX_STORAGE_QUOTA_MB,
  defaultSettings,
  normalizeMaxFileMB,
  normalizeQuotaMB,
  normalizeSettings,
  normalizeStorages,
} from '../src/core/settings'
import { folderChoices, isHiddenFolder, normalizeFolderPath, vaultFolderPaths } from '../src/ui/modals/folder-pick'

const validStorage = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'dav1',
  name: 'DAV',
  kind: 'webdav',
  endpoint: 'https://dav.example.com/dav',
  username: 'u',
  password: 'p',
  ...over,
})

describe('分通道单文件上限与容量预算：设置归一', () => {
  it('默认：Legacy maxFileMB 与 hubMaxFileMB 都是 64；Hub 上限独立字段', () => {
    const s = defaultSettings('dev')
    expect(s.maxFileMB).toBe(DEFAULT_MAX_FILE_MB)
    expect(s.hubMaxFileMB).toBe(DEFAULT_MAX_FILE_MB)
    expect(DEFAULT_MAX_FILE_MB).toBe(64)
    expect(MAX_FILE_LIMIT_MB).toBe(64)
  })

  it('normalizeMaxFileMB：只收 1..64 的有限数，越界/坏值回落或封顶', () => {
    expect(normalizeMaxFileMB(10)).toBe(10)
    expect(normalizeMaxFileMB(64)).toBe(64)
    expect(normalizeMaxFileMB(512)).toBe(64)
    expect(normalizeMaxFileMB(0)).toBe(DEFAULT_MAX_FILE_MB)
    expect(normalizeMaxFileMB(-3)).toBe(DEFAULT_MAX_FILE_MB)
    expect(normalizeMaxFileMB('20')).toBe(DEFAULT_MAX_FILE_MB)
    expect(normalizeMaxFileMB(Number.NaN)).toBe(DEFAULT_MAX_FILE_MB)
    expect(normalizeMaxFileMB(undefined, 32)).toBe(32)
  })

  it('normalizeQuotaMB：正数→整数 MB（封顶 1TiB），0/空/坏值→undefined（不设限）', () => {
    expect(normalizeQuotaMB(3072)).toBe(3072)
    expect(normalizeQuotaMB(1.9)).toBe(1)
    expect(normalizeQuotaMB(0)).toBeUndefined()
    expect(normalizeQuotaMB(-5)).toBeUndefined()
    expect(normalizeQuotaMB('3')).toBeUndefined()
    expect(normalizeQuotaMB(undefined)).toBeUndefined()
    expect(normalizeQuotaMB(10 ** 12)).toBe(MAX_STORAGE_QUOTA_MB)
  })

  it('旧配置只有全局 maxFileMB 时：hubMaxFileMB 按它迁移并封顶 64；新字段优先', () => {
    expect(normalizeSettings({ maxFileMB: 20 }, 'd').hubMaxFileMB).toBe(20)
    expect(normalizeSettings({ maxFileMB: 200 }, 'd').hubMaxFileMB).toBe(64)
    expect(normalizeSettings({ maxFileMB: 200, hubMaxFileMB: 50 }, 'd').hubMaxFileMB).toBe(50)
    expect(normalizeSettings({ hubMaxFileMB: 'bad' as never }, 'd').hubMaxFileMB).toBe(64)
    expect(normalizeSettings({ hubMaxFileMB: 999 }, 'd').hubMaxFileMB).toBe(64)
  })

  it('normalizeStorages：每个存储独立的 maxFileMB / quotaMB / preflightAt', () => {
    const [a] = normalizeStorages([validStorage({ maxFileMB: 10, quotaMB: 3072, preflightAt: 1700000000000 })])
    expect(a?.maxFileMB).toBe(10)
    expect(a?.quotaMB).toBe(3072)
    expect(a?.preflightAt).toBe(1700000000000)

    const [b] = normalizeStorages([validStorage({ id: 'b', maxFileMB: 999, quotaMB: 0, preflightAt: -1 })])
    expect(b?.maxFileMB).toBe(64)
    expect(b?.quotaMB).toBeUndefined()
    expect(b?.preflightAt).toBeUndefined()

    const [c] = normalizeStorages([validStorage({ id: 'c' })])
    expect(c?.maxFileMB).toBe(64)
    expect(c?.quotaMB).toBeUndefined()
    expect(c?.preflightAt).toBeUndefined()
  })
})

describe('库内文件夹选择器纯逻辑', () => {
  const fakeApp = {
    vault: {
      getAllLoadedFiles: () => [
        { path: '', children: [] },
        { path: '.obsidian', children: [] },
        { path: '.trash', children: [] },
        { path: 'bz-sync', children: [] },
        { path: 'notes', children: [] },
        { path: 'notes/archive', children: [] },
        { path: 'notes/a.md' },
        { path: 'attachments/big', children: [] },
      ],
    },
  } as unknown as App

  it('列库内文件夹（只认文件夹），过滤隐藏目录，排序稳定', () => {
    expect(vaultFolderPaths(fakeApp)).toEqual(['.obsidian', '.trash', 'attachments/big', 'bz-sync', 'notes', 'notes/archive'])
    expect(folderChoices(fakeApp)).toEqual(['attachments/big', 'bz-sync', 'notes', 'notes/archive'])
  })

  it('隐藏目录判定 / 路径归一', () => {
    expect(isHiddenFolder('.obsidian')).toBe(true)
    expect(isHiddenFolder('a/.hidden/b')).toBe(true)
    expect(isHiddenFolder('notes/archive')).toBe(false)
    expect(isHiddenFolder('')).toBe(true)
    expect(normalizeFolderPath('\\notes/archive\\')).toBe('notes/archive')
    expect(normalizeFolderPath('/bz-sync/')).toBe('bz-sync')
  })

  it('必显项合并：当前值 / 已排除但已不存在的目录也会出现在选项里（可取消勾选）', () => {
    expect(folderChoices(fakeApp, ['ghost/old', '/notes/', 'bz-sync'])).toEqual([
      'attachments/big',
      'bz-sync',
      'ghost/old',
      'notes',
      'notes/archive',
    ])
  })

  it('替身没有 getAllLoadedFiles 时返回空列表，不抛错', () => {
    expect(vaultFolderPaths({ vault: {} } as unknown as App)).toEqual([])
  })
})
