import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import type { FileMeta, Manifest } from '../src/core/types'
import { blobIdFor, createSpace, parseSpaceCode } from '../src/platform/storage-crypto'
import {
  emptyStoragesLocal,
  newStorageDeviceState,
  sanitizeStoragesLocal,
  StorageSpace,
  StorageSpaceError,
  StorageStateStore,
  storageErrorCode,
  type StorageLocalDeviceState,
  type StoragesLocalFile,
} from '../src/platform/storage-space'
import { StorageDeviceTransport } from '../src/platform/storage-transport'
import { PluginStore } from '../src/platform/storage'
import { WebdavStore } from '../src/platform/webdav-store'
import { MemoryDav } from './helpers/memory-dav'
import { MemoryPort } from './helpers/memory-port'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

function makeManifest(deviceId: string, files: Record<string, Uint8Array | string>, extra: Partial<Manifest> = {}): Manifest {
  const out: Record<string, FileMeta> = {}
  for (const [path, content] of Object.entries(files)) {
    const bytes = typeof content === 'string' ? utf8(content) : content
    out[path] = { hash: sha256(bytes), size: bytes.length, mtime: 1_700_000_000_000 }
  }
  return {
    protocol: 1,
    deviceId,
    deviceName: `设备-${deviceId.slice(0, 4)}`,
    platform: 'desktop',
    hasServer: true,
    rev: 1,
    files: out,
    data: {},
    dataDeleted: {},
    ...extra,
  }
}

function sourcesFor(contents: Array<string | Uint8Array>): (hash: string) => Promise<Uint8Array | null> {
  const map = new Map<string, Uint8Array>()
  for (const content of contents) {
    const bytes = typeof content === 'string' ? utf8(content) : content
    map.set(sha256(bytes), bytes)
  }
  return async (hash) => map.get(hash) ?? null
}

interface SpaceHarness {
  space: StorageSpace
  local: StorageLocalDeviceState
  parsed: { spaceId: string; spaceKey: Uint8Array }
  store: WebdavStore
  spaceCode: string
  saves: () => number
}

async function makeSpace(
  dav: MemoryDav,
  opts: { spaceCode?: string; prefix?: string; local?: StorageLocalDeviceState; manifestKeep?: number } = {},
): Promise<SpaceHarness> {
  const store = new WebdavStore({ url: dav.endpoint, username: 'u', password: 'p', http: dav.http, retry: { retries: 0 } })
  const spaceCode = opts.spaceCode ?? createSpace().spaceCode
  const parsed = parseSpaceCode(spaceCode)
  const local = opts.local ?? newStorageDeviceState(parsed.spaceId)
  let saves = 0
  const space = new StorageSpace({
    store,
    configId: 'cfg1',
    spaceCode,
    prefix: opts.prefix,
    local,
    saveLocal: async () => {
      saves += 1
    },
    now: () => 1_700_000_009_999,
    manifestKeep: opts.manifestKeep,
  })
  return { space, local, parsed, store, spaceCode, saves: () => saves }
}

function blobObjects(dav: MemoryDav): string[] {
  return [...dav.objects.keys()].filter((key) => key.includes('/blobs/'))
}

function manifestObjects(dav: MemoryDav, deviceId: string): string[] {
  return [...dav.objects.keys()].filter((key) => key.includes(`/devices/${deviceId}/manifests/`))
}

describe('StorageSpace：布局、目录与错误码', () => {
  it('构造校验空间码；prefix 拼进 key，空 prefix 直接以 bz-sync/v1/<spaceId> 开头', async () => {
    const dav = new MemoryDav()
    const code = createSpace().spaceCode
    const parsed = parseSpaceCode(code)
    await expect(
      makeSpace(dav, { spaceCode: 'BZS1.bad' }),
    ).rejects.toMatchObject({ code: 'space-code-invalid' })

    const plain = await makeSpace(dav, { spaceCode: code })
    expect(plain.space.root).toBe(`bz-sync/v1/${parsed.spaceId}`)
    expect(plain.space.blobKey('a'.repeat(64))).toBe(`bz-sync/v1/${parsed.spaceId}/blobs/${'a'.repeat(64)}`)
    expect(plain.space.manifestDir('0123456789abcdef')).toBe(
      `bz-sync/v1/${parsed.spaceId}/devices/0123456789abcdef/manifests`,
    )
    expect(plain.space.manifestKey('0123456789abcdef', 'm-000000000001-abcdef01.json')).toBe(
      `bz-sync/v1/${parsed.spaceId}/devices/0123456789abcdef/manifests/m-000000000001-abcdef01.json`,
    )

    const prefixed = await makeSpace(dav, { spaceCode: code, prefix: '/team/vault/' })
    expect(prefixed.space.root).toBe(`team/vault/bz-sync/v1/${parsed.spaceId}`)
    expect(prefixed.space.blobKey('b'.repeat(64))).toBe(`team/vault/bz-sync/v1/${parsed.spaceId}/blobs/${'b'.repeat(64)}`)
  })

  it('ensureDirs：建 blobs 与 devices/<self>/manifests；缓存后不再发 MKCOL', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav)
    await h.space.ensureDirs()
    expect(dav.dirs.has(`bz-sync/v1/${h.parsed.spaceId}/blobs`)).toBe(true)
    expect(dav.dirs.has(`bz-sync/v1/${h.parsed.spaceId}/devices/${h.local.deviceId}/manifests`)).toBe(true)
    expect(h.local.dirsCreated).toHaveLength(2)
    const calls = dav.calls.length
    await h.space.ensureDirs()
    expect(dav.calls.length).toBe(calls)
  })

  it('storageErrorCode 只回安全短码', () => {
    expect(storageErrorCode(new StorageSpaceError('blob-missing'))).toBe('blob-missing')
    expect(storageErrorCode({ code: 'http-401' })).toBe('http-401')
    expect(storageErrorCode(new Error('timeout'))).toBe('timeout')
    expect(storageErrorCode(new Error('secret token abc / path'))).toBe('storage-error')
    expect(storageErrorCode('nope')).toBe('storage-error')
    expect(storageErrorCode(null)).toBe('storage-error')
  })
})

