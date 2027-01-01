import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes as nodeRandom } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { utf8Encode } from '../src/core/bytes'

import {
  blobIdFor,
  createSpace,
  decodeSpaceId,
  formatSpaceCode,
  hkdfSha256,
  hmacSha256,
  isBlobId,
  isValidSpaceId,
  openBlob,
  openBlobIndex,
  openBlobPart,
  parseSpaceCode,
  sealBlob,
  sealBlobIndex,
  sealBlobPart,
  SPACE_CODE_PREFIX,
  StorageCryptoError,
  type SpaceCredentials,
} from '../src/platform/storage-crypto'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const b64urlOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')
const bytesOfHex = (text: string): Buffer => Buffer.from(text, 'hex')

/** 独立实现（Node 原生 crypto），不调用被测实现的任何函数。 */
function nodeHkdf(ikm: Uint8Array, salt: Uint8Array, info: string, length = 32): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(info), length))
}

function fixtureSpace(): SpaceCredentials {
  return {
    spaceId: b64urlOf(Uint8Array.from({ length: 16 }, (_, i) => i + 1)),
    spaceKey: Uint8Array.from({ length: 32 }, (_, i) => i),
  }
}

/** 用 Node AES-256-GCM 构造一条合法 blob 信封（独立于被测的 sealBlob）。 */
function nodeSeal(spaceKey: Uint8Array, spaceId: string, blobId: string, plaintext: Uint8Array): Uint8Array {
  const salt = Buffer.from(spaceId, 'base64url')
  const key = nodeHkdf(spaceKey, salt, `bz-sync/v1/blob-enc|${blobId}`)
  const iv = nodeRandom(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(`bz-sync/v1/blob|${spaceId}|${blobId}`))
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  return new Uint8Array(Buffer.concat([Buffer.from('BZSB1', 'ascii'), iv, ct]))
}

