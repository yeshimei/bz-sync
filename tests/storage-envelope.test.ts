import { describe, expect, it } from 'vitest'

import { createSpace, openBlob, sealBlob, ENVELOPE_MAGIC, BLOB_MAGIC } from '../src/platform/storage-crypto'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')

describe('信封压缩算法标记（条目 12）', () => {
  const space = createSpace()

  it('deflate 信封：BZSE1 魔数 + 版本/算法字节；往返解出明文，blobId 仍由明文派生', async () => {
    const plaintext = utf8('重复内容 '.repeat(40))
    const sealed = await sealBlob(space.spaceKey, space.spaceId, plaintext, { alg: 'deflate' })
    expect(hex(sealed.bytes.subarray(0, 5))).toBe(hex(utf8(ENVELOPE_MAGIC)))
    expect(sealed.bytes[5]).toBe(1) // version
    expect(sealed.bytes[6]).toBe(1) // alg=deflate
    const opened = await openBlob(space.spaceKey, space.spaceId, sealed.blobId, sealed.bytes)
    expect(opened).toEqual(plaintext)
  })

  it('缺省 none 产出旧版 BZSB1 信封，旧 blob 兼容读取', async () => {
    const plaintext = utf8('legacy payload')
    const sealed = await sealBlob(space.spaceKey, space.spaceId, plaintext)
    expect(hex(sealed.bytes.subarray(0, 5))).toBe(hex(utf8(BLOB_MAGIC)))
    expect(await openBlob(space.spaceKey, space.spaceId, sealed.blobId, sealed.bytes)).toEqual(plaintext)
  })

  it('deflate 对高重复内容压缩后密文更小；随机内容不报错', async () => {
    const repetitive = utf8('x'.repeat(4000))
    const deflated = await sealBlob(space.spaceKey, space.spaceId, repetitive, { alg: 'deflate' })
    expect(deflated.bytes.length).toBeLessThan(repetitive.length)
    const random = Uint8Array.from({ length: 1000 }, (_, i) => (i * 31 + 7) % 256)
    const r = await sealBlob(space.spaceKey, space.spaceId, random, { alg: 'deflate' })
    expect(await openBlob(space.spaceKey, space.spaceId, r.blobId, r.bytes)).toEqual(random)
  })

  it('解压上限防 zip bomb：超 maxPlaintextBytes → blob-too-large', async () => {
    const bomb = utf8('z'.repeat(20_000))
    const sealed = await sealBlob(space.spaceKey, space.spaceId, bomb, { alg: 'deflate' })
    await expect(
      openBlob(space.spaceKey, space.spaceId, sealed.blobId, sealed.bytes, { maxPlaintextBytes: 1_000 }),
    ).rejects.toMatchObject({ code: 'blob-too-large' })
  })

  it('未知版本 / 未知算法标记 → blob-format；篡改密文 → blob-decrypt', async () => {
    const plaintext = utf8('envelope')
    const sealed = await sealBlob(space.spaceKey, space.spaceId, plaintext, { alg: 'deflate' })
    const badVersion = new Uint8Array(sealed.bytes)
    badVersion[5] = 9
    await expect(openBlob(space.spaceKey, space.spaceId, sealed.blobId, badVersion)).rejects.toMatchObject({ code: 'blob-format' })
    const badAlg = new Uint8Array(sealed.bytes)
    badAlg[6] = 7
    await expect(openBlob(space.spaceKey, space.spaceId, sealed.blobId, badAlg)).rejects.toMatchObject({ code: 'blob-format' })
    const tampered = new Uint8Array(sealed.bytes)
    const last = tampered.length - 1
    tampered[last] = (tampered[last] ?? 0) ^ 0xff
    await expect(openBlob(space.spaceKey, space.spaceId, sealed.blobId, tampered)).rejects.toMatchObject({ code: 'blob-decrypt' })
  })
})