describe('StorageSpace：putBlob / getBlob', () => {
  it('putBlob 幂等（blobsSeen 缓存），对象名是 HMAC 地址而不是明文 SHA-256', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav)
    await h.space.ensureDirs()
    const plaintext = utf8('hello blob')
    const hash = sha256(plaintext)
    const expectedBlobId = await blobIdFor(h.parsed.spaceKey, h.parsed.spaceId, plaintext)
    const first = await h.space.putBlob(plaintext)
    expect(first).toEqual({ blobId: expectedBlobId, sha256: hash })
    expect(expectedBlobId).not.toBe(hash)
    expect(dav.objects.has(h.space.blobKey(expectedBlobId))).toBe(true)
    expect(dav.objects.has(h.space.blobKey(hash))).toBe(false)
    expect(h.local.blobsSeen).toContain(expectedBlobId)
    expect(h.local.blobIds[hash]).toBe(expectedBlobId)
    const putCount = dav.calls.filter((call) => call.method === 'PUT').length
    const second = await h.space.putBlob(plaintext)
    expect(second.blobId).toBe(expectedBlobId)
    expect(dav.calls.filter((call) => call.method === 'PUT').length).toBe(putCount)
  })

  it('getBlob 返回明文并校验 sha256；getBlobByHash 用 manifest.blobIds 映射', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav)
    await h.space.ensureDirs()
    const plaintext = utf8('round trip 内容')
    const hash = sha256(plaintext)
    const { blobId } = await h.space.putBlob(plaintext)
    expect(await h.space.getBlob(blobId)).toEqual(plaintext)
    expect(await h.space.getBlob(blobId, hash)).toEqual(plaintext)
    expect(await h.space.getBlobByHash(hash, { [hash]: blobId })).toEqual(plaintext)
  })

  it('getBlob：缺失/缺映射/错 sha256/密文被改 → 各自明确错误，不返回坏数据', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav)
    await h.space.ensureDirs()
    const plaintext = utf8('secret content')
    const { blobId } = await h.space.putBlob(plaintext)
    await expect(h.space.getBlob('f'.repeat(64))).rejects.toMatchObject({ code: 'blob-missing' })
    await expect(h.space.getBlob('not-a-blob-id')).rejects.toMatchObject({ code: 'blob-id-missing' })
    await expect(h.space.getBlob(blobId, 'a'.repeat(64))).rejects.toMatchObject({ code: 'blob-hash-mismatch' })
    await expect(h.space.getBlobByHash('b'.repeat(64), {})).rejects.toMatchObject({ code: 'blob-id-missing' })
    await expect(h.space.getBlobByHash('b'.repeat(64), { ['b'.repeat(64)]: 'not-hex' })).rejects.toMatchObject({
      code: 'blob-id-missing',
    })
    const object = dav.objects.get(h.space.blobKey(blobId))!
    const tampered = new Uint8Array(object.bytes)
    tampered[20] = tampered[20]! ^ 0x01
    dav.objects.set(h.space.blobKey(blobId), { ...object, bytes: tampered })
    await expect(h.space.getBlob(blobId)).rejects.toMatchObject({ code: 'blob-decrypt' })
  })
})

