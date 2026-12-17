import { hkdfSync } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  HUB_KEY_LABEL,
  deriveHubKey,
  deriveHubKeys,
  hkdfSha256,
  hubBlobId,
  openHubBlob,
  sealHubBlob,
} from '../src/core/hub-crypto'

/** 独立期望值：Node 自带 hkdf / base64url，不调用被测实现。 */
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')

const vk = Uint8Array.from({ length: 32 }, (_, i) => i)

describe('hub HKDF-SHA256', () => {
  it('matches RFC 5869 Test Case 1 (L = 42)', async () => {
    const ikm = new Uint8Array(22).fill(0x0b)
    const salt = Buffer.from('000102030405060708090a0b0c', 'hex')
    const info = Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex')
    const okm = await hkdfSha256(ikm, salt, info, 42)
    expect(hex(okm)).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    )
  })

  it('derives the five design labels with empty salt and 32 bytes', async () => {
    const expected = {
      blob: 'xp6G6JM8u82obwop0ZuBFLq0u8ZHbS73dSyHN7tSmT8',
      blobNonce: 'YpblKCwIp3wh5w_9s4RmzPPF0Uw5ybYVpU-Wx7qRK2U',
      meta: 'TfN7tfJLTjCD1aJpSnP6WpXm4kWyzMdyedOAugDdBSU',
      key: 'yntcXOjXacBB5boiKnXwMMp3aVqjJZeWYam3D7bLnis',
      vaultMeta: 'eDKpyfpt7B6Q0FaijHigv0pa7AG1SCfjq_7qibmD7mI',
    }
    const keys = await deriveHubKeys(vk)
    for (const name of ['blob', 'blobNonce', 'meta', 'key', 'vaultMeta'] as const) {
      expect(keys[name].length).toBe(32)
      expect(b64url(keys[name])).toBe(expected[name])
    }
    expect(await deriveHubKey(vk, HUB_KEY_LABEL.blob)).toEqual(keys.blob)
    expect(new Set(Object.values(keys).map(b64url)).size).toBe(5)
  })

  it('supports 1/16/32/64 byte outputs, matches node hkdfSync, and prefixes stay stable', async () => {
    const label = HUB_KEY_LABEL.blob
    for (const length of [1, 16, 32, 64, 100]) {
      const expected = Buffer.from(
        hkdfSync('sha256', Buffer.from(vk), Buffer.alloc(0), Buffer.from(label), length),
      )
      const actual = await hkdfSha256(vk, new Uint8Array(0), label, length)
      expect(actual.length).toBe(length)
      expect(actual).toEqual(new Uint8Array(expected))
    }
    expect(b64url(await deriveHubKey(vk, label, 16))).toBe('xp6G6JM8u82obwop0ZuBFA')
    expect(b64url(await deriveHubKey(vk, label, 64))).toBe(
      'xp6G6JM8u82obwop0ZuBFLq0u8ZHbS73dSyHN7tSmT8DYbVQDAqA8kGxf_BARU0oVdNOT3bjZrbdfku21rpF1A',
    )
    const long = await deriveHubKey(vk, label, 64)
    expect(long.subarray(0, 32)).toEqual(await deriveHubKey(vk, label))
  })

  it('treats an omitted / empty salt as 32 zero bytes (RFC 5869)', async () => {
    const info = 'bz-sync/hub/v1/blob'
    const zeroSalt = await hkdfSha256(vk, new Uint8Array(32), info, 32)
    const emptySalt = await hkdfSha256(vk, new Uint8Array(0), info, 32)
    const noSalt = await hkdfSha256(vk, undefined, info, 32)
    expect(emptySalt).toEqual(zeroSalt)
    expect(noSalt).toEqual(zeroSalt)
    expect(noSalt).toEqual(await deriveHubKey(vk, HUB_KEY_LABEL.blob))
  })

  it('rejects bad vk length and out-of-range output lengths', async () => {
    await expect(deriveHubKey(new Uint8Array(31), HUB_KEY_LABEL.blob)).rejects.toThrow('bad-vault-key')
    await expect(deriveHubKeys(new Uint8Array(33))).rejects.toThrow('bad-vault-key')
    await expect(hkdfSha256(vk, undefined, 'x', 0)).rejects.toThrow('hkdf-bad-length')
    await expect(hkdfSha256(vk, undefined, 'x', 8161)).rejects.toThrow('hkdf-bad-length')
    await expect(hkdfSha256(vk, undefined, 'x', 1.5)).rejects.toThrow('hkdf-bad-length')
    // RFC 5869 upper bound 255 * HashLen is allowed.
    const max = await hkdfSha256(vk, undefined, 'x', 255 * 32)
    expect(max.length).toBe(255 * 32)
  })
})

