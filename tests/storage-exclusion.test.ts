import { describe, expect, it } from 'vitest'
import { shouldIgnore } from '../src/core/path'
import { defaultSettings, normalizeSettings, normalizeStorages } from '../src/core/settings'
import { createSpace } from '../src/platform/storage-crypto'

describe('direct storage configuration and local state exclusion', () => {
  const space = createSpace().spaceCode
  const rawStorage = {
    kind: 'webdav',
    name: 'nas',
    endpoint: 'https://dav.example.com/remote.php/dav/files/me/',
    username: 'alice',
    password: 'super-secret-password',
    prefix: 'vault-a',
    autoSync: true,
    spaceCode: space,
  }

  it('never syncs plugin data.json (credentials/spaceCode) or storages.json local state', () => {
    expect(shouldIgnore('.obsidian/plugins/bz-sync/data.json', { configDir: '.obsidian' })).toBe(true)
    expect(shouldIgnore('.obsidian/plugins/bz-sync/storages.json', { configDir: '.obsidian' })).toBe(true)
    expect(shouldIgnore('custom-config/plugins/bz-sync/storages.json', { configDir: 'custom-config' })).toBe(true)
    expect(shouldIgnore('bz-sync/storages.json', { dataRoot: 'bz-sync' })).toBe(true)
    // Even outside plugin dir, local storages.json filename is treated as local state and skipped.
    expect(shouldIgnore('notes/storages.json', {})).toBe(true)
  })

  it('keeps WebDAV/S3 credentials in normalized settings (plugin data.json), never in excludeFolders or vault paths', () => {
    const storages = normalizeStorages([rawStorage], [])
    expect(storages).toHaveLength(1)
    expect(storages[0]!.password).toBe('super-secret-password')
    const settings = normalizeSettings({ ...defaultSettings(), storages }, 'dev', { storages: [] })
    expect(settings.storages?.[0]?.spaceCode).toBe(space)
    expect(settings.excludeFolders.join(',')).not.toContain('storages')
    // Re-normalizing with previous keeps password when blank and does not emit plaintext into exclude list
    const again = normalizeSettings({ ...settings, storages: [{ ...storages[0]!, password: '' }] }, 'dev', { storages: settings.storages })
    expect(again.storages?.[0]?.password).toBe('super-secret-password')
    expect(again.excludeFolders.some((f) => f.includes('password'))).toBe(false)
  })

  it('rejects reserved proto keys in storage config ids', () => {
    const list = normalizeStorages([{ ...rawStorage, id: '__proto__' }], [])
    for (const item of list) {
      expect(item.id).not.toBe('__proto__')
    }
  })
})