describe('StorageSpace.publishOwn', () => {
  it('先全部 blob 后 manifest；manifest 可解密且带 blobIds；本地发布记录更新', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav)
    await h.space.ensureDirs()
    const recordBytes = utf8(JSON.stringify({ id: 'r1', text: '记录' }))
    const recordHash = sha256(recordBytes)
    const manifest = makeManifest(
      h.local.deviceId,
      { '笔记/a.md': 'hello', 'img/b.bin': new Uint8Array([1, 2, 3, 250]) },
      { data: { col: { r1: recordHash } } },
    )
    const result = await h.space.publishOwn(manifest, sourcesFor(['hello', new Uint8Array([1, 2, 3, 250]), recordBytes]))
    expect(result.published).toBe(true)
    expect(result.rev).toBe(1)
    expect(result.uploaded).toBe(3)
    expect(result.name).toMatch(/^m-000000000001-[0-9a-f]{8}\.json$/)
    expect(h.local.lastRev).toBe(1)
    expect(h.local.lastHead).toBe(result.name)
    expect(h.local.lastContentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(h.local.blobIds).toEqual({
      [manifest.files['笔记/a.md']!.hash]: h.local.blobIds[manifest.files['笔记/a.md']!.hash],
      [manifest.files['img/b.bin']!.hash]: h.local.blobIds[manifest.files['img/b.bin']!.hash],
      [recordHash]: h.local.blobIds[recordHash],
    })
    // 3 个 blob + 1 个 manifest；最后一个写的是 manifest（先 blob 后 manifest）
    expect(blobObjects(dav)).toHaveLength(3)
    expect(manifestObjects(dav, h.local.deviceId)).toHaveLength(1)
    expect(dav.calls[dav.calls.length - 1]!.method).toBe('PUT')
    expect(new URL(dav.calls[dav.calls.length - 1]!.url).pathname).toContain(`/devices/${h.local.deviceId}/manifests/${result.name}`)
    const manifestKey = h.space.manifestKey(h.local.deviceId, result.name)
    const manifestIdx = dav.calls.findIndex((call) => new URL(call.url).pathname === `/dav/${manifestKey}`)
    const lastBlobPut = Math.max(
      ...dav.calls
        .map((call, index) => (call.method === 'PUT' && new URL(call.url).pathname.includes('/blobs/') ? index : -1))
        .filter((index) => index >= 0),
    )
    expect(manifestIdx).toBeGreaterThan(lastBlobPut)

    const stored = await h.space.listDeviceManifests()
    const self = stored.devices.find((device) => device.deviceId === h.local.deviceId)!
    expect(self.rev).toBe(1)
    expect(self.headName).toBe(result.name)
    expect(self.manifest.prev).toBe('')
    expect(self.manifest.blobIds).toEqual(h.local.blobIds)
    expect(self.manifest.files['笔记/a.md']!.hash).toBe(manifest.files['笔记/a.md']!.hash)
    expect(self.manifest.data['col']!['r1']).toBe(recordHash)
    expect(stored.blocked).toEqual([])
  })

  it('内容不变不发布（不写 manifest、不重传 blob）；内容变了 rev+1 且 prev=上次 head，旧 manifest 保留', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav)
    await h.space.ensureDirs()
    const m1 = makeManifest(h.local.deviceId, { 'a.md': 'v1' })
    const first = await h.space.publishOwn(m1, sourcesFor(['v1']))
    const manifestPuts = () => dav.calls.filter((call) => call.method === 'PUT' && new URL(call.url).pathname.includes('/manifests/')).length
    const putsAfterFirst = dav.calls.filter((call) => call.method === 'PUT').length
    const second = await h.space.publishOwn(m1, sourcesFor(['v1']))
    expect(second.published).toBe(false)
    expect(second.rev).toBe(1)
    expect(second.name).toBe(first.name)
    expect(manifestPuts()).toBe(1)
    expect(dav.calls.filter((call) => call.method === 'PUT').length).toBe(putsAfterFirst)

    const m2 = makeManifest(h.local.deviceId, { 'a.md': 'v2' })
    const third = await h.space.publishOwn(m2, sourcesFor(['v2']))
    expect(third.published).toBe(true)
    expect(third.rev).toBe(2)
    expect(third.uploaded).toBe(1)
    expect(manifestPuts()).toBe(2)
    const stored = await h.space.listDeviceManifests()
    const self = stored.devices.find((device) => device.deviceId === h.local.deviceId)!
    expect(self.rev).toBe(2)
    expect(self.manifest.prev).toBe(first.name)
    expect(manifestObjects(dav, h.local.deviceId)).toHaveLength(2)
  })

  it('本地源缺失 / 哈希不符 → 拒绝发布（blob-source-missing / blob-source-mismatch），发布记录不变', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav)
    await h.space.ensureDirs()
    const m1 = makeManifest(h.local.deviceId, { 'a.md': 'ok' })
    await h.space.publishOwn(m1, sourcesFor(['ok']))
    const before = { rev: h.local.lastRev, head: h.local.lastHead, content: h.local.lastContentHash }
    const manifestCount = manifestObjects(dav, h.local.deviceId).length

    const missing = makeManifest(h.local.deviceId, { 'a.md': 'new-but-missing' })
    await expect(h.space.publishOwn(missing, async () => null)).rejects.toMatchObject({ code: 'blob-source-missing' })
    expect(h.local.lastRev).toBe(before.rev)
    expect(h.local.lastHead).toBe(before.head)
    expect(h.local.lastContentHash).toBe(before.content)
    expect(manifestObjects(dav, h.local.deviceId)).toHaveLength(manifestCount)

    const mismatch = makeManifest(h.local.deviceId, { 'a.md': 'new' })
    await expect(h.space.publishOwn(mismatch, async () => utf8('not-new'))).rejects.toMatchObject({
      code: 'blob-source-mismatch',
    })
    expect(h.local.lastRev).toBe(before.rev)
    expect(manifestObjects(dav, h.local.deviceId)).toHaveLength(manifestCount)
  })

  it('克隆（本机无发布记录但前缀已有自己的 manifest）→ 自动换新 storageDeviceId，旧前缀成为另一台设备', async () => {
    const dav = new MemoryDav()
    const spaceCode = createSpace().spaceCode
    const parsed = parseSpaceCode(spaceCode)
    const a = await makeSpace(dav, { spaceCode })
    await a.space.ensureDirs()
    await a.space.publishOwn(makeManifest(a.local.deviceId, { 'a.md': 'A' }), sourcesFor(['A']))
    const oldId = a.local.deviceId

    // 模拟"插件目录被复制但本机发布记录丢了"：同 deviceId，lastRev=0
    const lost = newStorageDeviceState(parsed.spaceId)
    lost.deviceId = oldId
    const clone = await makeSpace(dav, { spaceCode, local: lost })
    await clone.space.ensureDirs()
    const result = await clone.space.publishOwn(makeManifest(clone.local.deviceId, { 'c.md': 'C' }), sourcesFor(['C']))
    expect(clone.local.deviceId).not.toBe(oldId)
    expect(clone.local.deviceId).toMatch(/^[0-9a-f]{16}$/)
    expect(result.published).toBe(true)
    expect(result.rev).toBe(1)
    expect(manifestObjects(dav, oldId)).toHaveLength(1)
    expect(manifestObjects(dav, clone.local.deviceId)).toHaveLength(1)
    const listing = await clone.space.listDeviceManifests()
    const ids = listing.devices.map((device) => device.deviceId).sort()
    expect(ids).toEqual([oldId, clone.local.deviceId].sort())
  })

  it('前缀 rev 超过本地记录，或同 rev 但本机 lastHead 不在前缀 → 换新身份', async () => {
    const dav = new MemoryDav()
    const spaceCode = createSpace().spaceCode
    const a = await makeSpace(dav, { spaceCode })
    await a.space.ensureDirs()
    const first = await a.space.publishOwn(makeManifest(a.local.deviceId, { 'a.md': 'v1' }), sourcesFor(['v1']))
    const snapshot = JSON.parse(JSON.stringify(a.local)) as StorageLocalDeviceState
    await a.space.publishOwn(makeManifest(a.local.deviceId, { 'a.md': 'v2' }), sourcesFor(['v2']))
    // 另一个持有旧快照的同 id 设备：前缀已有 rev2 > 本地 rev1 → 必须换身份，不能覆盖同一命名空间
    const stale = await makeSpace(dav, { spaceCode, local: snapshot })
    const staleResult = await stale.space.publishOwn(makeManifest(stale.local.deviceId, { 's.md': 'S' }), sourcesFor(['S']))
    expect(stale.local.deviceId).not.toBe(a.local.deviceId)
    expect(staleResult.rev).toBe(1)
    expect(stale.local.lastHead).not.toBe(first.name)

    // 同 rev 但本机记录的 head 文件已不在前缀 → 视为冲突，换身份
    const dav2 = new MemoryDav()
    const b = await makeSpace(dav2, { spaceCode })
    await b.space.ensureDirs()
    await b.space.publishOwn(makeManifest(b.local.deviceId, { 'b.md': 'B' }), sourcesFor(['B']))
    const confused = JSON.parse(JSON.stringify(b.local)) as StorageLocalDeviceState
    confused.lastHead = 'm-000000000001-ffffffff.json'
    const c = await makeSpace(dav2, { spaceCode, local: confused })
    const cResult = await c.space.publishOwn(makeManifest(c.local.deviceId, { 'c.md': 'C' }), sourcesFor(['C']))
    expect(c.local.deviceId).not.toBe(b.local.deviceId)
    expect(cResult.rev).toBe(1)
  })

  it('manifestKeep=3：只保留最近 3 代自己的 manifest；blob 一个都不删', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav, { manifestKeep: 3 })
    await h.space.ensureDirs()
    for (let i = 1; i <= 5; i += 1) {
      const content = `content-${i}`
      const result = await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': content }), sourcesFor([content]))
      expect(result.rev).toBe(i)
    }
    const names = manifestObjects(dav, h.local.deviceId).map((key) => key.slice(key.lastIndexOf('/') + 1)).sort()
    expect(names).toHaveLength(3)
    expect(names.map((name) => name.slice(2, 14))).toEqual(['000000000003', '000000000004', '000000000005'])
    expect(blobObjects(dav)).toHaveLength(5)
  })
})

