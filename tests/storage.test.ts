import { describe, expect, it } from 'vitest'

import { BlobStore, ConflictStore, PluginStore, UndoStore } from '../src/platform/storage'
import { MemoryPort } from './helpers/memory-port'

const dir = '.obsidian/plugins/bz-sync/.store'

describe('plugin store', () => {
  it('lists its own dot-directory content (undo / blobs / trash)', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const blobs = new BlobStore(store)
    const undo = new UndoStore(store)
    await blobs.putText('abc', 'hello')
    await undo.push({ path: 'note.md', label: 'test', before: new TextEncoder().encode('old') })

    expect(await store.list('blobs')).toContain('blobs/abc')
    expect(await store.list('undo')).toEqual([expect.stringMatching(/^undo\/.+\.json$/)])
    expect(await undo.list()).toHaveLength(1)
  })

  it('gc removes blobs no baseline references', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const blobs = new BlobStore(store)
    await blobs.putText('keep', 'a')
    await blobs.putText('drop', 'b')
    const removed = await blobs.gc(new Set(['keep']))
    expect(removed).toBe(1)
    expect(await blobs.has('keep')).toBe(true)
    expect(await blobs.has('drop')).toBe(false)
  })

  it('collapses duplicate open conflicts from older polling runs', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const base = { kind: 'file' as const, path: 'a.md', label: 'a.md', reason: 'both-modified' as const, peerId: 'p1', peerName: 'P', localHash: 'l', remoteHash: 'r', baseHash: 'b', fields: [] }
    await store.writeJson('conflicts/index.json', [
      { ...base, id: '1', createdAt: 1, status: 'open' },
      { ...base, id: '2', createdAt: 2, status: 'open' },
      { ...base, id: '3', createdAt: 3, status: 'resolved' },
    ])
    const conflicts = new ConflictStore(store)
    await conflicts.load()
    expect(conflicts.openCount()).toBe(1)
    expect(conflicts.list()).toHaveLength(2)
  })
})
