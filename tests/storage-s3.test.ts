import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import type { Manifest } from '../src/core/types'
import { createSpace, parseSpaceCode } from '../src/platform/storage-crypto'
import { S3Store } from '../src/platform/s3-store'
import { newStorageDeviceState, StorageSpace, StorageStateStore, type StorageLocalDeviceState } from '../src/platform/storage-space'
import { PluginStore } from '../src/platform/storage'
import { MemoryPort } from './helpers/memory-port'
import { MemoryS3 } from './helpers/memory-s3'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

function s3StoreFor(s3: MemoryS3): S3Store {
  return new S3Store({
    endpoint: s3.endpoint,
    region: s3.region,
    bucket: s3.bucket,
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
    http: s3.http,
    now: () => 1_700_000_009_999,
    retry: { retries: 0 },
  })
}

function manifestFor(deviceId: string, path: string, bytes: Uint8Array): Manifest {
  return {
    protocol: 1,
    deviceId,
    deviceName: 'S3-A',
    platform: 'desktop',
    hasServer: false,
    rev: 1,
    files: { [path]: { hash: sha256(bytes), size: bytes.length, mtime: 1 } },
    data: {},
    dataDeleted: {},
  }
}

describe('StorageSpace over S3', () => {
  it('ensureDirs 不产生任何请求（S3 无目录）；prefix 拼进 key；publishOwn 先 blob 后 manifest；listDeviceManifests/getBlobByHash 可读回；不变不重发', async () => {
    const s3 = new MemoryS3()
    const spaceCode = createSpace().spaceCode
    const parsed = parseSpaceCode(spaceCode)
    const local = newStorageDeviceState(parsed.spaceId)
    const space = new StorageSpace({
      store: s3StoreFor(s3),
      configId: 's3one',
      spaceCode,
      prefix: 'team/vault',
      local,
      saveLocal: async () => {},
      now: () => 1_700_000_009_999,
    })
    const callsBefore = s3.calls.length
    await space.ensureDirs()
    expect(s3.calls.length).toBe(callsBefore)
    expect(local.dirsCreated).toEqual([])

    const bytes = utf8('hello s3 space')
    const manifest = manifestFor(local.deviceId, 'a.md', bytes)
    const result = await space.publishOwn(manifest, async (hash) => (hash === sha256(bytes) ? bytes : null))
    expect(result.published).toBe(true)
    expect(result.rev).toBe(1)
    const root = `team/vault/bz-sync/v1/${parsed.spaceId}`
    const blobId = local.blobIds[sha256(bytes)]!
    expect(blobId).toMatch(/^[0-9a-f]{64}$/)
    const keys = [...s3.objects.keys()].sort()
    expect(keys).toContain(`${root}/blobs/${blobId}`)
    expect(keys.some((key) => key.startsWith(`${root}/devices/${local.deviceId}/manifests/m-000000000001-`))).toBe(true)
    expect(keys.every((key) => !key.endsWith('/'))).toBe(true)
    // 先 blob 后 manifest：最后一次 PUT 是 manifest
    const puts = s3.calls.filter((call) => call.method === 'PUT')
    expect(puts[puts.length - 1]!.url).toContain(`/devices/${local.deviceId}/manifests/m-000000000001-`)
    expect(puts.slice(0, -1).every((call) => call.url.includes('/blobs/'))).toBe(true)

    const listing = await space.listDeviceManifests()
    expect(listing.devices.map((device) => device.deviceId)).toEqual([local.deviceId])
    expect(listing.devices[0]!.manifest.files['a.md']!.hash).toBe(sha256(bytes))
    expect(listing.devices[0]!.manifest.blobIds?.[sha256(bytes)]).toBe(blobId)
    expect(await space.getBlobByHash(sha256(bytes), listing.devices[0]!.manifest.blobIds)).toEqual(bytes)
    expect(await space.getBlob(blobId, sha256(bytes))).toEqual(bytes)

    const putsBefore = s3.calls.filter((call) => call.method === 'PUT').length
    const again = await space.publishOwn(manifest, async () => bytes)
    expect(again.published).toBe(false)
    expect(again.rev).toBe(1)
    expect(s3.calls.filter((call) => call.method === 'PUT').length).toBe(putsBefore)
  })

  it('本地状态 .store/storages.json 往返后继续增量发布（同 storageDeviceId、rev 递增）', async () => {
    const s3 = new MemoryS3()
    const spaceCode = createSpace().spaceCode
    const parsed = parseSpaceCode(spaceCode)
    const port = new MemoryPort()
    const states = new StorageStateStore(new PluginStore(port, '.obsidian/plugins/bz-sync/.store'))
    const store = s3StoreFor(s3)
    const local = newStorageDeviceState(parsed.spaceId)
    const saveLocal = async (): Promise<void> => {
      await states.save({ version: 1, remotes: { s3one: local } })
    }
    const space = new StorageSpace({ store, configId: 's3one', spaceCode, local, saveLocal, now: () => 1_700_000_009_999 })
    const v1 = utf8('v1')
    expect((await space.publishOwn(manifestFor(local.deviceId, 'a.md', v1), async () => v1)).rev).toBe(1)
    const deviceId = local.deviceId

    // 模拟重载：从 storages.json 读回本地状态，继续用同一设备身份发布 rev2
    const loaded = await states.load()
    const reloaded: StorageLocalDeviceState = loaded.remotes['s3one']!
    expect(reloaded.deviceId).toBe(deviceId)
    expect(reloaded.lastRev).toBe(1)
    const space2 = new StorageSpace({
      store,
      configId: 's3one',
      spaceCode,
      local: reloaded,
      saveLocal: async () => {
        await states.save({ version: 1, remotes: { s3one: reloaded } })
      },
      now: () => 1_700_000_019_999,
    })
    const v2 = utf8('v2')
    const second = await space2.publishOwn(manifestFor(reloaded.deviceId, 'a.md', v2), async () => v2)
    expect(second.published).toBe(true)
    expect(second.rev).toBe(2)
    expect(reloaded.deviceId).toBe(deviceId)
    expect(reloaded.lastHead).toBe(second.name)
    const listing = await space2.listDeviceManifests()
    const head = listing.devices.find((device) => device.deviceId === deviceId)!
    expect(head.rev).toBe(2)
    expect(head.manifest.files['a.md']!.hash).toBe(sha256(v2))
    expect(await space2.getBlobByHash(sha256(v2), head.manifest.blobIds)).toEqual(v2)
  })
})
