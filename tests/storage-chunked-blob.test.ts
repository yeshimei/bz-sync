import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import { utf8Encode } from '../src/core/bytes'
import type { FileMeta, Manifest } from '../src/core/types'
import type {
  RemoteObject,
  RemoteObjectMeta,
  RemoteStore,
} from '../src/platform/remote-store'
import {
  blobIdFor,
  createSpace,
  parseSpaceCode,
  sealBlob,
  sealBlobIndex,
  sealBlobPart,
} from '../src/platform/storage-crypto'
import {
  chunkPlaintext,
} from '../src/platform/storage-chunk'
import {
  newStorageDeviceState,
  StorageSpace,
  type StorageLocalDeviceState,
} from '../src/platform/storage-space'
import { WebdavStore } from '../src/platform/webdav-store'
import { S3Store } from '../src/platform/s3-store'
import { MemoryDav } from './helpers/memory-dav'
import { MemoryS3 } from './helpers/memory-s3'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const randomBytes = (n: number, seed = 7): Uint8Array =>
  Uint8Array.from({ length: n }, (_, i) => (i * 13 + seed) % 256)

/** 内存 RemoteStore：记录调用、可注入 put 延迟以测量受控并发；支持 getRange。 */
class MemStore implements RemoteStore {
  readonly kind = 'webdav' as const
  objects = new Map<string, { bytes: Uint8Array; mtime: number }>()
  puts: string[] = []
  gets: string[] = []
  heads: string[] = []
  deletes: string[] = []
  putDelayMs = 0
  maxFlight = 0
  failPutKeys = new Set<string>()
  private flight = 0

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
    this.puts.push(key)
    await this.tick()
    if (this.failPutKeys.has(key)) throw new Error('simulated put failure')
    this.objects.set(key, { bytes: new Uint8Array(bytes), mtime: 1_700_000_000_000 })
  }

  async delete(key: string): Promise<void> {
    this.deletes.push(key)
    this.objects.delete(key)
  }

  async getRange(key: string, start: number, end: number): Promise<RemoteObject | null> {
    const value = this.objects.get(key)
    if (!value) return null
    const bytes = value.bytes.subarray(start, end)
    return { bytes, meta: { key, size: bytes.length, mtime: value.mtime } }
  }

  private async tick(): Promise<void> {
    this.flight += 1
    this.maxFlight = Math.max(this.maxFlight, this.flight)
    if (this.putDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.putDelayMs))
    this.flight -= 1
  }
}

interface Harness {
  space: StorageSpace
  local: StorageLocalDeviceState
  store: MemStore
  spaceCode: string
}

function makeHarness(opts: { chunkBytes?: number; threshold?: number; concurrency?: number } = {}): Harness {
  const space = createSpace()
  const local = newStorageDeviceState(space.spaceId)
  const store = new MemStore()
  const s = new StorageSpace({
    store,
    configId: 'cfg1',
    spaceCode: space.spaceCode,
    local,
    saveLocal: async () => {},
    now: () => 1_700_000_600_000,
    chunkBytes: opts.chunkBytes ?? 32,
    segmentThresholdBytes: opts.threshold ?? 120,
    blobConcurrency: opts.concurrency ?? 2,
  })
  return { space: s, local, store, spaceCode: space.spaceCode }
}

function makeManifest(deviceId: string, files: Record<string, Uint8Array>): Manifest {
  const out: Record<string, FileMeta> = {}
  for (const [path, content] of Object.entries(files)) {
    out[path] = { hash: sha256(content), size: content.length, mtime: 1_700_000_000_000 }
  }
  return { protocol: 1, deviceId, deviceName: 'dev', platform: 'desktop', hasServer: true, rev: 1, files: out, data: {}, dataDeleted: {} }
}

function sourcesOf(contents: Uint8Array[]): (hash: string) => Promise<Uint8Array | null> {
  const map = new Map<string, Uint8Array>()
  for (const content of contents) map.set(sha256(content), content)
  return async (hash) => map.get(hash) ?? null
}

