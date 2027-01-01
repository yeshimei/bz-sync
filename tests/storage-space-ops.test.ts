import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import type { FileMeta, Manifest } from '../src/core/types'
import type {
  RemoteObject,
  RemoteObjectMeta,
  RemoteStore,
  PutConditionalResult,
  ConditionalPutOptions,
} from '../src/platform/remote-store'
import { createSpace, parseSpaceCode } from '../src/platform/storage-crypto'
import {
  newStorageDeviceState,
  StorageSpace,
  type StorageLocalDeviceState,
} from '../src/platform/storage-space'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

/** 内存 RemoteStore：支持条件写（If-Match/If-None-Match）与 ETag，供条目 15 冲突测试 */
class FakeStore implements RemoteStore {
  readonly kind = 'webdav' as const
  objects = new Map<string, { bytes: Uint8Array; contentType: string; etag: string; mtime: number }>()
  etagCounter = 0
  putCalls: Array<{ key: string; conditional: boolean }> = []

  async list(prefix: string): Promise<RemoteObjectMeta[]> {
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, size: value.bytes.length, mtime: value.mtime, etag: value.etag }))
  }

  async head(key: string): Promise<RemoteObjectMeta | null> {
    const value = this.objects.get(key)
    return value ? { key, size: value.bytes.length, mtime: value.mtime, etag: value.etag } : null
  }

  async get(key: string): Promise<RemoteObject | null> {
    const value = this.objects.get(key)
    return value ? { bytes: value.bytes, meta: { key, size: value.bytes.length, mtime: value.mtime, etag: value.etag } } : null
  }

  async put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void> {
    this.write(key, bytes, opts?.contentType)
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key)
  }

  async putConditional(key: string, bytes: Uint8Array, opts: ConditionalPutOptions): Promise<PutConditionalResult> {
    this.putCalls.push({ key, conditional: true })
    const existing = this.objects.get(key)
    if (opts.ifMatch) {
      if (!existing) return { status: 'missing' }
      if (opts.ifMatch !== '*' && existing.etag !== opts.ifMatch) return { status: 'conflict' }
    }
    if (opts.ifNoneMatch === '*' && existing) return { status: 'conflict' }
    this.write(key, bytes, opts.contentType)
    return { status: 'written', etag: this.objects.get(key)!.etag }
  }

  private write(key: string, bytes: Uint8Array, contentType?: string): void {
    this.etagCounter += 1
    this.objects.set(key, { bytes: new Uint8Array(bytes), contentType: contentType ?? 'application/octet-stream', etag: `"etag-${this.etagCounter}"`, mtime: 1_700_000_000_000 })
  }
}

interface Harness {
  space: StorageSpace
  local: StorageLocalDeviceState
  store: FakeStore
  spaceCode: string
}

function makeHarness(): Harness {
  const space = createSpace()
  const local = newStorageDeviceState(space.spaceId)
  const store = new FakeStore()
  let saves = 0
  const s = new StorageSpace({
    store,
    configId: 'cfg1',
    spaceCode: space.spaceCode,
    local,
    saveLocal: async () => { saves += 1 },
    now: () => 1_700_000_600_000,
  })
  return { space: s, local, store, spaceCode: space.spaceCode }
}

function makeManifest(deviceId: string, files: Record<string, string>, data: Record<string, Record<string, string>> = {}): Manifest {
  const out: Record<string, FileMeta> = {}
  for (const [path, content] of Object.entries(files)) {
    const bytes = utf8(content)
    out[path] = { hash: sha256(bytes), size: bytes.length, mtime: 1_700_000_000_000 }
  }
  return { protocol: 1, deviceId, deviceName: 'dev', platform: 'desktop', hasServer: true, rev: 1, files: out, data, dataDeleted: {} }
}

const sources = (contents: string[]) => {
  const map = new Map<string, Uint8Array>()
  for (const content of contents) {
    const bytes = utf8(content)
    map.set(sha256(bytes), bytes)
  }
  return async (hash: string) => map.get(hash) ?? null
}

