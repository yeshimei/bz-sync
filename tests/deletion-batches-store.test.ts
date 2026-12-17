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

  it('Q2: a valid batch with only invalid file entries backs up, rewrites, and recomputes count/percent', async () => {
    const raw = [{
      id: 'file-only',
      direction: 'remote',
      peerId: 'peer-1',
      peerName: 'Phone',
      createdAt: 30,
      count: 2,
      total: 5,
      percent: 40,
      files: [
        { path: 'notes/ok.md', hash: 'h-ok' },
        { path: '', hash: 'bad-path' },
        { path: 'notes/bad-hash.md', hash: 9 },
      ],
    }]
    const originalText = JSON.stringify(raw)
    const port = new MemoryPort({ [indexPath]: originalText })
    const logs: string[] = []
    const batches = new DeletionBatchStore(new PluginStore(port, dir), (message) => logs.push(message))
    await batches.load()
    const batch = batches.find('file-only')!
    expect(batch.files).toEqual([{ path: 'notes/ok.md', hash: 'h-ok' }])
    expect(batch.count).toBe(1)
    // total 是库内未删除总数（不是 files.length），只保证有效文件数不超过它；percent 按新 count/total 重算
    expect(batch.total).toBe(5)
    expect(batch.percent).toBe(20)
    expect(logs.some((line) => line.includes('dropped invalid file'))).toBe(true)
    expect(logs.some((line) => line.includes('sanitized'))).toBe(true)
    const invalidPath = [...port.files.keys()].find((path) => path.includes('deletion-batches/index.invalid-'))
    expect(invalidPath).toBeTruthy()
    expect(port.text(invalidPath!)).toBe(originalText)
    // 落盘的是清洗后的索引，重载不再有非法 file，也不重复刷新备份
    const rewritten = JSON.parse(port.text(indexPath)) as Array<{ count: number; total: number; percent: number; files: unknown[] }>
    expect(rewritten[0]).toMatchObject({ count: 1, total: 5, percent: 20 })
    expect(rewritten[0]!.files).toEqual([{ path: 'notes/ok.md', hash: 'h-ok' }])
    const logs2: string[] = []
    const reopened = new DeletionBatchStore(new PluginStore(port, dir), (message) => logs2.push(message))
    await reopened.load()
    expect(reopened.find('file-only')).toMatchObject({ count: 1, total: 5, percent: 20 })
    expect(logs2.some((line) => line.includes('dropped invalid file'))).toBe(false)
  })

  it('Q2: existing index read failure is logged and preserved (no silent empty overwrite); missing file still null', async () => {
    const original = JSON.stringify([{
      id: 'existing',
      direction: 'local',
      peerId: '',
      peerName: '',
      createdAt: 1,
      count: 1,
      total: 1,
      percent: 100,
      files: [{ path: 'a.md', hash: 'h' }],
    }])
    class FailingReadPort extends MemoryPort {
      fail = true
      override async read(path: string): Promise<Uint8Array> {
        if (this.fail && path === indexPath) throw new Error('disk read failed')
        return await super.read(path)
      }
    }
    const port = new FailingReadPort({ [indexPath]: original })
    const logs: string[] = []
    const pluginStore = new PluginStore(port, dir)
    const batches = new DeletionBatchStore(pluginStore, (message) => logs.push(message))
    await batches.load()
    expect(logs.some((line) => line.includes('read failed'))).toBe(true)
    expect(port.text(indexPath)).toBe(original)
    // 共享 PluginStore：缺失返回 null，存在但读失败抛错（不静默当空）
    await expect(pluginStore.readText('deletion-batches/missing.json')).resolves.toBeNull()
    await expect(pluginStore.readText('deletion-batches/index.json')).rejects.toThrow('disk read failed')
    // 读错误未恢复前，写操作不得覆盖原索引
    await batches.add({
      id: 'new',
      direction: 'local',
      peerId: '',
      peerName: '',
      createdAt: 2,
      count: 1,
      total: 1,
      percent: 100,
      files: [{ path: 'new.md', hash: 'h2' }],
    })
    expect(port.text(indexPath)).toBe(original)
    expect(batches.find('new')).toBeFalsy()
    expect(logs.some((line) => line.includes('unavailable') || line.includes('skipped'))).toBe(true)
    // 错误恢复后原有批次仍在
    port.fail = false
    const recovered = new DeletionBatchStore(new PluginStore(port, dir))
    await recovered.load()
    expect(recovered.find('existing')).toBeTruthy()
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
