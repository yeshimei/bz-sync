import { describe, expect, it } from 'vitest'

import type { VersionEntry } from '../src/core/types'
import { groupPeerSource, groupVersionEntries, planGroupRestore, versionPeerKey } from '../src/core/version-groups'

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

  it('H1 planGroupRestore picks one final state per path: after priority, latest at, deterministic same-at record order', () => {
    const one = (entries: VersionEntry[]): string[] => {
      const groups = groupVersionEntries(entries, () => undefined)
      return planGroupRestore(groups[0]!).map((item) => `${item.path}:${item.version.hash}`)
    }
    const base = { path: 'notes/a.md', peerId: 'phone', peerName: 'Phone', batchId: 'sync-1' }
    // role after 优先于时间更晚的 before（同 at 也成立）
    expect(one([
      version({ ...base, hash: 'old', at: 10, role: 'before' }),
      version({ ...base, hash: 'new', at: 10, role: 'after' }),
    ])).toEqual(['notes/a.md:new'])
    expect(one([
      version({ ...base, hash: 'new', at: 10, role: 'after' }),
      version({ ...base, hash: 'old', at: 20, role: 'before' }),
    ])).toEqual(['notes/a.md:new'])
    // 多个 after 取最新 at；at 相同按记录顺序后者（确定性，不依赖随机）
    expect(one([
      version({ ...base, hash: 'after-old', at: 10, role: 'after' }),
      version({ ...base, hash: 'after-new', at: 20, role: 'after' }),
    ])).toEqual(['notes/a.md:after-new'])
    expect(one([
      version({ ...base, hash: 'first-same-at', at: 10, role: 'after' }),
      version({ ...base, hash: 'second-same-at', at: 10, role: 'after' }),
    ])).toEqual(['notes/a.md:second-same-at'])
    // 旧数据无 role：最新 at 优先；同 at 取记录顺序后者；多路径每路径一项
    expect(one([
      version({ path: 'notes/a.md', hash: 'legacy-old', at: 10, peerId: 'phone', batchId: 'b' }),
      version({ path: 'notes/a.md', hash: 'legacy-new', at: 20, peerId: 'phone', batchId: 'b' }),
      version({ path: 'notes/b.md', hash: 'b-only', at: 15, peerId: 'phone', batchId: 'b' }),
    ]).sort()).toEqual(['notes/a.md:legacy-new', 'notes/b.md:b-only'])
    expect(one([
      version({ path: 'notes/a.md', hash: 'legacy-first', at: 20, peerId: 'phone', batchId: 'b' }),
      version({ path: 'notes/a.md', hash: 'legacy-second', at: 20, peerId: 'phone', batchId: 'b' }),
    ])).toEqual(['notes/a.md:legacy-second'])
  })

  it('L2 versionPeerKey distinguishes push/pull/merge/delete/snapshot wording', () => {
    expect(versionPeerKey('push')).toBe('versions.peer.to')
    expect(versionPeerKey('pull')).toBe('versions.peer.sync')
    expect(versionPeerKey('merge')).toBe('versions.peer.sync')
    expect(versionPeerKey('delete')).toBe('versions.peer.triggered')
    expect(versionPeerKey('snapshot')).toBe('versions.peer.from')
    // R3：组内 source 唯一沿用方向文案，混合来源（push+pull 同一批）返回 null 供组头用中性文案
    const mixed = groupVersionEntries([
      version({ path: 'a.md', hash: 'a', at: 2, peerId: 'phone', peerName: 'Phone', batchId: 'sync-mixed', source: 'push' }),
      version({ path: 'b.md', hash: 'b', at: 1, peerId: 'phone', peerName: 'Phone', batchId: 'sync-mixed', source: 'pull' }),
    ])
    expect(mixed[0]!.entries.map((entry) => entry.version.source)).toEqual(['push', 'pull'])
    expect(groupPeerSource(mixed[0]!.entries)).toBeNull()
    const unique = groupVersionEntries([
      version({ path: 'c.md', hash: 'c1', at: 2, peerId: 'phone', peerName: 'Phone', batchId: 'sync-unique', source: 'pull' }),
      version({ path: 'd.md', hash: 'd1', at: 1, peerId: 'phone', peerName: 'Phone', batchId: 'sync-unique', source: 'pull' }),
    ])
    expect(groupPeerSource(unique[0]!.entries)).toBe('pull')
    expect(groupPeerSource([])).toBeNull()
  })
})
