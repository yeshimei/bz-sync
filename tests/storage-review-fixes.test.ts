import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import type { FileMeta, Manifest } from '../src/core/types'
import type {
  PutConditionalStatus,
  RemoteObject,
  RemoteObjectMeta,
  RemoteStore,
} from '../src/platform/remote-store'
import { createSpace, parseSpaceCode, sealBlob } from '../src/platform/storage-crypto'
import {
  newStorageDeviceState,
  StorageSpace,
  type StorageLocalDeviceState,
} from '../src/platform/storage-space'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const randomBytes = (n: number, seed = 7): Uint8Array =>
  Uint8Array.from({ length: n }, (_, i) => (i * 13 + seed) % 256)

/** 内存 RemoteStore：记录 getRange 调用；可模拟不支持 Range / Range 返回 null / 段截断。 */
class RangeMemStore implements RemoteStore {
  readonly kind = 'webdav' as const
  objects = new Map<string, { bytes: Uint8Array; mtime: number }>()
  ranged: Array<{ key: string; start: number; end: number }> = []
  rangeMode: 'normal' | 'null' | 'short' = 'normal'
  getRange?: RemoteStore['getRange']

  constructor(supportsRange = true) {
    if (supportsRange) {
      this.getRange = async (key, start, end) => {
        this.ranged.push({ key, start, end })
        const value = this.objects.get(key)
        if (!value) return null
        let bytes = value.bytes.subarray(start, end)
        if (this.rangeMode === 'null') return null
        if (this.rangeMode === 'short') bytes = bytes.subarray(0, Math.max(0, bytes.length - 1))
        return { bytes, meta: { key, size: bytes.length, mtime: value.mtime } }
      }
    }
  }

  async list(prefix: string): Promise<RemoteObjectMeta[]> {
    return [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => ({ key, size: this.objects.get(key)!.bytes.length, mtime: this.objects.get(key)!.mtime }))
  }

  async head(key: string): Promise<RemoteObjectMeta | null> {
    const value = this.objects.get(key)
    return value ? { key, size: value.bytes.length, mtime: value.mtime } : null
  }

  async get(key: string): Promise<RemoteObject | null> {
    const value = this.objects.get(key)
    return value ? { bytes: value.bytes, meta: { key, size: value.bytes.length, mtime: value.mtime } } : null
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, { bytes: new Uint8Array(bytes), mtime: 1_700_000_000_000 })
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key)
  }
}

/** 内存条件写 store：按队列返回 conflict/missing/written；可模拟不支持条件写 / 缺 ETag。 */
class ConditionalMemStore implements RemoteStore {
  readonly kind = 'webdav' as const
  objects = new Map<string, { bytes: Uint8Array; etag?: string; mtime: number }>()
  putCalls: Array<{ key: string; conditional: boolean }> = []
  conditionalQueue: PutConditionalStatus[] = []
  headEtag: string | undefined = '"etag-1"'
  putConditional?: RemoteStore['putConditional']
  private etagCounter = 0

  constructor(supportsConditional = true) {
    if (supportsConditional) {
      this.putConditional = async (key, bytes, _opts) => {
        this.putCalls.push({ key, conditional: true })
        const next = this.conditionalQueue.shift() ?? 'written'
        if (next === 'conflict') return { status: 'conflict' }
        if (next === 'missing') return { status: 'missing' }
        this.write(key, bytes)
        return { status: 'written', etag: this.objects.get(key)!.etag }
      }
    }
  }

  async list(prefix: string): Promise<RemoteObjectMeta[]> {
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, size: value.bytes.length, mtime: value.mtime, etag: value.etag }))
  }

  async head(key: string): Promise<RemoteObjectMeta | null> {
    const value = this.objects.get(key)
    return value ? { key, size: value.bytes.length, mtime: value.mtime, etag: this.headEtag } : null
  }

  async get(key: string): Promise<RemoteObject | null> {
    const value = this.objects.get(key)
    return value ? { bytes: value.bytes, meta: { key, size: value.bytes.length, mtime: value.mtime, etag: value.etag } } : null
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.write(key, bytes)
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key)
  }

  private write(key: string, bytes: Uint8Array): void {
    this.etagCounter += 1
    this.objects.set(key, { bytes: new Uint8Array(bytes), etag: `"etag-${this.etagCounter}"`, mtime: 1_700_000_000_000 })
  }
}