describe('条目 10：大 blob 分块加密布局（集成级）', () => {
  it('超过阈值的 blob 走 index + parts 分块布局，往返解密组装一致；小块保持单对象', async () => {
    const h = makeHarness()
    const plaintext = randomBytes(400)
    const result = await h.space.putBlob(plaintext)

    const indexKey = h.space.blobIndexKey(result.blobId)
    expect(h.store.objects.has(indexKey)).toBe(true)
    const partKeys = [...h.store.objects.keys()].filter((key) => key.includes('/part-'))
    expect(partKeys).toHaveLength(Math.ceil(400 / 32))

    const back = await h.space.getBlob(result.blobId, result.sha256)
    expect(back).toEqual(plaintext)

    // 小块仍走旧单对象布局：无 index 目录，对象落在 blobs/<blobId>
    const small = utf8('hello-small')
    const smallResult = await h.space.putBlob(small)
    expect(h.store.objects.has(h.space.blobKey(smallResult.blobId))).toBe(true)
    expect(h.store.objects.has(h.space.blobIndexKey(smallResult.blobId))).toBe(false)
  })

  it('旧单对象布局继续可读：BZSB1（无压缩）与 BZSE1（deflate）信封均可打开', async () => {
    const h = makeHarness()
    const legacy = utf8('legacy-single-object-payload')

    const sealed = await sealBlob(h.space.spaceKey, h.space.spaceId, legacy)
    h.store.objects.set(h.space.blobKey(sealed.blobId), { bytes: sealed.bytes, mtime: 1_700_000_000_000 })
    expect(await h.space.getBlob(sealed.blobId)).toEqual(legacy)

    const deflated = await sealBlob(h.space.spaceKey, h.space.spaceId, legacy, { alg: 'deflate' })
    h.store.objects.set(h.space.blobKey(deflated.blobId), { bytes: deflated.bytes, mtime: 1_700_000_000_000 })
    expect(await h.space.getBlob(deflated.blobId)).toEqual(legacy)
  })

  it('断点续传：已有且校验通过的 part 跳过，缺失块补齐后最后写索引', async () => {
    const h = makeHarness()
    const plaintext = randomBytes(200, 3)
    const blobId = await blobIdFor(h.space.spaceKey, h.space.spaceId, plaintext)
    const plan = await chunkPlaintext(plaintext, 32)

    // 模拟中断的首次上传：只落了 part 0/1/3/5，索引未写
    for (const idx of [0, 1, 3, 5]) {
      const descriptor = plan.chunks[idx]!
      const { bytes } = await sealBlobPart(
        h.space.spaceKey,
        h.space.spaceId,
        blobId,
        idx,
        plaintext.subarray(descriptor.start, descriptor.end),
        { alg: 'none' },
      )
      h.store.objects.set(h.space.blobPartKey(blobId, idx), { bytes, mtime: 1_700_000_000_000 })
    }
    h.store.puts.length = 0

    const result = await h.space.putBlob(plaintext)
    expect(result.blobId).toBe(blobId)

    // 缺失的 2/4/6 补齐；已存在的 0/1/3/5 经 GET 校验后未重传
    const partPuts = h.store.puts.filter((key) => key.includes('/part-')).sort()
    expect(partPuts).toEqual([2, 4, 6].map((i) => h.space.blobPartKey(blobId, i)).sort())
    // 提交点：parts 就位后索引才写
    expect(h.store.objects.has(h.space.blobIndexKey(blobId))).toBe(true)

    const back = await h.space.getBlob(blobId, result.sha256)
    expect(back).toEqual(plaintext)

    // 已完整存在：再次 putBlob 不产生新的 blob PUT
    h.store.puts.length = 0
    await h.space.putBlob(plaintext)
    expect(h.store.puts.filter((key) => key.includes('/blobs/'))).toHaveLength(0)
  })

  it('分块密文被篡改 → 解密/摘要校验失败，不返回残缺明文', async () => {
    const h = makeHarness()
    const plaintext = randomBytes(200, 11)
    const result = await h.space.putBlob(plaintext)

    const partKey = h.space.blobPartKey(result.blobId, 0)
    const object = h.store.objects.get(partKey)!
    const tampered = new Uint8Array(object.bytes)
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff
    h.store.objects.set(partKey, { bytes: tampered, mtime: 1_700_000_000_000 })

    await expect(h.space.getBlob(result.blobId)).rejects.toMatchObject({ code: 'blob-decrypt' })
  })

  it('某 part 上传失败：抛错且不发布半成品索引（提交点在 parts 全部就位之后）', async () => {
    const h = makeHarness()
    const plaintext = randomBytes(200, 17)
    const blobId = await blobIdFor(h.space.spaceKey, h.space.spaceId, plaintext)
    h.store.failPutKeys.add(h.space.blobPartKey(blobId, 1))

    await expect(h.space.putBlob(plaintext)).rejects.toThrow('simulated put failure')
    // 索引未写：远端不存在可被解析的半成品分块
    expect(h.store.objects.has(h.space.blobIndexKey(blobId))).toBe(false)
  })

  it('GC：孤儿分块目录整组回收（index+parts）；被引用分块与旧单对象保留规则不变', async () => {
    const h = makeHarness()
    await h.space.ensureDirs()

    // A：本轮本地上传的分块 blob（进 blobsSeen，受本机缓存保护）
    const aPlaintext = randomBytes(160, 5)
    const a = await h.space.putBlob(aPlaintext)

    // B：孤儿分块目录（index + parts 都在，未进任何清单/本机缓存）
    const bPlaintext = randomBytes(160, 9)
    const bBlobId = await blobIdFor(h.space.spaceKey, h.space.spaceId, bPlaintext)
    const bPlan = await chunkPlaintext(bPlaintext, 32)
    for (const descriptor of bPlan.chunks) {
      const { bytes } = await sealBlobPart(
        h.space.spaceKey,
        h.space.spaceId,
        bBlobId,
        descriptor.index,
        bPlaintext.subarray(descriptor.start, descriptor.end),
        { alg: 'none' },
      )
      h.store.objects.set(h.space.blobPartKey(bBlobId, descriptor.index), { bytes, mtime: 1_699_000_000_000 })
    }
    const { bytes: bIndex } = await sealBlobIndex(
      h.space.spaceKey,
      h.space.spaceId,
      bBlobId,
      utf8Encode(JSON.stringify({ v: 1 })),
    )
    h.store.objects.set(h.space.blobIndexKey(bBlobId), { bytes: bIndex, mtime: 1_699_000_000_000 })

    // C：旧单对象孤儿
    const cSealed = await sealBlob(h.space.spaceKey, h.space.spaceId, utf8('orphan-single'))
    h.store.objects.set(h.space.blobKey(cSealed.blobId), { bytes: cSealed.bytes, mtime: 1_699_000_000_000 })

    const result = await h.space.gcOrphanBlobs({ graceMs: 0 })
    expect(result.deleted).toBe(2) // B 整组 + C 单对象
    expect(result.protected).toBe(1) // A

    // A 整组保留
    expect(h.store.objects.has(h.space.blobIndexKey(a.blobId))).toBe(true)
    for (const descriptor of bPlan.chunks) {
      expect(h.store.objects.has(h.space.blobPartKey(bBlobId, descriptor.index))).toBe(false)
    }
    expect(h.store.objects.has(h.space.blobIndexKey(bBlobId))).toBe(false)
    expect(h.store.objects.has(h.space.blobKey(cSealed.blobId))).toBe(false)
  })

  it('store.getRange 可按范围读取单对象（Range 校验/续读路径）', async () => {
    const h = makeHarness()
    const plaintext = randomBytes(80, 13)
    const sealed = await sealBlob(h.space.spaceKey, h.space.spaceId, plaintext)
    await h.store.put(h.space.blobKey(sealed.blobId), sealed.bytes)
    const range = await h.store.getRange(h.space.blobKey(sealed.blobId), 0, 16)
    expect(range).not.toBeNull()
    expect(range!.bytes.length).toBe(16)
  })
})