describe('空间码 BZS1', () => {
  it('createSpace 产出 16B spaceId / 32B spaceKey 与固定 71 字符空间码，可往返', () => {
    const space = createSpace()
    expect(space.spaceId).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(space.spaceKey).toHaveLength(32)
    expect(space.spaceCode.startsWith('BZS1.')).toBe(true)
    expect(space.spaceCode).toHaveLength(71)
    expect(space.spaceCode.split('.')).toHaveLength(3)
    expect(space.spaceCode).toBe(formatSpaceCode(space.spaceId, space.spaceKey))
    expect(parseSpaceCode(space.spaceCode)).toEqual({ spaceId: space.spaceId, spaceKey: space.spaceKey })
    expect(SPACE_CODE_PREFIX).toBe('BZS1')
    // 两次创建互不相同
    const other = createSpace()
    expect(other.spaceKey).not.toEqual(space.spaceKey)
    expect(other.spaceId).not.toBe(space.spaceId)
  })

  it('空间码只含 base64url 字符、不带填充', () => {
    for (let i = 0; i < 5; i += 1) {
      const code = createSpace().spaceCode
      expect(code).toMatch(/^BZS1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
      expect(code).not.toContain('=')
      expect(code).not.toContain('+')
      expect(code).not.toContain('/')
    }
  })

  it.each([
    ['空串', ''],
    ['前缀不对', 'BZS2.xyz.abc'],
    ['只有前缀', 'BZS1'],
    ['截断 key', `${fixtureSpace().spaceId}.`],
    ['缺一段', 'BZS1.aaaaaaaaaaaaaaaaaaaaaa'],
    ['多余段', 'BZS1.a.b.c'],
  ])('拒绝非法空间码：%s', (_label, bad) => {
    expect(() => parseSpaceCode(bad)).toThrowError(StorageCryptoError)
    try {
      parseSpaceCode(bad)
    } catch (error) {
      expect((error as StorageCryptoError).code).toBe('space-code-invalid')
    }
  })

  it('拒绝截断/加字符/空白/非法字符/非规范 base64url 的空间码', () => {
    const { spaceId, spaceKey } = fixtureSpace()
    const code = formatSpaceCode(spaceId, spaceKey)
    const bad = [
      code.slice(0, -1),
      `${code}A`,
      ` ${code}`,
      `${code} `,
      `${code}\n`,
      code.replace('BZS1.', 'BZS1. '),
      code.replace('.', '..'),
      `BZS1.${spaceId}.${code.split('.')[2]!.replace(/[A-Za-z0-9_-]/g, '+')}`,
      // 22 字符但最后一个字符的低 2 位非零 → 不是规范 base64url（解码后重编码会变）
      `BZS1.${'A'.repeat(21)}B.${code.split('.')[2]}`,
      // 43 字符 key 的最后一个字符低 2 位非零 → 非规范
      `BZS1.${spaceId}.${'A'.repeat(42)}B`,
    ]
    for (const badCode of bad) {
      expect(() => parseSpaceCode(badCode), JSON.stringify(badCode)).toThrowError(StorageCryptoError)
    }
    // 规范编码（全 A）其实合法：不是靠字符名单假拒
    expect(() => parseSpaceCode(`BZS1.${'A'.repeat(22)}.${'A'.repeat(43)}`)).not.toThrow()
  })

  it('formatSpaceCode 校验输入；isValidSpaceId / decodeSpaceId / isBlobId 各自严格', () => {
    const { spaceId, spaceKey } = fixtureSpace()
    expect(isValidSpaceId(spaceId)).toBe(true)
    expect(isValidSpaceId('short')).toBe(false)
    expect(isValidSpaceId(42)).toBe(false)
    expect(decodeSpaceId(spaceId)).toEqual(new Uint8Array(Buffer.from(spaceId, 'base64url')))
    expect(() => decodeSpaceId('short')).toThrowError(StorageCryptoError)
    expect(() => formatSpaceCode('short', spaceKey)).toThrowError(StorageCryptoError)
    expect(() => formatSpaceCode(spaceId, new Uint8Array(31))).toThrowError(StorageCryptoError)
    expect(isValidSpaceId(spaceId.replace(/.$/, '+'))).toBe(false)
    expect(isBlobId('a'.repeat(64))).toBe(true)
    expect(isBlobId('A'.repeat(64))).toBe(false)
    expect(isBlobId('a'.repeat(63))).toBe(false)
    expect(isBlobId('g'.repeat(64))).toBe(false)
    expect(isBlobId(null)).toBe(false)
  })
})

describe('HKDF / HMAC（手写，与 Node 独立向量对照）', () => {
  it('RFC 5869 测试向量 #1（42 字节输出，覆盖多块 expand）', async () => {
    const ikm = Buffer.alloc(22, 0x0b)
    const salt = bytesOfHex('000102030405060708090a0b0c')
    const info = bytesOfHex('f0f1f2f3f4f5f6f7f8f9')
    const okm = await hkdfSha256(ikm, salt, info, 42)
    expect(hexOf(okm)).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    )
  })

  it('与应用层 info/salt 的 Node hkdfSync 结果一致', async () => {
    const { spaceId, spaceKey } = fixtureSpace()
    const salt = Buffer.from(spaceId, 'base64url')
    for (const info of ['bz-sync/v1/blob-id', 'bz-sync/v1/manifest', 'bz-sync/v1/blob-enc|deadbeef']) {
      const ours = await hkdfSha256(spaceKey, salt, utf8(info), 32)
      const expected = nodeHkdf(spaceKey, salt, info, 32)
      expect(hexOf(ours)).toBe(expected.toString('hex'))
      expect(ours).toHaveLength(32)
    }
    // 不同 info / salt 得到不同结果
    const a = await hkdfSha256(spaceKey, salt, utf8('bz-sync/v1/blob-id'), 32)
    const b = await hkdfSha256(spaceKey, salt, utf8('bz-sync/v1/manifest'), 32)
    expect(a).not.toEqual(b)
    const c = await hkdfSha256(spaceKey, new Uint8Array(16), utf8('bz-sync/v1/blob-id'), 32)
    expect(a).not.toEqual(c)
  })

  it('空 salt 按 RFC 5869 视为 32 个零字节（与 Node hkdfSync 一致，RFC 5869 测试向量 #3）', async () => {
    const ikm = Buffer.alloc(22, 0x0b)
    const ours = await hkdfSha256(ikm, new Uint8Array(0), new Uint8Array(0), 42)
    expect(hexOf(ours)).toBe(
      '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8',
    )
    const node = Buffer.from(hkdfSync('sha256', ikm, Buffer.alloc(0), Buffer.alloc(0), 42))
    expect(hexOf(ours)).toBe(node.toString('hex'))
    // 等价于显式 32 字节全零 salt
    expect(hexOf(await hkdfSha256(ikm, new Uint8Array(32), new Uint8Array(0), 42))).toBe(hexOf(ours))
  })

  it('hmacSha256 与 Node createHmac 一致，支持多段拼接', async () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => 255 - i)
    const a = utf8('hello ')
    const b = utf8('world')
    const ours = await hmacSha256(key, a, b)
    expect(hexOf(ours)).toBe(createHmac('sha256', key).update(a).update(b).digest('hex'))
    expect(ours).toHaveLength(32)
  })

  it('WebCrypto 不可用时报 crypto-unavailable，不吞成解密错', async () => {
    const { spaceId, spaceKey } = fixtureSpace()
    const { blobId, bytes } = await sealBlob(spaceKey, spaceId, utf8('x'))
    const original = Object.getOwnPropertyDescriptor(globalThis.window, 'crypto')
    const originalGlobal = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    Object.defineProperty(globalThis.window, 'crypto', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true })
    try {
      await expect(openBlob(spaceKey, spaceId, blobId, bytes)).rejects.toMatchObject({ code: 'crypto-unavailable' })
    } finally {
      if (original) Object.defineProperty(globalThis.window, 'crypto', original)
      if (originalGlobal) Object.defineProperty(globalThis, 'crypto', originalGlobal)
    }
    await expect(openBlob(spaceKey, spaceId, blobId, bytes)).resolves.toEqual(utf8('x'))
  })
})

