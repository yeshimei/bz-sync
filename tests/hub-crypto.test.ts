import { hkdfSync } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  HUB_KEY_LABEL,
  deriveHubKey,
  deriveHubKeys,
  hkdfSha256,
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
