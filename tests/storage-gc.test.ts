import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import type { FileMeta, Manifest } from '../src/core/types'
import {
  collectReferencedBlobIds,
  planGcBlobs,
  runGcDeletes,
  type GcBlobEntry,
  type GcManifestDevice,
} from '../src/platform/storage-gc'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const blobId = (seed: string): string => sha256(utf8(seed)).slice(0, 64)

function device(files: Record<string, string>, data: Record<string, Record<string, string>>, blobIds: Record<string, string>): GcManifestDevice {
  const out: Record<string, FileMeta> = {}
  for (const [path, hash] of Object.entries(files)) {
    out[path] = { hash, size: hash.length, mtime: 1_700_000_000_000 }
  }
  const manifest = { protocol: 1, deviceId: 'dev0000000000001', deviceName: 'd', platform: 'desktop', hasServer: true, rev: 1, files: out, data, dataDeleted: {}, blobIds }
  return { manifest: manifest as Manifest & { blobIds: Record<string, string> } }
}

const NOW = 1_700_000_600_000

describe('collectReferencedBlobIds（条目 8：全网清单引用集）', () => {
  it('文件与记录 hash 都经 blobIds 映射成 blobId；未映射/墓碑不收', () => {
    const hFile = sha256(utf8('file'))
    const hRec = sha256(utf8('rec'))
    const bFile = blobId('file')
    const bRec = blobId('rec')
    const d = device({ 'a.md': hFile }, { col: { r1: hRec } }, { [hFile]: bFile, [hRec]: bRec, [sha256(utf8('gone'))]: blobId('gone') })
    const referenced = collectReferencedBlobIds([d])
    expect(referenced).toEqual(new Set([bFile, bRec]))
    expect(referenced.has(blobId('gone'))).toBe(false)
  })
})

describe('planGcBlobs（条目 8：引用 / 本机缓存 / 竞态窗口保护）', () => {
  const entries: GcBlobEntry[] = [
    { blobId: blobId('referenced'), mtime: NOW - 10_000, size: 100 },
    { blobId: blobId('local'), mtime: NOW - 10_000, size: 200 },
    { blobId: blobId('young'), mtime: NOW - 1_000, size: 300 },
    { blobId: blobId('orphan-old'), mtime: NOW - 10 * 60 * 1000, size: 400 },
    { blobId: blobId('unknown-mtime'), mtime: 0, size: 500 },
  ]

  it('被引用 / 本机已传 / 年轻对象保留；过窗口的孤儿与无 mtime 孤儿进可回收集', () => {
    const referenced = new Set([blobId('referenced')])
    const local = new Set([blobId('local')])
    const plan = planGcBlobs(entries, referenced, local, NOW, 5 * 60 * 1000)
    const kept = plan.protected.map((e) => e.blobId)
    expect(kept).toContain(blobId('referenced'))
    expect(kept).toContain(blobId('local'))
    expect(kept).toContain(blobId('young'))
    const doomed = plan.deletable.map((e) => e.blobId)
    expect(doomed).toEqual([blobId('orphan-old'), blobId('unknown-mtime')])
  })

  it('graceMs=0 时年轻窗口不保护；mtime=0 也不享受年轻保护', () => {
    const plan = planGcBlobs(entries, new Set(), new Set(), NOW, 0)
    expect(plan.protected).toEqual([])
    expect(plan.deletable).toHaveLength(5)
  })
})

describe('runGcDeletes（条目 8：有界并发 / 失败隔离 / 重试 / 计数）', () => {
  const plan = {
    protected: [{ blobId: blobId('keep'), mtime: NOW, size: 1 }],
    deletable: [
      { blobId: blobId('d1'), mtime: NOW, size: 10 },
      { blobId: blobId('d2'), mtime: NOW, size: 20 },
      { blobId: blobId('d3'), mtime: NOW, size: 30 },
      { blobId: blobId('fail'), mtime: NOW, size: 40 },
      { blobId: blobId('flaky'), mtime: NOW, size: 50 },
    ],
  }

  it('成功删除计数与字节；失败条目隔离并计入 failures，不中断其它', async () => {
    const deleted: string[] = []
    const calls = new Map<string, number>()
    const failId = blobId('fail')
    const flakyId = blobId('flaky')
    const result = await runGcDeletes(
      plan,
      async (id) => {
        calls.set(id, (calls.get(id) ?? 0) + 1)
        if (id === failId) throw new Error('boom')
        if (id === flakyId && calls.get(id) === 1) throw new Error('transient')
        deleted.push(id)
      },
      { concurrency: 2, retries: 1, sleep: async () => {} },
    )
    expect(result.scanned).toBe(6)
    expect(result.protected).toBe(1)
    expect(result.deleted).toBe(4)
    expect(result.failed).toBe(1)
    expect(result.deletedBytes).toBe(10 + 20 + 30 + 50)
    expect(result.failures[0]!.blobId).toBe(blobId('fail'))
    expect(deleted).toContain(blobId('flaky'))
    // flaky 重试一次后成功
    expect(calls.get(blobId('flaky'))).toBe(2)
    expect(calls.get(blobId('fail'))).toBe(2)
  })

  it('并发不超过上限；全部失败时 failed 等于可回收数', async () => {
    let inFlight = 0
    let maxFlight = 0
    const result = await runGcDeletes(
      { protected: [], deletable: plan.deletable },
      async () => {
        inFlight += 1
        maxFlight = Math.max(maxFlight, inFlight)
        await Promise.resolve()
        inFlight -= 1
        throw new Error('nope')
      },
      { concurrency: 3, retries: 0 },
    )
    expect(maxFlight).toBeLessThanOrEqual(3)
    expect(result.failed).toBe(5)
    expect(result.deleted).toBe(0)
  })
})