describe('blobId（带密钥 HMAC 内容地址）', () => {
  const { spaceId, spaceKey } = fixtureSpace()
  const salt = Buffer.from(spaceId, 'base64url')

  it('与独立 HMAC(K_blobid, plaintext) 结果一致', async () => {
    const plaintext = utf8('hello blob 世界')
    const kBlobId = nodeHkdf(spaceKey, salt, 'bz-sync/v1/blob-id')
    const expected = createHmac('sha256', kBlobId).update(plaintext).digest('hex')
    const id = await blobIdFor(spaceKey, spaceId, plaintext)
    expect(id).toBe(expected)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
  })

  it('同明文同址；换 key / 换 spaceId / 换明文都换址；不泄露明文', async () => {
    const plaintext = utf8('the quick brown fox')
    const id = await blobIdFor(spaceKey, spaceId, plaintext)
    expect(await blobIdFor(spaceKey, spaceId, utf8('the quick brown fox'))).toBe(id)
    const otherKey = new Uint8Array(spaceKey)
    otherKey[0] = otherKey[0]! ^ 0xff
    expect(await blobIdFor(otherKey, spaceId, plaintext)).not.toBe(id)
    const otherSpace = b64urlOf(new Uint8Array(16).fill(9))
    expect(await blobIdFor(spaceKey, otherSpace, plaintext)).not.toBe(id)
    expect(await blobIdFor(spaceKey, spaceId, utf8('the quick brown fax'))).not.toBe(id)
    // 地址是 hex，不是明文的 hex/base64，也不等于裸 SHA-256
    expect(id).not.toContain(hexOf(plaintext))
    expect(id).not.toContain(Buffer.from(plaintext).toString('base64').replace(/=+$/, '').toLowerCase())
    expect(id).not.toBe(createHmac('sha256', Buffer.from('')).update(plaintext).digest('hex'))
  })

  it('非法 key / spaceId 抛 space-code-invalid', async () => {
    await expect(blobIdFor(new Uint8Array(31), spaceId, utf8('x'))).rejects.toMatchObject({
      code: 'space-code-invalid',
    })
    await expect(blobIdFor(spaceKey, 'short', utf8('x'))).rejects.toMatchObject({ code: 'space-code-invalid' })
  })
})