describe('StorageSpace.listDeviceManifests：head、坏代回退、回滚', () => {
  async function twoDevices(): Promise<{ dav: MemoryDav; spaceCode: string; a: SpaceHarness; b: SpaceHarness }> {
    const dav = new MemoryDav()
    const spaceCode = createSpace().spaceCode
    const a = await makeSpace(dav, { spaceCode })
    await a.space.ensureDirs()
    await a.space.publishOwn(makeManifest(a.local.deviceId, { 'a.md': 'A' }), sourcesFor(['A']))
    const b = await makeSpace(dav, { spaceCode })
    await b.space.ensureDirs()
    const record = utf8(JSON.stringify({ id: 'r1', n: 1 }))
    const manifestB = makeManifest(b.local.deviceId, { 'b.md': 'B' }, { data: { col: { r1: sha256(record) } } })
    await b.space.publishOwn(manifestB, sourcesFor(['B', record]))
    return { dav, spaceCode, a, b }
  }

  it('列出两台设备当前 head（含自己）；observed 更新；空空间 → 空', async () => {
    const empty = await makeSpace(new MemoryDav())
    expect(await empty.space.listDeviceManifests()).toEqual({ devices: [], warnings: [], blocked: [] })
    const { a, b } = await twoDevices()
    const listing = await a.space.listDeviceManifests()
    expect(listing.devices.map((device) => device.deviceId).sort()).toEqual([a.local.deviceId, b.local.deviceId].sort())
    const headB = listing.devices.find((device) => device.deviceId === b.local.deviceId)!
    expect(headB.deviceName).toBe(`设备-${b.local.deviceId.slice(0, 4)}`)
    expect(headB.platform).toBe('desktop')
    expect(headB.rev).toBe(1)
    expect(headB.manifest.files['b.md']!.hash).toBe(sha256(utf8('B')))
    expect(a.local.observed[b.local.deviceId]).toBe(1)
    expect(listing.blocked).toEqual([])
    expect(listing.warnings).toEqual([])
  })

  it('最新代损坏/半截 → 回退上一代并带 manifest-corrupt 告警', async () => {
    const { dav, a, b } = await twoDevices()
    // 给 B 再发一代，然后把新代改成半截垃圾
    await b.space.publishOwn(makeManifest(b.local.deviceId, { 'b.md': 'B2' }), sourcesFor(['B2']))
    const headName = b.local.lastHead
    const key = b.space.manifestKey(b.local.deviceId, headName)
    dav.objects.set(key, { bytes: utf8('{"v":1,"alg":"A256GCM"'), contentType: 'application/json' })
    // a 需要比 observed 更高的 rev 才不被回滚拦截：先清掉 observed
    delete a.local.observed[b.local.deviceId]
    const listing = await a.space.listDeviceManifests()
    const headB = listing.devices.find((device) => device.deviceId === b.local.deviceId)!
    expect(headB.rev).toBe(1)
    expect(headB.headName.startsWith('m-000000000001-')).toBe(true)
    expect(listing.warnings.some((warning) => warning.code === 'manifest-corrupt' && warning.name === headName && warning.detail === 'manifest-format')).toBe(true)
  })

  it('observed 更高 → remote-rollback 进 blocked（不合并旧代）；acceptRollback 后恢复', async () => {
    const { a, b } = await twoDevices()
    a.local.observed[b.local.deviceId] = 9
    const blocked = await a.space.listDeviceManifests()
    expect(blocked.devices.map((device) => device.deviceId)).toEqual([a.local.deviceId])
    expect(blocked.blocked).toEqual([
      { deviceId: b.local.deviceId, deviceName: `设备-${b.local.deviceId.slice(0, 4)}`, rev: 1, observedRev: 9 },
    ])
    await a.space.acceptRollback(b.local.deviceId)
    expect(a.local.observed[b.local.deviceId]).toBeUndefined()
    const recovered = await a.space.listDeviceManifests()
    expect(recovered.devices.map((device) => device.deviceId)).toContain(b.local.deviceId)
    expect(recovered.blocked).toEqual([])
  })

  it('忽略无关对象与不完整设备；全坏设备不出现但告警', async () => {
    const { dav, a, b } = await twoDevices()
    dav.seedDir('bz-sync/v1/whatever')
    dav.seedFile(`bz-sync/v1/${a.parsed.spaceId}/devices/0123456789abcdef/manifests/not-a-manifest.json`, 'x')
    dav.seedFile(`bz-sync/v1/${a.parsed.spaceId}/devices/aaaaaaaaaaaaaaaa/manifests/m-000000000001-abcdef01.json`, 'garbage')
    const listing = await a.space.listDeviceManifests()
    expect(listing.devices.map((device) => device.deviceId)).not.toContain('aaaaaaaaaaaaaaaa')
    expect(listing.devices.map((device) => device.deviceId).sort()).toEqual([a.local.deviceId, b.local.deviceId].sort())
    expect(listing.warnings.some((warning) => warning.code === 'manifest-corrupt' && warning.name === 'm-000000000001-abcdef01.json')).toBe(true)
  })
})

