import { describe, expect, it } from 'vitest'

import { PluginStore, VersionStore } from '../src/platform/storage'
import { MemoryPort } from './helpers/memory-port'

const dir = '.obsidian/plugins/bz-sync/.store'

function entry(path: string, hash: string, at: number, size = 4) {
  return { path, hash, size, mtime: at, at, source: 'pull' as const }
}

describe('version store', () => {
  it('caps versions per path and keeps the newest', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const versions = new VersionStore(store, 3, 100 * 1024 * 1024, 0)

    for (let i = 0; i < 5; i += 1) await versions.record(entry('a.md', `h${i}`, i))

    expect(versions.list('a.md').map((item) => item.hash)).toEqual(['h4', 'h3', 'h2'])
  })

  it('enforces a global byte quota across paths', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const versions = new VersionStore(store, 20, 8, 0)

    await versions.record(entry('a.md', 'a', 1))
    await versions.record(entry('b.md', 'b', 2))
    await versions.record(entry('c.md', 'c', 3))

    expect(versions.hashes()).toEqual(['b', 'c'])
  })

  it('always records a delete snapshot even when the hash is unchanged', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const versions = new VersionStore(store, 20, 100 * 1024 * 1024, 0)
    await versions.record(entry('a.md', 'same', 1))
    await versions.record({ ...entry('a.md', 'same', 2), source: 'delete' })

    expect(versions.list('a.md').map((item) => item.source)).toEqual(['delete', 'pull'])
  })

  it('writes the index atomically and can drop a path', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const versions = new VersionStore(store, 20, 100 * 1024 * 1024, 0)
    await versions.record(entry('a.md', 'a', 1))
    await versions.removePath('a.md')

    expect(await store.readJson('versions/index.json', null)).toEqual({})
    const leftovers = [...port.files.keys()].filter((path) => path.includes('.tmp-'))
    expect(leftovers).toEqual([])
  })
})