interface Harness<S extends RemoteStore = RemoteStore> {
  space: StorageSpace
  local: StorageLocalDeviceState
  store: S
  spaceCode: string
}

function makeHarness<S extends RemoteStore>(
  store: S,
  opts: {
    onConditionalFallback?: (reason: string) => void
    manifestConflictRetries?: number
    spaceCode?: string
  } = {},
): Harness<S> {
  const fresh = createSpace()
  const credentials = opts.spaceCode ? parseSpaceCode(opts.spaceCode) : fresh
  const spaceCode = opts.spaceCode ?? fresh.spaceCode
  const local = newStorageDeviceState(credentials.spaceId)
  const s = new StorageSpace({
    store,
    configId: 'cfg1',
    spaceCode,
    local,
    saveLocal: async () => {},
    now: () => 1_700_000_600_000,
    chunkBytes: 32,
    segmentThresholdBytes: 120,
    blobConcurrency: 2,
    onConditionalFallback: opts.onConditionalFallback,
    manifestConflictRetries: opts.manifestConflictRetries,
  })
  return { space: s, local, store, spaceCode }
}

function makeManifest(deviceId: string, files: Record<string, string>): Manifest {
  const out: Record<string, FileMeta> = {}
  for (const [path, content] of Object.entries(files)) {
    const bytes = utf8(content)
    out[path] = { hash: sha256(bytes), size: bytes.length, mtime: 1_700_000_000_000 }
  }
  return { protocol: 1, deviceId, deviceName: 'dev', platform: 'desktop', hasServer: true, rev: 1, files: out, data: {}, dataDeleted: {} }
}

function sources(contents: string[]): (hash: string) => Promise<Uint8Array | null> {
  const map = new Map<string, Uint8Array>()
  for (const content of contents) {
    const bytes = utf8(content)
    map.set(sha256(bytes), bytes)
  }
  return async (hash) => map.get(hash) ?? null
}