describe('StorageStateStore：持久化与损坏回退', () => {
  it('save/load 往返保留全部字段', async () => {
    const port = new MemoryPort()
    const states = new StorageStateStore(new PluginStore(port, '.obsidian/plugins/bz-sync/.store'))
    const space = createSpace()
    const local = newStorageDeviceState(space.spaceId)
    local.lastRev = 3
    local.lastHead = 'm-000000000003-abcdef01.json'
    local.lastContentHash = 'a'.repeat(64)
    local.blobsSeen = ['b'.repeat(64)]
    local.observed = { '0123456789abcdef': 2 }
    local.blobIds = { ['c'.repeat(64)]: 'd'.repeat(64) }
    local.dirsCreated = ['x/y']
    await states.save({ version: 1, remotes: { cfg1: local } })
    expect(await states.load()).toEqual({ version: 1, remotes: { cfg1: local } })
  })

  it('损坏 JSON / 非对象 → 空；坏字段回退默认；lastHead 不合法 → 清发布记录', async () => {
    const port = new MemoryPort()
    const store = new PluginStore(port, '.obsidian/plugins/bz-sync/.store')
    const states = new StorageStateStore(store)
    await store.writeText('storages.json', '{broken')
    expect(await states.load()).toEqual(emptyStoragesLocal())
    expect(sanitizeStoragesLocal(null)).toEqual(emptyStoragesLocal())
    expect(sanitizeStoragesLocal({ version: 1, remotes: [] })).toEqual(emptyStoragesLocal())

    const space = createSpace()
    await store.writeJson('storages.json', {
      version: 1,
      remotes: {
        cfg1: {
          spaceId: space.spaceId,
          deviceId: 'bad-device',
          lastRev: 5,
          lastHead: 'not-a-manifest.json',
          lastContentHash: 'a'.repeat(64),
          dirsCreated: [1, 'ok', 'ok'],
          blobsSeen: ['bad', 'e'.repeat(64)],
          observed: { bad: 5, '0123456789abcdef': -1, 'fedcba9876543210': 2 },
          blobIds: { x: 'y', ['c'.repeat(64)]: 'd'.repeat(64) },
        },
        '': { spaceId: space.spaceId },
        broken: { spaceId: 'not-a-space', deviceId: '0123456789abcdef' },
      },
    })
    const loaded = await states.load()
    expect(Object.keys(loaded.remotes)).toEqual(['cfg1'])
    const state = loaded.remotes['cfg1']!
    expect(state.spaceId).toBe(space.spaceId)
    expect(state.deviceId).toMatch(/^[0-9a-f]{16}$/)
    expect(state.deviceId).not.toBe('bad-device')
    // lastHead 不合法 → 保留 lastRev（不因重载丢"待重发"进度/换身份），清 lastHead/lastContentHash 强制重新发布
    expect(state.lastRev).toBe(5)
    expect(state.lastHead).toBe('')
    expect(state.lastContentHash).toBe('')
    expect(state.dirsCreated).toEqual(['ok'])
    expect(state.blobsSeen).toEqual(['e'.repeat(64)])
    expect(state.observed).toEqual({ 'fedcba9876543210': 2 })
    expect(state.blobIds).toEqual({ ['c'.repeat(64)]: 'd'.repeat(64) })
  })
})