describe('StorageSpace.gcOrphanBlobs（条目 8 集成）', () => {
  it('回收无引用旧孤儿；保留被引用、本机已传与竞态窗口内的对象', async () => {
    const h = makeHarness()
    await h.space.ensureDirs()
    const manifest = makeManifest(h.local.deviceId, { 'a.md': 'hello' })
    await h.space.publishOwn(manifest, sources(['hello']))

    // 手工塞两个孤儿：一个很旧，一个很新（年轻窗口保护）
    const oldOrphan = 'a'.repeat(64)
    const youngOrphan = 'b'.repeat(64)
    const referencedBlob = h.local.blobsSeen[0]!
    h.store.objects.set(h.space.blobKey(oldOrphan), { bytes: utf8('old'), contentType: 'application/octet-stream', etag: '"e1"', mtime: 1_699_000_000_000 })
    h.store.objects.set(h.space.blobKey(youngOrphan), { bytes: utf8('young'), contentType: 'application/octet-stream', etag: '"e2"', mtime: 1_700_000_599_000 })

    const result = await h.space.gcOrphanBlobs({ graceMs: 5 * 60 * 1000 })
    expect(result.scanned).toBe(3)
    expect(result.protected).toBe(2) // referenced + young
    expect(result.deleted).toBe(1)
    expect(h.store.objects.has(h.space.blobKey(oldOrphan))).toBe(false)
    expect(h.store.objects.has(h.space.blobKey(youngOrphan))).toBe(true)
    expect(h.store.objects.has(h.space.blobKey(referencedBlob))).toBe(true)
  })
})

describe('StorageSpace.usageFromDevices（条目 9 集成：按清单汇总）', () => {
  it('汇总各设备 head 清单的文件明文字节', async () => {
    const h = makeHarness()
    await h.space.ensureDirs()
    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'hello', 'b.bin': '1234' }), sources(['hello', '1234']))
    const listing = await h.space.listDeviceManifests()
    const usage = h.space.usageFromDevices(listing.devices)
    expect(usage.plaintextBytes).toBe(5 + 4)
    expect(usage.fileCount).toBe(2)
  })
})

describe('StorageSpace.publishOwn 条件写（条目 15）', () => {
  it('条件写成功：记录本地发布状态；第二次内容不变不重发', async () => {
    const h = makeHarness()
    await h.space.ensureDirs()
    const result = await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    expect(result.published).toBe(true)
    expect(h.store.putCalls.some((c) => c.conditional)).toBe(true)
    const again = await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    expect(again.published).toBe(false)
  })

  it('条件写冲突（412）→ manifest-conflict，本地发布记录不前移', async () => {
    const h = makeHarness()
    await h.space.ensureDirs()
    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    const before = { rev: h.local.lastRev, head: h.local.lastHead }

    // 让后续条件写一律冲突
    h.store.putConditional = async () => ({ status: 'conflict' })
    await expect(
      h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v2' }), sources(['v2'])),
    ).rejects.toMatchObject({ code: 'manifest-conflict' })
    expect(h.local.lastRev).toBe(before.rev)
    expect(h.local.lastHead).toBe(before.head)
  })

  it('上一代 head 在前缀缺失（missing）→ manifest-conflict，不覆盖', async () => {
    const h = makeHarness()
    await h.space.ensureDirs()
    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    // 删掉上一代 manifest，模拟另一实例换身份
    for (const key of [...h.store.objects.keys()]) {
      if (key.includes('/manifests/')) h.store.objects.delete(key)
    }
    await expect(
      h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v2' }), sources(['v2'])),
    ).rejects.toMatchObject({ code: 'manifest-conflict' })
  })
})

describe('条目 13：push 成功后才推进本地游标，失败不前移', () => {
  it('发布成功 → lastRev/lastHead/lastContentHash 前移；同内容重载不重发（重启幂等）', async () => {
    const h = makeHarness()
    await h.space.ensureDirs()
    expect(h.local.lastRev).toBe(0)
    expect(h.local.lastHead).toBe('')

    const result = await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    expect(result.published).toBe(true)
    expect(h.local.lastRev).toBe(1)
    expect(h.local.lastHead).toBe(result.name)
    expect(h.local.lastContentHash).toMatch(/^[0-9a-f]{64}$/)

    // 用同一份 local 状态重建空间（模拟重启），内容不变 → 不应再发布
    const rebuilt = new StorageSpace({
      store: h.store,
      configId: 'cfg1',
      spaceCode: h.spaceCode,
      local: h.local,
      saveLocal: async () => {},
      now: () => 1_700_000_600_000,
    })
    const again = await rebuilt.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    expect(again.published).toBe(false)
    expect(h.local.lastRev).toBe(1)
  })

  it('manifest 写入抛错（非冲突）→ 游标保持原样，下轮按旧游标幂等重传', async () => {
    const h = makeHarness()
    await h.space.ensureDirs()
    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    const before = { rev: h.local.lastRev, head: h.local.lastHead, hash: h.local.lastContentHash }

    h.store.putConditional = async () => {
      throw new Error('network down')
    }
    await expect(
      h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v2' }), sources(['v2'])),
    ).rejects.toThrow('network down')
    expect(h.local.lastRev).toBe(before.rev)
    expect(h.local.lastHead).toBe(before.head)
    expect(h.local.lastContentHash).toBe(before.hash)
  })
})
