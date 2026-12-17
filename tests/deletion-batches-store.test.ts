import { describe, expect, it } from 'vitest'

import { DeletionBatchStore, PluginStore } from '../src/platform/storage'
import { MemoryPort } from './helpers/memory-port'

const dir = '.obsidian/plugins/bz-sync/.store'
const indexPath = `${dir}/deletion-batches/index.json`

describe('R7 DeletionBatchStore validation / corruption / peer cleanup', () => {
  it('loads compatible old records, drops invalid batches/files field-by-field, and logs drops', async () => {
    const raw = [
      // 旧格式：缺 peerName/count/total/percent，仍可读并补默认值
      { id: 'old', direction: 'remote', peerId: 'peer-1', createdAt: 10, files: [{ path: 'notes/a.md', hash: 'h1' }] },
      { id: 'valid', direction: 'remote', peerId: 'peer-1', peerName: 'Phone', createdAt: 20, count: 2, total: 3, percent: 67, files: [
        { path: 'notes/x.md', hash: 'hx' },
        { path: 123, hash: 'bad-path' },
        { path: 'notes/y.md', hash: 456 },
        { path: '', hash: 'empty' },
      ] },
      { id: 'bad-direction', direction: 'sideways', peerId: 'p', files: [{ path: 'z.md', hash: 'h' }] },
      { id: '', direction: 'local', files: [{ path: 'z.md', hash: 'h' }] },
      { id: 'bad-peer', direction: 'remote', peerId: 7, files: [{ path: 'z.md', hash: 'h' }] },
      { id: 'bad-name', direction: 'remote', peerId: 'p', peerName: [], files: [{ path: 'z.md', hash: 'h' }] },
      { id: 'bad-created', direction: 'local', createdAt: 'yesterday', files: [{ path: 'z.md', hash: 'h' }] },
      { id: 'bad-files', direction: 'local', files: 'nope' },
      { id: 'all-bad-files', direction: 'local', files: [{ path: 1, hash: 'h' }] },
      { id: 'bad-count', direction: 'local', files: [{ path: 'z.md', hash: 'h' }], count: '2' },
      { id: 'bad-total', direction: 'local', files: [{ path: 'z.md', hash: 'h' }], total: -1 },
      { id: 'bad-percent', direction: 'local', files: [{ path: 'z.md', hash: 'h' }], percent: 101 },
      'not-an-object',
      null,
    ]
    const port = new MemoryPort({ [indexPath]: JSON.stringify(raw) })
    const logs: string[] = []
    const batches = new DeletionBatchStore(new PluginStore(port, dir), (message) => logs.push(message))
    await batches.load()
    const list = batches.list()
    expect(list.map((batch) => batch.id).sort()).toEqual(['old', 'valid'])
    const old = batches.find('old')!
    expect(old).toMatchObject({
      direction: 'remote',
      peerId: 'peer-1',
      peerName: '',
      createdAt: 10,
      count: 1,
      total: 1,
      percent: 0,
      files: [{ path: 'notes/a.md', hash: 'h1' }],
    })
    const valid = batches.find('valid')!
    expect(valid.peerName).toBe('Phone')
    expect(valid.files).toEqual([{ path: 'notes/x.md', hash: 'hx' }])
    expect(logs.length).toBeGreaterThanOrEqual(10)
    expect(logs.some((line) => line.includes('dropped invalid file'))).toBe(true)
    expect(logs.some((line) => line.includes('bad-count'))).toBe(true)
    // 清洗后的索引可重新加载，且含保留的字段
    const reopened = new DeletionBatchStore(new PluginStore(port, dir))
    await reopened.load()
    expect(reopened.list().map((batch) => batch.id).sort()).toEqual(['old', 'valid'])
    // 坏条目清洗前保留了一份备份
    expect([...port.files.keys()].some((path) => path.includes('deletion-batches/index.invalid-'))).toBe(true)
  })

  it('does not silently wipe corrupt JSON: logs, preserves original and writes a recoverable backup', async () => {
    const corrupt = '{"broken": [1, 2,'
    const port = new MemoryPort({ [indexPath]: corrupt })
    const logs: string[] = []
    const store = new PluginStore(port, dir)
    const batches = new DeletionBatchStore(store, (message) => logs.push(message))
    await batches.load()
    expect(batches.list()).toEqual([])
    expect(logs.some((line) => line.toLowerCase().includes('corrupt'))).toBe(true)
    // 原文件未被静默清空（仍保留损坏内容，直到后续 save 才覆盖）
    expect(port.text(indexPath)).toBe(corrupt)
    const backupPath = [...port.files.keys()].find((path) => path.includes('deletion-batches/index.corrupt-'))
    expect(backupPath).toBeTruthy()
    expect(port.text(backupPath!)).toBe(corrupt)
    // 之后写入新批次不会丢掉损坏备份
    await batches.add({
      id: 'fresh',
      direction: 'remote',
      peerId: 'peer-1',
      peerName: 'Phone',
      createdAt: 1,
      files: [{ path: 'notes/a.md', hash: 'h' }],
      count: 1,
      total: 1,
      percent: 100,
    })
    expect(port.text(backupPath!)).toBe(corrupt)
    expect(batches.find('fresh')).toBeTruthy()
  })

  it('removes only remote batches for a forgotten peer and persists the rest', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, dir)
    const batches = new DeletionBatchStore(store)
    const batch = (id: string, direction: 'remote' | 'local', peerId: string) => ({
      id,
      direction,
      peerId,
      peerName: peerId,
      createdAt: 1,
      files: [{ path: `${id}.md`, hash: 'h' }],
      count: 1,
      total: 1,
      percent: 100,
    })
    await batches.add(batch('remote-a', 'remote', 'peer-a'))
    await batches.add(batch('remote-b', 'remote', 'peer-b'))
    await batches.add(batch('local-a', 'local', ''))
    expect(await batches.removeRemoteForPeer('peer-a')).toBe(1)
    expect(batches.list().map((item) => item.id).sort()).toEqual(['local-a', 'remote-b'])
    const reloaded = new DeletionBatchStore(store)
    await reloaded.load()
    expect(reloaded.list().map((item) => item.id).sort()).toEqual(['local-a', 'remote-b'])
  })
})