describe('StorageDeviceTransport', () => {
  it('state/download/getFile/getData 读远端；putFile 只上传 blob；空操作返回成功', async () => {
    const dav = new MemoryDav()
    const spaceCode = createSpace().spaceCode
    const a = await makeSpace(dav, { spaceCode })
    await a.space.ensureDirs()
    const record = utf8(JSON.stringify({ id: 'r1', n: 1 }))
    const manifestA = makeManifest(a.local.deviceId, { 'a.md': 'hello transport' }, { data: { col: { r1: sha256(record) } } })
    await a.space.publishOwn(manifestA, sourcesFor(['hello transport', record]))
    const listing = await a.space.listDeviceManifests()
    const self = listing.devices.find((device) => device.deviceId === a.local.deviceId)!
    const transport = new StorageDeviceTransport(a.space, self)

    const state = await transport.state()
    expect(state.deviceId).toBe(a.local.deviceId)
    expect(state.files['a.md']!.hash).toBe(sha256(utf8('hello transport')))
    expect(await transport.download('a.md')).toEqual(utf8('hello transport'))
    await expect(transport.download('a.md', 'f'.repeat(64))).rejects.toMatchObject({ code: 'hash-mismatch' })
    await expect(transport.download('missing.md')).rejects.toMatchObject({ code: 'remote-file-missing' })
    const slice = await transport.getFile('a.md', 6, 9)
    expect(dec(slice.data)).toBe('transport')
    expect(slice.total).toBe('hello transport'.length)
    expect(slice.hash).toBe(sha256(utf8('hello transport')))
    expect(await transport.getData('col', ['r1', 'missing'])).toEqual({ r1: { id: 'r1', n: 1 } })
    expect(await transport.getData('unknown', ['x'])).toEqual({})

    expect(await transport.lock()).toBe(true)
    await transport.unlock()
    await transport.ping()
    await transport.deleteFile('a.md')
    await transport.putData('col', [{ id: 'r2', record: { x: 1 } }])
    await transport.commit({ peerId: 'p', files: {}, data: {}, dataDeleted: {} })

    const blobCount = blobObjects(dav).length
    await transport.putFile('a.md', utf8('uploaded-only'))
    expect(blobObjects(dav).length).toBe(blobCount + 1)
    // putFile 不改变本轮远端 manifest（本轮末尾才由 publishOwn 发布）
    expect((await transport.state()).files['a.md']!.hash).toBe(sha256(utf8('hello transport')))
    expect(Object.keys((await transport.state()).files)).toEqual(['a.md'])
    transport.close()
  })
})