describe('blob 信封 BZSB1（AES-256-GCM）', () => {
  const { spaceId, spaceKey } = fixtureSpace()
  const salt = Buffer.from(spaceId, 'base64url')
  const plaintext = utf8('笔记正文：不要进对象名')

  it('sealBlob：魔数 + 12B IV + 密文+tag；Node 独立解密得到明文，blobId 与 AAD 口径正确', async () => {
    const { blobId, bytes } = await sealBlob(spaceKey, spaceId, plaintext)
    expect(hexOf(bytes.subarray(0, 5))).toBe(hexOf(utf8('BZSB1')))
    expect(bytes[0]).toBe(0x42)
    expect(bytes.length).toBe(5 + 12 + plaintext.length + 16)
    const iv = bytes.subarray(5, 17)
    const ct = bytes.subarray(17)
    // blobId 独立计算
    const kBlobId = nodeHkdf(spaceKey, salt, 'bz-sync/v1/blob-id')
    expect(blobId).toBe(createHmac('sha256', kBlobId).update(plaintext).digest('hex'))
    // Node 解
    const kBlob = nodeHkdf(spaceKey, salt, `bz-sync/v1/blob-enc|${blobId}`)
    const decipher = createDecipheriv('aes-256-gcm', kBlob, iv)
    decipher.setAAD(Buffer.from(`bz-sync/v1/blob|${spaceId}|${blobId}`))
    decipher.setAuthTag(ct.subarray(ct.length - 16))
    const out = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()])
    expect(new Uint8Array(out)).toEqual(plaintext)
    // 密文里没有明文
    expect(Buffer.from(bytes).includes(Buffer.from(plaintext))).toBe(false)
    // 自己也能解
    expect(await openBlob(spaceKey, spaceId, blobId, bytes)).toEqual(plaintext)
  })

  it('Node 独立加密的信封 openBlob 能解（跨实现向量）；同明文两次 seal 地址同但密文不同', async () => {
    const id = await blobIdFor(spaceKey, spaceId, plaintext)
    const nodeEnvelope = nodeSeal(spaceKey, spaceId, id, plaintext)
    expect(await openBlob(spaceKey, spaceId, id, nodeEnvelope)).toEqual(plaintext)

    const first = await sealBlob(spaceKey, spaceId, plaintext)
    const second = await sealBlob(spaceKey, spaceId, plaintext)
    expect(first.blobId).toBe(second.blobId)
    expect(hexOf(first.bytes)).not.toBe(hexOf(second.bytes))
    expect(hexOf(first.bytes.subarray(5, 17))).not.toBe(hexOf(second.bytes.subarray(5, 17)))
  })

  it('空明文可加密解密（地址由 HMAC 决定）', async () => {
    const empty = new Uint8Array(0)
    const { blobId, bytes } = await sealBlob(spaceKey, spaceId, empty)
    expect(bytes.length).toBe(5 + 12 + 16)
    expect(await openBlob(spaceKey, spaceId, blobId, bytes)).toEqual(new Uint8Array(0))
    expect(blobId).toBe(createHmac('sha256', nodeHkdf(spaceKey, salt, 'bz-sync/v1/blob-id')).update(empty).digest('hex'))
  })

  it('错 key / 错 spaceId → blob-decrypt（AAD 与密钥都绑定）', async () => {
    const { blobId, bytes } = await sealBlob(spaceKey, spaceId, plaintext)
    const wrongKey = new Uint8Array(spaceKey)
    wrongKey[31] = wrongKey[31]! ^ 1
    await expect(openBlob(wrongKey, spaceId, blobId, bytes)).rejects.toMatchObject({ code: 'blob-decrypt' })
    const otherSpace = b64urlOf(new Uint8Array(16).fill(7))
    await expect(openBlob(spaceKey, otherSpace, blobId, bytes)).rejects.toMatchObject({ code: 'blob-decrypt' })
    // 错误的 blobId（格式合法）也会因 AAD/密钥不同而解不开
    await expect(openBlob(spaceKey, spaceId, 'f'.repeat(64), bytes)).rejects.toMatchObject({ code: 'blob-decrypt' })
  })

  it('篡改 IV / 密文 / tag 任一字节 → blob-decrypt', async () => {
    const { blobId, bytes } = await sealBlob(spaceKey, spaceId, plaintext)
    for (const index of [5, 16, 17, bytes.length - 20, bytes.length - 17, bytes.length - 1]) {
      const tampered = new Uint8Array(bytes)
      tampered[index] = tampered[index]! ^ 0x01
      await expect(openBlob(spaceKey, spaceId, blobId, tampered), `byte ${index}`).rejects.toMatchObject({
        code: 'blob-decrypt',
      })
    }
  })

  it('坏魔数 / 过短 / 空 → blob-format；blobId 格式非法 → blob-format', async () => {
    const { blobId, bytes } = await sealBlob(spaceKey, spaceId, plaintext)
    const badMagic = new Uint8Array(bytes)
    badMagic[0] = 0x43
    await expect(openBlob(spaceKey, spaceId, blobId, badMagic)).rejects.toMatchObject({ code: 'blob-format' })
    await expect(openBlob(spaceKey, spaceId, blobId, new Uint8Array(0))).rejects.toMatchObject({
      code: 'blob-format',
    })
    await expect(openBlob(spaceKey, spaceId, blobId, bytes.subarray(0, 20))).rejects.toMatchObject({
      code: 'blob-format',
    })
    await expect(openBlob(spaceKey, spaceId, 'xyz', bytes)).rejects.toMatchObject({ code: 'blob-format' })
    await expect(openBlob(spaceKey, spaceId, 'A'.repeat(64), bytes)).rejects.toMatchObject({ code: 'blob-format' })
  })

  it('解密成功但地址与给定 blobId 不符 → blob-hash-mismatch（用 Node 按另一个 id 的密钥/AAD 造）', async () => {
    const realId = await blobIdFor(spaceKey, spaceId, plaintext)
    const otherPlain = utf8('another content')
    const claimedId = await blobIdFor(spaceKey, spaceId, otherPlain)
    expect(claimedId).not.toBe(realId)
    // 用 claimedId 的 key/AAD 加密 plaintext → 解密成功，但重算地址是 realId ≠ claimedId
    const forged = nodeSeal(spaceKey, spaceId, claimedId, plaintext)
    await expect(openBlob(spaceKey, spaceId, claimedId, forged)).rejects.toMatchObject({
      code: 'blob-hash-mismatch',
    })
  })

  it('大小上限：超限加密/解密都报 blob-too-large（默认 64MiB，可用 limitBytes 注入小上限）', async () => {
    const small = utf8('123456789')
    await expect(sealBlob(spaceKey, spaceId, small, { limitBytes: 8 })).rejects.toMatchObject({
      code: 'blob-too-large',
    })
    const sealed = await sealBlob(spaceKey, spaceId, small, { limitBytes: 9 })
    expect(await openBlob(spaceKey, spaceId, sealed.blobId, sealed.bytes, { limitBytes: 9 })).toEqual(small)
    await expect(
      openBlob(spaceKey, spaceId, sealed.blobId, sealed.bytes, { limitBytes: 8 }),
    ).rejects.toMatchObject({ code: 'blob-too-large' })
    // 默认上限 = 64MiB：刚好超过上限的输入直接拒绝（不真的去加密 64MiB）
    await expect(sealBlob(spaceKey, spaceId, new Uint8Array(64 * 1024 * 1024 + 1))).rejects.toMatchObject({
      code: 'blob-too-large',
    })
  })
})

