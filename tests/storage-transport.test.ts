import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import { utf8Encode } from '../src/core/bytes'
import type { StorageManifestPayload } from '../src/platform/storage-manifest'
import type { StorageDeviceHead } from '../src/platform/storage-space'
import { StorageDeviceTransport } from '../src/platform/storage-transport'

/** 只实现传输用到的 space 子集：记录 blob 按 hash 返回，统计并发在途数 */
function fakeSpace(recordMap: Map<string, Uint8Array>) {
  let inFlight = 0
  let maxFlight = 0
  return {
    maxFlight: () => maxFlight,
    async getBlobByHash(hash: string): Promise<Uint8Array> {
      inFlight += 1
      maxFlight = Math.max(maxFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 4))
      inFlight -= 1
      const bytes = recordMap.get(hash)
      if (!bytes) throw new Error('missing')
      return bytes
    },
    async putBlob(bytes: Uint8Array): Promise<{ blobId: string; sha256: string }> {
      return { blobId: sha256(bytes), sha256: sha256(bytes) }
    },
  }
}

function head(manifest: Partial<StorageManifestPayload>): StorageDeviceHead {
  return {
    deviceId: '0123456789abcdef',
    deviceName: 'dev',
    platform: 'desktop',
    rev: 1,
    headKey: 'k',
    headName: 'm-000000000001-aaaaaaaa.json',
    manifest: manifest as StorageManifestPayload,
    warnings: [],
  }
}

function payload(data: Record<string, Record<string, string>>, blobIds: Record<string, string>): Partial<StorageManifestPayload> {
  return {
    protocol: 1,
    deviceId: '0123456789abcdef',
    deviceName: 'dev',
    platform: 'desktop',
    hasServer: true,
    rev: 1,
    files: {},
    data,
    dataDeleted: {},
    blobIds,
  }
}

describe('StorageDeviceTransport（条目 11：记录受控并发 + 打包，失败隔离）', () => {
  it('getData 批内并发不超过上限，缺失记录跳过、损坏记录抛 record-invalid', async () => {
    const records: Record<string, unknown> = { r1: { n: 1 }, r2: { n: 2 }, r3: { n: 3 }, r4: { n: 4 } }
    const recordMap = new Map<string, Uint8Array>()
    const data: Record<string, string> = {}
    const blobIds: Record<string, string> = {}
    for (const [id, record] of Object.entries(records)) {
      const bytes = utf8Encode(JSON.stringify(record))
      const hash = sha256(bytes)
      data[id] = hash
      blobIds[hash] = `c${id}`
      recordMap.set(hash, bytes)
    }
    const space = fakeSpace(recordMap)
    const transport = new StorageDeviceTransport(space as never, head(payload({ col: data }, blobIds)), {
      concurrency: 2,
      batchSize: 2,
    })

    const out = await transport.getData('col', ['r1', 'r2', 'r3', 'r4', 'missing'])
    expect(Object.keys(out).sort()).toEqual(['r1', 'r2', 'r3', 'r4'])
    expect(space.maxFlight()).toBeLessThanOrEqual(2)

    // 损坏记录：塞入非法 JSON
    const badHash = sha256(utf8Encode('not-json'))
    recordMap.set(badHash, utf8Encode('{oops'))
    const badTransport = new StorageDeviceTransport(
      space as never,
      head(payload({ col: { bad: badHash } }, { [badHash]: 'cbad' })),
    )
    await expect(badTransport.getData('col', ['bad'])).rejects.toMatchObject({ code: 'record-invalid' })
  })

  it('空 ids 直接返回空，不发请求', async () => {
    const space = fakeSpace(new Map())
    const transport = new StorageDeviceTransport(space as never, head(payload({}, {})))
    expect(await transport.getData('col', [])).toEqual({})
    expect(space.maxFlight()).toBe(0)
  })
})