describe('接受自身回滚（M1）与本地状态原型安全（M2）', () => {
  it('自身命名空间回退 → acceptRollback(self) 后 publishOwn 以更大 rev 重发当前本地内容；不变不重发', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav)
    await h.space.ensureDirs()
    const v1 = makeManifest(h.local.deviceId, { 'a.md': 'v1' })
    const v2 = makeManifest(h.local.deviceId, { 'a.md': 'v2-local' })
    const r1 = await h.space.publishOwn(v1, sourcesFor(['v1']))
    const r2 = await h.space.publishOwn(v2, sourcesFor(['v2-local']))
    expect(r2.rev).toBe(2)
    const selfIdBefore = h.local.deviceId
    // 模拟整库回滚：远端自己的 rev2 对象被删，只剩 rev1
    dav.objects.delete(h.space.manifestKey(h.local.deviceId, r2.name))
    // 本机 observed[self] 已见 rev2（正常同步时会记录）
    h.local.observed[h.local.deviceId] = 2
    const blocked = await h.space.listDeviceManifests()
    expect(blocked.devices).toEqual([])
    expect(blocked.blocked).toEqual([
      { deviceId: h.local.deviceId, deviceName: `设备-${h.local.deviceId.slice(0, 4)}`, rev: 1, observedRev: 2 },
    ])
    await h.space.acceptRollback(h.local.deviceId)
    expect(h.local.observed[h.local.deviceId]).toBeUndefined()
    expect(h.local.lastRev).toBe(2)
    expect(h.local.lastHead).toBe('')
    expect(h.local.lastContentHash).toBe('')
    // 重新发布：不换身份（deviceId 不变），rev = max(lastRev 2, 远端 maxRev 1)+1 = 3，内容仍是本地 v2
    const republished = await h.space.publishOwn(v2, sourcesFor(['v2-local']))
    expect(republished.published).toBe(true)
    expect(republished.rev).toBe(3)
    expect(republished.name).toMatch(/^m-000000000003-[0-9a-f]{8}\.json$/)
    expect(h.local.deviceId).toBe(selfIdBefore)
    const listing = await h.space.listDeviceManifests()
    const self = listing.devices.find((device) => device.deviceId === h.local.deviceId)!
    expect(self.rev).toBe(3)
    expect(self.manifest.files['a.md']!.hash).toBe(sha256(utf8('v2-local')))
    expect(self.manifest.prev).toBe('')
    expect(listing.blocked).toEqual([])
    // 新 manifest 对象在远端存在（rev2 被删后 rev3 是唯一可读的 v2 代）
    expect(dav.objects.has(h.space.manifestKey(h.local.deviceId, republished.name))).toBe(true)
    // 之后内容不变 → 不再重发（rev 保持 3）
    const puts = manifestObjects(dav, h.local.deviceId).length
    const again = await h.space.publishOwn(v2, sourcesFor(['v2-local']))
    expect(again.published).toBe(false)
    expect(again.rev).toBe(3)
    expect(manifestObjects(dav, h.local.deviceId).length).toBe(puts)
  })

  it('本地状态：__proto__/constructor 等保留键的 remotes 条目被丢弃、不污染原型；lastRev>0+lastHead=""（待重发态）重载后保留', async () => {
    const space = createSpace()
    const parsed = parseSpaceCode(space.spaceCode)
    const port = new MemoryPort()
    const store = new PluginStore(port, '.obsidian/plugins/bz-sync/.store')
    const states = new StorageStateStore(store)
    const raw = JSON.parse(
      JSON.stringify({
        version: 1,
        remotes: {
          ['__proto__']: { spaceId: parsed.spaceId, deviceId: '0123456789abcdef' },
          constructor: { spaceId: parsed.spaceId, deviceId: '0123456789abcdef' },
          ok: { spaceId: parsed.spaceId, deviceId: '0123456789abcdef', lastRev: 5, lastHead: '', lastContentHash: '' },
        },
      }),
    ) as unknown
    // 模拟 JSON.parse 得到的 own "__proto__" 键
    expect(Object.hasOwn(raw as object, 'remotes')).toBe(true)
    await store.writeJson('storages.json', raw)
    const loaded = await states.load()
    expect(Object.keys(loaded.remotes)).toEqual(['ok'])
    expect(Object.hasOwn(loaded.remotes, '__proto__')).toBe(false)
    expect(Object.hasOwn(loaded.remotes, 'constructor')).toBe(false)
    expect(Object.getPrototypeOf(loaded.remotes)).toBe(Object.prototype)
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
    const state = loaded.remotes['ok']!
    expect(state.lastRev).toBe(5)
    expect(state.lastHead).toBe('')
    expect(state.lastContentHash).toBe('')
    expect(state.deviceId).toBe('0123456789abcdef')
    expect(state.spaceId).toBe(parsed.spaceId)
  })

  it('M3：待重发态（lastHead=""）下远端同 id 的 rev 已超前 → 仍按克隆换新身份 rev1，不覆盖克隆实例的新代', async () => {
    const dav = new MemoryDav()
    const h = await makeSpace(dav)
    await h.space.ensureDirs()
    const r1 = await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v1' }), sourcesFor(['v1']))
    const r2 = await h.space.publishOwn(makeManifest(h.local.deviceId, { 'a.md': 'v2-clone' }), sourcesFor(['v2-clone']))
    expect(r1.rev).toBe(1)
    expect(r2.rev).toBe(2)
    const oldId = h.local.deviceId
    // 另一个同 id 实例，本地处于"待重发"态：lastRev=1（落后于远端 rev2）、lastHead=''、lastContentHash=''
    const pending = newStorageDeviceState(h.parsed.spaceId)
    pending.deviceId = oldId
    pending.lastRev = 1
    pending.lastHead = ''
    pending.lastContentHash = ''
    const clone = await makeSpace(dav, { spaceCode: h.spaceCode, local: pending })
    const result = await clone.space.publishOwn(makeManifest(clone.local.deviceId, { 'a.md': 'clone-local' }), sourcesFor(['clone-local']))
    // 克隆检测优先：换新身份、rev1，而不是用 rev3 覆盖旧命名空间
    expect(clone.local.deviceId).not.toBe(oldId)
    expect(result.published).toBe(true)
    expect(result.rev).toBe(1)
    expect(manifestObjects(dav, clone.local.deviceId)).toHaveLength(1)
    // 旧命名空间里的克隆实例新代（rev2）未被覆盖：仍是 v2-clone，且 rev1/rev2 都在
    const oldObjects = manifestObjects(dav, oldId)
    expect(oldObjects.some((key) => key.includes('m-000000000002-'))).toBe(true)
    const listing = await clone.space.listDeviceManifests()
    const oldHead = listing.devices.find((device) => device.deviceId === oldId)!
    expect(oldHead.rev).toBe(2)
    expect(oldHead.manifest.files['a.md']!.hash).toBe(sha256(utf8('v2-clone')))
    // 反向确认：maxRev<=lastRev 的待重发仍同 id（M1 行为）——lastRev=2、远端只到 rev1 → 同 id rev3
    const dav2 = new MemoryDav()
    const h2 = await makeSpace(dav2)
    await h2.space.ensureDirs()
    const h2Id = h2.local.deviceId
    const a1 = await h2.space.publishOwn(makeManifest(h2.local.deviceId, { 'a.md': 'v1' }), sourcesFor(['v1']))
    const a2 = await h2.space.publishOwn(makeManifest(h2.local.deviceId, { 'a.md': 'v2' }), sourcesFor(['v2']))
    expect(a1.rev).toBe(1)
    expect(a2.rev).toBe(2)
    dav2.objects.delete(h2.space.manifestKey(h2.local.deviceId, a2.name))
    h2.local.lastHead = ''
    h2.local.lastContentHash = ''
    const sameId = await h2.space.publishOwn(makeManifest(h2.local.deviceId, { 'a.md': 'v2' }), sourcesFor(['v2']))
    expect(sameId.rev).toBe(3)
    expect(h2.local.deviceId).toBe(h2Id)
    expect(h2.local.lastRev).toBe(3)
  })
})