describe('分块信封：part / index（条目 10）', () => {
  const blobA = 'a'.repeat(64)
  const blobB = 'b'.repeat(64)

  it('part 往返一致；AAD 绑定 part 序号与 blobId：换序号/换 blob 均解密失败', async () => {
    const { spaceKey, spaceId } = fixtureSpace()
    const plaintext = utf8('chunk-payload-0123456789')
    const { bytes } = await sealBlobPart(spaceKey, spaceId, blobA, 3, plaintext, { alg: 'none' })

    await expect(openBlobPart(spaceKey, spaceId, blobA, 3, bytes)).resolves.toEqual(plaintext)
    // 换 part 序号 → AAD 不符
    await expect(openBlobPart(spaceKey, spaceId, blobA, 4, bytes)).rejects.toMatchObject({ code: 'blob-decrypt' })
    // 换 blobId → AAD 不符
    await expect(openBlobPart(spaceKey, spaceId, blobB, 3, bytes)).rejects.toMatchObject({ code: 'blob-decrypt' })
  })

  it('part 复用 BZSE1 压缩标记：deflate 往返；未知算法标记 → blob-format', async () => {
    const { spaceKey, spaceId } = fixtureSpace()
    const plaintext = utf8('repeat'.repeat(40))
    const { bytes } = await sealBlobPart(spaceKey, spaceId, blobA, 0, plaintext, { alg: 'deflate' })
    await expect(openBlobPart(spaceKey, spaceId, blobA, 0, bytes)).resolves.toEqual(plaintext)

    const bad = new Uint8Array(bytes)
    bad[6] = 7 // 未知 alg
    await expect(openBlobPart(spaceKey, spaceId, blobA, 0, bad)).rejects.toMatchObject({ code: 'blob-format' })
  })

  it('index 往返一致；篡改密文 → blob-decrypt；跨 blobId 打不开', async () => {
    const { spaceKey, spaceId } = fixtureSpace()
    const json = utf8Encode(JSON.stringify({ v: 1, totalLength: 16 }))
    const { bytes } = await sealBlobIndex(spaceKey, spaceId, blobA, json)
    await expect(openBlobIndex(spaceKey, spaceId, blobA, bytes)).resolves.toEqual(json)
    await expect(openBlobIndex(spaceKey, spaceId, blobB, bytes)).rejects.toMatchObject({ code: 'blob-decrypt' })

    const tampered = new Uint8Array(bytes)
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff
    await expect(openBlobIndex(spaceKey, spaceId, blobA, tampered)).rejects.toMatchObject({ code: 'blob-decrypt' })
  })
})