describe('§10 Range 续传接线：getBlobRange / rangeToChunks / planPartResume / getRange 真实路径', () => {
  it('分块 blob：getBlobRange 按明文区间切片，涉及 part 经 getRange 拉取，断点缓存复用，摘要一致', async () => {
    const h = makeHarness(new RangeMemStore())
    const plaintext = randomBytes(200, 5)
    const result = await h.space.putBlob(plaintext)

    h.store.ranged.length = 0
    const slice = await h.space.getBlobRange(result.blobId, 40, 130)
    expect(slice).toEqual(plaintext.subarray(40, 130))
    // rangeToChunks(40, 130, 32) → [1, 2, 3, 4]，这些 part 都走过 getRange
    const partKeys = [1, 2, 3, 4].map((i) => h.space.blobPartKey(result.blobId, i))
    expect(h.store.ranged.map((r) => r.key)).toEqual(expect.arrayContaining(partKeys))
    expect(h.store.ranged.every((r) => r.start === 0)).toBe(true)

    // 整份 getBlob 往返 + 摘要校验
    const back = await h.space.getBlob(result.blobId, result.sha256)
    expect(back).toEqual(plaintext)

    // 第二次区间命中已缓存 part：part 1 不再发 Range（planPartResume 复用断点缓存）
    h.store.ranged.length = 0
    const slice2 = await h.space.getBlobRange(result.blobId, 0, 60)
    expect(slice2).toEqual(plaintext.subarray(0, 60))
    const part1Key = h.space.blobPartKey(result.blobId, 1)
    expect(h.store.ranged.some((r) => r.key === part1Key)).toBe(false)
  })

  it('单对象 blob：getBlob 优先分段 getRange 拼接，getBlobRange 切片与明文一致', async () => {
    const h = makeHarness(new RangeMemStore())
    const plaintext = randomBytes(80, 7)
    const sealed = await sealBlob(h.space.spaceKey, h.space.spaceId, plaintext)
    await h.store.put(h.space.blobKey(sealed.blobId), sealed.bytes)

    h.store.ranged.length = 0
    const back = await h.space.getBlob(sealed.blobId)
    expect(back).toEqual(plaintext)
    expect(h.store.ranged.length).toBeGreaterThan(0)

    const slice = await h.space.getBlobRange(sealed.blobId, 5, 40)
    expect(slice).toEqual(plaintext.subarray(5, 40))
  })

  it('store 不支持 getRange（缺方法）→ 回退 store.get，分块与单对象结果一致', async () => {
    const h = makeHarness(new RangeMemStore(false))
    const plaintext = randomBytes(160, 9)
    const result = await h.space.putBlob(plaintext)
    const back = await h.space.getBlob(result.blobId, result.sha256)
    expect(back).toEqual(plaintext)
    const slice = await h.space.getBlobRange(result.blobId, 20, 100)
    expect(slice).toEqual(plaintext.subarray(20, 100))
  })

  it('getRange 返回 null / 段截断 → 回退 store.get，整份密文仍可解密校验', async () => {
    const nullStore = new RangeMemStore()
    nullStore.rangeMode = 'null'
    const h1 = makeHarness(nullStore)
    const legacy = randomBytes(70, 11)
    const sealed = await sealBlob(h1.space.spaceKey, h1.space.spaceId, legacy)
    await nullStore.put(h1.space.blobKey(sealed.blobId), sealed.bytes)
    expect(await h1.space.getBlob(sealed.blobId)).toEqual(legacy)

    const shortStore = new RangeMemStore()
    shortStore.rangeMode = 'short'
    const h2 = makeHarness(shortStore)
    const chunked = randomBytes(160, 13)
    const result = await h2.space.putBlob(chunked)
    expect(await h2.space.getBlob(result.blobId, result.sha256)).toEqual(chunked)
  })
})

describe('§15 manifest 条件写：冲突当轮有界重试 + 降级告警', () => {
  it('首次 412 冲突 → 重读后第二次成功；只提交一份有效 manifest，基线正确推进', async () => {
    const store = new ConditionalMemStore()
    store.conditionalQueue = ['conflict', 'written']
    const h = makeHarness(store)
    await h.space.ensureDirs()

    const result = await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    expect(result.published).toBe(true)
    expect(h.local.lastRev).toBe(1)
    expect(h.local.lastHead).toBe(result.name)
    expect(store.putCalls).toHaveLength(2)

    const manifestKeys = [...store.objects.keys()].filter((key) => key.includes('/manifests/'))
    expect(manifestKeys).toHaveLength(1)
  })

  it('连续冲突到上限仍失败 → manifest-conflict，lastRev/lastHead/lastContentHash 不推进', async () => {
    const store = new ConditionalMemStore()
    const h = makeHarness(store, { manifestConflictRetries: 2 })
    await h.space.ensureDirs()
    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    const before = { rev: h.local.lastRev, head: h.local.lastHead, hash: h.local.lastContentHash }

    const callsBefore = store.putCalls.length
    store.conditionalQueue = ['conflict', 'conflict', 'conflict']
    await expect(
      h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v2' }), sources(['v2'])),
    ).rejects.toMatchObject({ code: 'manifest-conflict' })
    // 首次 + 2 次重试 = 3 次条件写（不含上一轮基线发布）
    expect(store.putCalls.length - callsBefore).toBe(3)
    expect(h.local.lastRev).toBe(before.rev)
    expect(h.local.lastHead).toBe(before.head)
    expect(h.local.lastContentHash).toBe(before.hash)
  })

  it('store 不支持 putConditional → 降级普通 PUT，回调触发一次 put-conditional-unsupported', async () => {
    const reasons: string[] = []
    const store = new ConditionalMemStore(false)
    const h = makeHarness(store, { onConditionalFallback: (reason) => reasons.push(reason) })
    await h.space.ensureDirs()

    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v2' }), sources(['v2']))
    expect(reasons).toEqual(['put-conditional-unsupported'])
    expect(h.local.lastRev).toBe(2)
  })

  it('上一代 manifest 缺 ETag → 回调触发一次 previous-etag-missing', async () => {
    const reasons: string[] = []
    const store = new ConditionalMemStore()
    store.headEtag = undefined
    const h = makeHarness(store, { onConditionalFallback: (reason) => reasons.push(reason) })
    await h.space.ensureDirs()

    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sources(['v1']))
    expect(reasons).toEqual([])
    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v2' }), sources(['v2']))
    expect(reasons).toEqual(['previous-etag-missing'])
  })
})