describe('条目 11：publishOwn 受控并发上传与失败隔离', () => {
  it('多 blob 上传并发不超过上限；全部成功才写 manifest', async () => {
    const h = makeHarness({ concurrency: 2 })
    h.store.putDelayMs = 20
    const files: Record<string, Uint8Array> = {}
    const contents = [utf8('one'), utf8('two'), utf8('three'), utf8('four')]
    contents.forEach((content, i) => {
      files[`f${i}.md`] = content
    })
    const manifest = makeManifest(h.local.deviceId, files)

    const result = await h.space.publishOwn(manifest, sourcesOf(contents))
    expect(result.published).toBe(true)
    expect(result.uploaded).toBe(4)
    expect(h.store.maxFlight).toBeLessThanOrEqual(2)
    expect(h.local.lastRev).toBe(1)
  })

  it('单条 blob 源缺失：失败隔离，其余 blob 仍上传，manifest 不发布、游标不前移', async () => {
    const h = makeHarness({ concurrency: 2 })
    const good = [utf8('good-a'), utf8('good-b')]
    const missing = utf8('missing-source')
    const files: Record<string, Uint8Array> = { 'a.md': good[0]!, 'b.md': good[1]!, 'c.md': missing }
    const manifest = makeManifest(h.local.deviceId, files)

    // 只提供两条好记录的源；c.md 对应源返回 null
    await expect(h.space.publishOwn(manifest, sourcesOf(good))).rejects.toMatchObject({
      code: 'blob-source-missing',
    })
    // 游标不前移
    expect(h.local.lastRev).toBe(0)
    expect(h.local.lastHead).toBe('')
    // 成功的两条已记入本机缓存，下轮幂等续传
    expect(h.local.blobsSeen).toHaveLength(2)
  })

  it('本地源哈希不符 → blob-source-mismatch，不发布 manifest', async () => {
    const h = makeHarness()
    const content = utf8('hash-mismatch')
    const manifest = makeManifest(h.local.deviceId, { 'x.md': content })
    // 源返回另一份不匹配的字节
    const wrong = utf8('different-bytes')
    await expect(
      h.space.publishOwn(manifest, async () => wrong),
    ).rejects.toMatchObject({ code: 'blob-source-mismatch' })
    expect(h.local.lastRev).toBe(0)
  })
})

