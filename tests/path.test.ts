import { describe, expect, it } from 'vitest'

import { normalizeVaultPath, shouldIgnore } from '../src/core/path'

describe('path rules', () => {
  it('normalizes slashes and rejects escapes', () => {
    expect(normalizeVaultPath('\\a\\b\\c.md')).toBe('a/b/c.md')
    expect(normalizeVaultPath('a/../b.md')).toBe('')
  })

  it('ignores config, trash, sync metadata and junk', () => {
    expect(shouldIgnore('.obsidian/plugins/x/data.json', { configDir: '.obsidian' })).toBe(true)
    expect(shouldIgnore('配置/plugins/x/data.json', { configDir: '配置' })).toBe(true)
    expect(shouldIgnore('.trash/a.md')).toBe(true)
    expect(shouldIgnore('.stfolder')).toBe(true)
    expect(shouldIgnore('node_modules/a/b.js')).toBe(true)
    expect(shouldIgnore('notes/a.sync-conflict-20260101-000000-ABC.md')).toBe(true)
    expect(shouldIgnore('notes/Thumbs.db')).toBe(true)
    expect(shouldIgnore('notes/~$temp.docx')).toBe(true)
    expect(shouldIgnore('notes/.hidden.md')).toBe(true)
  })

  it('keeps ordinary notes and attachments', () => {
    expect(shouldIgnore('日记/2026-12-04.md')).toBe(false)
    expect(shouldIgnore('附件/图.png')).toBe(false)
    expect(shouldIgnore('a/b.txt')).toBe(false)
  })

  it('honors user excludes and data paths', () => {
    expect(shouldIgnore('大文件/视频.mp4', { excludeFolders: ['大文件'] })).toBe(true)
    expect(shouldIgnore('bz-bill/txns/2026-01.jsonl', { dataPaths: new Set(['bz-bill/txns/2026-01.jsonl']) })).toBe(true)
  })
})