/** 16B vaultId 的 base64url：独立期望值用 Node 编码算。 */
const vaultId = b64url(Uint8Array.from({ length: 16 }, (_, i) => i))
const otherVaultId = b64url(Uint8Array.from({ length: 16 }, (_, i) => i + 100))
const plain = new TextEncoder().encode('hello hub')

describe('hub blob envelope', () => {
  it('seals to the independently precomputed BZB1 vector and opens it back', async () => {
    const sealed = await sealHubBlob(vk, vaultId, plain)
    expect(b64url(sealed.bytes)).toBe(
      'QlpCMQALLRA_RiXZwKLSLWV_-cAGy0q-D1UEtRWmWsJJrYAwqwggMjyO',
    )
    expect(sealed.blobId).toBe('kJIuVC_6sFxQf0zeiWAL2nyVJquy3ub0exfgK-wefhA')
    expect(hubBlobId(sealed.bytes)).toBe(sealed.blobId)
    // "BZB1" + flags 0
    expect(Array.from(sealed.bytes.subarray(0, 5))).toEqual([0x42, 0x5a, 0x42, 0x31, 0])
    expect(await openHubBlob(vk, vaultId, sealed.bytes)).toEqual(plain)
  })

  it('is deterministic per (vk, vault, plaintext) but differs across vaults and plaintexts', async () => {
    const a = await sealHubBlob(vk, vaultId, plain)
    const b = await sealHubBlob(vk, vaultId, plain)
    expect(a.bytes).toEqual(b.bytes)
    expect(a.blobId).toBe(b.blobId)

    const otherVault = await sealHubBlob(vk, otherVaultId, plain)
    expect(otherVault.blobId).not.toBe(a.blobId)
    await expect(openHubBlob(vk, otherVaultId, a.bytes)).rejects.toThrow('blob-decrypt-failed')
    await expect(openHubBlob(vk, vaultId, otherVault.bytes)).rejects.toThrow('blob-decrypt-failed')

    const otherPlain = await sealHubBlob(vk, vaultId, new TextEncoder().encode('hello hub!'))
    expect(otherPlain.blobId).not.toBe(a.blobId)

    const wrongVk = Uint8Array.from({ length: 32 }, (_, i) => 255 - i)
    const otherKey = await sealHubBlob(wrongVk, vaultId, plain)
    expect(otherKey.blobId).not.toBe(a.blobId)
    await expect(openHubBlob(wrongVk, vaultId, a.bytes)).rejects.toThrow('blob-decrypt-failed')
  })

  it('round-trips empty and binary plaintexts (empty-file vector)', async () => {
    const empty = await sealHubBlob(vk, vaultId, new Uint8Array(0))
    expect(empty.blobId).toBe('ty-Um7WaI0B2jaHouB6Paj1VY44CnVxgXWHMXQK_o8Y')
    // header(5) + nonce(12) + tag(16), no ciphertext bytes
    expect(empty.bytes.length).toBe(4 + 1 + 12 + 16)
    expect(await openHubBlob(vk, vaultId, empty.bytes)).toEqual(new Uint8Array(0))

    const bin = Uint8Array.from([0, 255, 1, 254, 2, 253])
    const sealed = await sealHubBlob(vk, vaultId, bin)
    expect(await openHubBlob(vk, vaultId, sealed.bytes)).toEqual(bin)
  })

  it('rejects 1-byte tampering anywhere, truncation and a bad header', async () => {
    const sealed = await sealHubBlob(vk, vaultId, plain)
    for (const index of [0, 3, 4, 5, 16, 17, 20, sealed.bytes.length - 1]) {
      const tampered = sealed.bytes.slice()
      tampered[index] = (tampered[index] ?? 0) ^ 1
      await expect(openHubBlob(vk, vaultId, tampered)).rejects.toThrow()
    }
    // Dropping the last byte still leaves a well-formed header, so GCM authentication fails.
    await expect(openHubBlob(vk, vaultId, sealed.bytes.slice(0, -1))).rejects.toThrow(
      'blob-decrypt-failed',
    )
    await expect(openHubBlob(vk, vaultId, sealed.bytes.slice(0, 17))).rejects.toThrow(
      'bad-blob-envelope',
    )
    const badFlag = sealed.bytes.slice()
    badFlag[4] = 1
    await expect(openHubBlob(vk, vaultId, badFlag)).rejects.toThrow('bad-blob-flags')
    const badMagic = sealed.bytes.slice()
    badMagic[0] = 0x41
    await expect(openHubBlob(vk, vaultId, badMagic)).rejects.toThrow('bad-blob-envelope')
  })

  it('rejects a bad vault key length before touching the envelope', async () => {
    await expect(sealHubBlob(new Uint8Array(31), vaultId, plain)).rejects.toThrow('bad-vault-key')
    await expect(openHubBlob(new Uint8Array(33), vaultId, new Uint8Array(40))).rejects.toThrow(
      'bad-vault-key',
    )
  })
})
