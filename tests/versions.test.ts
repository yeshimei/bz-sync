import { describe, expect, it } from 'vitest'

import { VersionStore, PluginStore } from '../src/platform/storage'
import { MemoryPort } from './helpers/memory-port'

describe('version store', () => {
  it('keeps the newest versions per path and exposes hashes for gc', async () => {
    const port = new MemoryPort({})
    const store = new PluginStore(port, '.store')
    const versions = new VersionStore(store, 3, 100 * 1024 * 1024, 0)
    await versions.load()

    for (let i = 0; i < 5; i += 1) {
      await versions.record({
        path: 'note.md',
        hash: `hash-${i}`,
        size: i,
        mtime: i,
        at: 1000 + i,
        source: 'pull',
      })
    }

    const list = versions.list('note.md')
    expect(list).toHaveLength(3)
    expect(list.map((item) => item.hash)).toEqual(['hash-4', 'hash-3', 'hash-2'])
    expect(versions.hashes().sort()).toEqual(['hash-2', 'hash-3', 'hash-4'])
  })

  it('does not duplicate the same consecutive hash', async () => {
    const versions = new VersionStore(new PluginStore(new MemoryPort({}), '.store'), 5, 100 * 1024 * 1024, 0)
    await versions.record({ path: 'a.md', hash: 'h1', size: 1, mtime: 1, at: 1, source: 'pull' })
    await versions.record({ path: 'a.md', hash: 'h1', size: 1, mtime: 2, at: 2, source: 'pull' })
    expect(versions.list('a.md')).toHaveLength(1)
  })
})