describe('条目 10：分块布局走真实 WebDAV / S3 store 路径', () => {
  it('WebDAV：MKCOL 建 blobId 集合 → PUT parts/index → GET 逐块解密组装', async () => {
    const dav = new MemoryDav()
    const store = new WebdavStore({
      url: dav.endpoint,
      username: 'u',
      password: 'p',
      http: dav.http,
      retry: { retries: 0 },
    })
    const spaceCode = createSpace().spaceCode
    const local = newStorageDeviceState(parseSpaceCode(spaceCode).spaceId)
    const space = new StorageSpace({
      store,
      configId: 'cfg1',
      spaceCode,
      local,
      saveLocal: async () => {},
      now: () => 1_700_000_600_000,
      chunkBytes: 32,
      segmentThresholdBytes: 120,
    })
    await space.ensureDirs()

    const plaintext = randomBytes(200, 31)
    const result = await space.putBlob(plaintext)
    // 为 blobId 集合发过 MKCOL
    expect(dav.calls.some((call) => call.method === 'MKCOL' && call.url.includes(result.blobId))).toBe(true)
    const partPuts = dav.calls.filter(
      (call) => call.method === 'PUT' && call.url.includes('/part-'),
    )
    expect(partPuts).toHaveLength(Math.ceil(200 / 32))
    expect(dav.calls.some((call) => call.method === 'PUT' && call.url.includes('/index'))).toBe(true)

    const back = await space.getBlob(result.blobId, result.sha256)
    expect(back).toEqual(plaintext)
  })

  it('S3：分块 parts/index 落在对象键上，list 可枚举，getBlob 往返一致', async () => {
    const s3 = new MemoryS3()
    const store = new S3Store({
      endpoint: s3.endpoint,
      region: s3.region,
      bucket: s3.bucket,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      http: s3.http,
      now: () => 1_700_000_009_999,
      retry: { retries: 0 },
    })
    const spaceCode = createSpace().spaceCode
    const local = newStorageDeviceState(parseSpaceCode(spaceCode).spaceId)
    const space = new StorageSpace({
      store,
      configId: 'cfg1',
      spaceCode,
      local,
      saveLocal: async () => {},
      now: () => 1_700_000_600_000,
      chunkBytes: 32,
      segmentThresholdBytes: 120,
    })

    const plaintext = randomBytes(180, 41)
    const result = await space.putBlob(plaintext)
    const keys = [...s3.objects.keys()]
    expect(keys.some((key) => key.includes('/index'))).toBe(true)
    expect(keys.filter((key) => key.includes('/part-'))).toHaveLength(Math.ceil(180 / 32))

    const back = await space.getBlob(result.blobId, result.sha256)
    expect(back).toEqual(plaintext)
  })
})