describe('§8 GC 保护边界：blocked / 损坏 manifest 本轮跳过删除', () => {
  it('存在 blocked（回滚阻断）设备 → 孤儿 blob 保留，deleted=0', async () => {
    const store = new RangeMemStore()
    const a = makeHarness(store)
    await a.space.ensureDirs()
    await a.space.publishOwn(makeManifest(a.local.deviceId, { 'a.md': 'A' }), sources(['A']))
    const b = makeHarness(store, { spaceCode: a.spaceCode })
    await b.space.ensureDirs()
    await b.space.publishOwn(makeManifest(b.local.deviceId, { 'b.md': 'B' }), sources(['B']))

    // B 被回滚阻断：observed 高于其当前 rev
    a.local.observed[b.local.deviceId] = 9

    const orphan = 'c'.repeat(64)
    store.objects.set(a.space.blobKey(orphan), { bytes: utf8('orphan'), mtime: 1_699_000_000_000 })

    const result = await a.space.gcOrphanBlobs({ graceMs: 0 })
    expect(result.deleted).toBe(0)
    expect(result.failed).toBe(0)
    expect(store.objects.has(a.space.blobKey(orphan))).toBe(true)
  })

  it('listing 含 manifest-corrupt 严重告警 → 孤儿 blob 保留，deleted=0', async () => {
    const store = new RangeMemStore()
    const h = makeHarness(store)
    await h.space.ensureDirs()
    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'A' }), sources(['A']))

    // 另一设备的损坏 manifest（垃圾密文）
    store.objects.set(
      `${h.space.root}/devices/aaaaaaaaaaaaaaaa/manifests/m-000000000001-abcdef01.json`,
      { bytes: utf8('garbage'), mtime: 1_700_000_000_000 },
    )
    const orphan = 'd'.repeat(64)
    store.objects.set(h.space.blobKey(orphan), { bytes: utf8('orphan'), mtime: 1_699_000_000_000 })

    const listing = await h.space.listDeviceManifests()
    expect(listing.warnings.some((warning) => warning.code === 'manifest-corrupt')).toBe(true)

    const result = await h.space.gcOrphanBlobs({ graceMs: 0 })
    expect(result.deleted).toBe(0)
    expect(store.objects.has(h.space.blobKey(orphan))).toBe(true)
  })

  it('正常无异常清单 → 过窗口孤儿照常回收（对照口径不变）', async () => {
    const store = new RangeMemStore()
    const h = makeHarness(store)
    await h.space.ensureDirs()
    await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'A' }), sources(['A']))

    const orphan = 'e'.repeat(64)
    store.objects.set(h.space.blobKey(orphan), { bytes: utf8('orphan'), mtime: 1_699_000_000_000 })

    const result = await h.space.gcOrphanBlobs({ graceMs: 0 })
    expect(result.deleted).toBe(1)
    expect(store.objects.has(h.space.blobKey(orphan))).toBe(false)
  })
})
