import { describe, expect, it } from 'vitest'

import type { VersionEntry } from '../src/core/types'
import { groupVersionEntries } from '../src/core/version-groups'

function version(overrides: Partial<VersionEntry> & { hash: string }): VersionEntry {
  return {
    path: 'notes/a.md',
    size: 3,
    mtime: 1,
    at: 1,
    source: 'pull',
    ...overrides,
  }
}

describe('S8 restore center grouping', () => {
  it('groups same device + batch across paths and sorts newest first', () => {
    const groups = groupVersionEntries([
      version({ path: 'notes/a.md', hash: 'a1', at: 100, peerId: 'phone', peerName: 'Phone', batchId: 'sync-1' }),
      version({ path: 'notes/b.md', hash: 'b1', at: 90, peerId: 'phone', peerName: 'Phone', batchId: 'sync-1' }),
      version({ path: 'notes/a.md', hash: 'a2', at: 80, peerId: 'phone', batchId: 'sync-2' }),
      version({ path: 'local.md', hash: 'l1', at: 70, batchId: 'restore-1' }),
    ], (peerId) => (peerId === 'phone' ? 'Phone From Settings' : undefined))
    expect(groups).toHaveLength(3)
    expect(groups[0]).toMatchObject({ isLocal: false, peerId: 'phone', peerName: 'Phone', batchId: 'sync-1', legacy: false })
    expect(groups[0]!.entries.map((item) => `${item.path}:${item.version.hash}`)).toEqual(['notes/a.md:a1', 'notes/b.md:b1'])
    expect(groups[1]).toMatchObject({ isLocal: false, peerId: 'phone', peerName: 'Phone From Settings', batchId: 'sync-2' })
    expect(groups[2]).toMatchObject({ isLocal: true, batchId: 'restore-1' })
  })

  it('falls back legacy entries without peer/batch to local per-entry groups', () => {
    const groups = groupVersionEntries([
      version({ path: 'notes/a.md', hash: 'legacy-1', at: 10 }),
      version({ path: 'notes/a.md', hash: 'legacy-2', at: 20 }),
    ])
    expect(groups).toHaveLength(2)
    expect(groups.every((group) => group.legacy && group.isLocal && group.batchId === undefined)).toBe(true)
    expect(groups[0]!.key).not.toBe(groups[1]!.key)
    // 只有 peerName 的旧数据也能显示来源，不误当本机
    const named = groupVersionEntries([version({ path: 'x.md', hash: 'n1', at: 30, peerName: 'Old Phone' })])
    expect(named[0]).toMatchObject({ isLocal: false, peerName: 'Old Phone', legacy: true })
  })
})
