import { createCipheriv, createDecipheriv, createHash, hkdfSync } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import {
  HUB_KEY_LABEL,
  deriveHubKey,
  deriveHubKeys,
  hkdfSha256,
  hubBlobId,
  hubEntryKey,
  hubEnrollProof,
  openHubBlob,
  openHubMeta,
  openHubVaultMeta,
  sealHubBlob,
  sealHubMeta,
  sealHubVaultMeta,
} from '../src/core/hub-crypto'
import {
  canonicalHubVaultMetaJson,
  HUB_MAX_ENVELOPE_BYTES,
  HUB_MAX_META_BYTES,
  HUB_MAX_PLAIN_BYTES,
  HUB_VAULT_META_KEY,
  hubFileLogicalKey,
  hubRecordLogicalKey,
  hubVaultMetaEntryMeta,
  type HubEntryMeta,
  type HubVaultMeta,
  type HubVaultMetaEntryMeta,
} from '../src/core/hub-protocol'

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
    expect(
      new Set(
        [keys.blob, keys.blobNonce, keys.meta, keys.key, keys.vaultMeta].map(b64url),
      ).size,
    ).toBe(5)
    expect(keys.vkCheck.length).toBe(16)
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

  it('rejects a malformed vault id on both seal and open', async () => {
    await expect(sealHubBlob(vk, 'not-a-vault-id', plain)).rejects.toThrow('bad-vault-id')
    await expect(openHubBlob(vk, 'not-a-vault-id', new Uint8Array(40))).rejects.toThrow(
      'bad-vault-id',
    )
  })
})

function nodeHkdf(label: string, length = 32): Buffer {
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(vk), Buffer.alloc(0), Buffer.from(label), length),
  )
}

/** 独立构造 metaC（Node AES-GCM），用来验证格式互通与形状校验。 */
function nodeSealMeta(key: string, v: number, json: string): string {
  const nonce = Buffer.alloc(12, 9)
  const cipher = createCipheriv('aes-256-gcm', nodeHkdf('bz-sync/hub/v1/meta'), nonce)
  cipher.setAAD(Buffer.from(`bz-sync/hub/v1/meta|${vaultId}|${key}|${v}`))
  const ct = Buffer.concat([
    cipher.update(Buffer.from(json, 'utf8')),
    cipher.final(),
    cipher.getAuthTag(),
  ])
  return Buffer.concat([Buffer.from('M1'), nonce, ct]).toString('base64url')
}

describe('hub entry pseudo-names', () => {
  it('matches the independently precomputed label + logical-key vectors', async () => {
    expect(await hubEntryKey(vk, hubFileLogicalKey('notes/a.md'))).toBe('3wS4MNttNlXkvgPNdq87hH')
    expect(await hubEntryKey(vk, hubRecordLogicalKey('bz-bill:transactions', 'rec-1'))).toBe(
      'VawTBgBV21aemp9-4QIdus',
    )
    expect(await hubEntryKey(vk, hubFileLogicalKey('空.md'))).toBe('yiae6NsIGrudhVohlllhK2')
  })

  it('is 22 base64url chars, deterministic, and differs by vk and logical key', async () => {
    const a = await hubEntryKey(vk, 'f\0a.md')
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(await hubEntryKey(vk, 'f\0a.md')).toBe(a)
    expect(await hubEntryKey(vk, 'f\0b.md')).not.toBe(a)
    expect(await hubEntryKey(vk, 'd\0a.md')).not.toBe(a)
    const wrongVk = Uint8Array.from({ length: 32 }, (_, i) => 255 - i)
    expect(await hubEntryKey(wrongVk, 'f\0a.md')).not.toBe(a)
    await expect(hubEntryKey(new Uint8Array(31), 'f\0a.md')).rejects.toThrow('bad-vault-key')
  })
})

const metaKey = 'A'.repeat(22)
const fileMeta: HubEntryMeta = {
  k: 'f',
  p: 'notes/a.md',
  h: 'a'.repeat(64),
  s: 12,
  m: 1_800_000_000_000,
}
const recordMeta: HubEntryMeta = {
  k: 'd',
  c: 'bz-bill:transactions',
  i: 'rec-1',
  h: 'b'.repeat(64),
  t: 1_800_000_000_001,
}

describe('hub entry meta AEAD', () => {
  it('round-trips file and record meta as base64url "M1" containers and interops with Node AES-GCM', async () => {
    const metaC = await sealHubMeta(vk, { vaultId, key: metaKey, v: 7, meta: fileMeta })
    expect(metaC).toMatch(/^[A-Za-z0-9_-]+$/)
    const raw = Buffer.from(metaC, 'base64url')
    expect(raw.subarray(0, 2).toString('latin1')).toBe('M1')
    expect(raw.subarray(2, 14).length).toBe(12)
    expect(raw.byteLength).toBe(2 + 12 + Buffer.byteLength(JSON.stringify(fileMeta)) + 16)
    // Plaintext path must not appear in the container.
    expect(raw.includes(Buffer.from('notes/a.md', 'utf8'))).toBe(false)
    expect(await openHubMeta(vk, { vaultId, key: metaKey, v: 7, metaC })).toEqual(fileMeta)

    // Independent decrypt with Node's AES-GCM using the nonce carried in the container.
    const nonce = raw.subarray(2, 14)
    const cipherAndTag = raw.subarray(14)
    const decipher = createDecipheriv('aes-256-gcm', nodeHkdf('bz-sync/hub/v1/meta'), nonce)
    decipher.setAAD(Buffer.from(`bz-sync/hub/v1/meta|${vaultId}|${metaKey}|7`))
    decipher.setAuthTag(cipherAndTag.subarray(cipherAndTag.length - 16))
    const json = Buffer.concat([
      decipher.update(cipherAndTag.subarray(0, cipherAndTag.length - 16)),
      decipher.final(),
    ]).toString('utf8')
    expect(JSON.parse(json)).toEqual(fileMeta)

    const rec = await sealHubMeta(vk, { vaultId, key: metaKey, v: 1, meta: recordMeta })
    expect(await openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC: rec })).toEqual(recordMeta)

    // A container built entirely by Node opens through the implementation.
    const nodeC = nodeSealMeta(metaKey, 3, JSON.stringify(fileMeta))
    expect(await openHubMeta(vk, { vaultId, key: metaKey, v: 3, metaC: nodeC })).toEqual(fileMeta)
  })

  it('uses a fresh random nonce: same input seals differently and both open', async () => {
    const a = await sealHubMeta(vk, { vaultId, key: metaKey, v: 1, meta: fileMeta })
    const b = await sealHubMeta(vk, { vaultId, key: metaKey, v: 1, meta: fileMeta })
    expect(a).not.toBe(b)
    expect(Buffer.from(a, 'base64url').subarray(2, 14)).not.toEqual(
      Buffer.from(b, 'base64url').subarray(2, 14),
    )
    expect(await openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC: a })).toEqual(fileMeta)
    expect(await openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC: b })).toEqual(fileMeta)
  })

  it('rejects wrong vk, entry key, v, vaultId and 1-byte tampering', async () => {
    const metaC = await sealHubMeta(vk, { vaultId, key: metaKey, v: 7, meta: fileMeta })
    const wrongVk = Uint8Array.from({ length: 32 }, (_, i) => 255 - i)
    await expect(openHubMeta(wrongVk, { vaultId, key: metaKey, v: 7, metaC })).rejects.toThrow(
      'meta-decrypt-failed',
    )
    await expect(
      openHubMeta(vk, { vaultId, key: 'B'.repeat(22), v: 7, metaC }),
    ).rejects.toThrow('meta-decrypt-failed')
    await expect(openHubMeta(vk, { vaultId, key: metaKey, v: 8, metaC })).rejects.toThrow(
      'meta-decrypt-failed',
    )
    await expect(
      openHubMeta(vk, { vaultId: otherVaultId, key: metaKey, v: 7, metaC }),
    ).rejects.toThrow('meta-decrypt-failed')

    const raw = Buffer.from(metaC, 'base64url')
    for (const pos of [2, 6, 13, 15, raw.length - 1]) {
      const tampered = Buffer.from(raw)
      tampered[pos] = tampered[pos]! ^ 1
      await expect(
        openHubMeta(vk, {
          vaultId,
          key: metaKey,
          v: 7,
          metaC: tampered.toString('base64url'),
        }),
      ).rejects.toThrow('meta-decrypt-failed')
    }
  })

  it('rejects malformed containers and invalid meta / AAD inputs', async () => {
    const bad = (bytes: Buffer | string): string =>
      typeof bytes === 'string' ? bytes : bytes.toString('base64url')
    await expect(openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC: '' })).rejects.toThrow(
      'bad-meta-envelope',
    )
    await expect(
      openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC: 'not base64url!' }),
    ).rejects.toThrow('bad-meta-envelope')
    await expect(
      openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC: bad(Buffer.from('M1')) }),
    ).rejects.toThrow('bad-meta-envelope')
    await expect(
      openHubMeta(vk, {
        vaultId,
        key: metaKey,
        v: 1,
        metaC: bad(Buffer.concat([Buffer.from('M2'), Buffer.alloc(40)])),
      }),
    ).rejects.toThrow('bad-meta-envelope')
    // AEAD-valid JSON but the wrong shape → bad-meta
    await expect(
      openHubMeta(vk, {
        vaultId,
        key: metaKey,
        v: 1,
        metaC: nodeSealMeta(metaKey, 1, JSON.stringify({ k: 'x', p: 'a' })),
      }),
    ).rejects.toThrow('bad-meta')
    // AEAD-valid but not JSON → bad-meta
    await expect(
      openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC: nodeSealMeta(metaKey, 1, 'not json') }),
    ).rejects.toThrow('bad-meta')

    await expect(
      sealHubMeta(vk, {
        vaultId,
        key: metaKey,
        v: 1,
        meta: { ...fileMeta, h: 'xyz' } as HubEntryMeta,
      }),
    ).rejects.toThrow('bad-meta')
    await expect(
      sealHubMeta(vk, { vaultId, key: 'not-an-entry-key', v: 1, meta: fileMeta }),
    ).rejects.toThrow('bad-entry-key')
    await expect(
      sealHubMeta(vk, { vaultId, key: metaKey, v: 0, meta: fileMeta }),
    ).rejects.toThrow('bad-entry-v')
    await expect(
      sealHubMeta(vk, { vaultId: 'not-a-vault-id', key: metaKey, v: 1, meta: fileMeta }),
    ).rejects.toThrow('bad-vault-id')
    await expect(
      sealHubMeta(new Uint8Array(31), { vaultId, key: metaKey, v: 1, meta: fileMeta }),
    ).rejects.toThrow('bad-vault-key')
    // `_vaultmeta` is reserved for k:'v' meta only — file/record meta cannot masquerade for it (M-2).
    await expect(
      sealHubMeta(vk, { vaultId, key: HUB_VAULT_META_KEY, v: 1, meta: fileMeta }),
    ).rejects.toThrow('bad-meta')
    await expect(
      sealHubMeta(vk, { vaultId, key: metaKey, v: 1, meta: vaultEntryMeta }),
    ).rejects.toThrow('bad-meta')
  })
})

const vaultMeta: HubVaultMeta = {
  name: '我的库',
  createdAt: 1_800_000_000_000,
  format: 'bz-hub/1',
  minClient: '0.2.0',
}
const vaultEntryMeta = hubVaultMetaEntryMeta(vaultMeta, 1_800_000_000_002)
const wrongVk = Uint8Array.from({ length: 32 }, (_, i) => 255 - i)

describe('hub _vaultmeta entry meta (k:v, H0 M-2)', () => {
  it('hubVaultMetaEntryMeta binds the canonical vault meta JSON (sha256 + byte length)', () => {
    // Independent expectation: fixed-order JSON + node sha256.
    const canonical = JSON.stringify({
      name: '我的库',
      createdAt: 1_800_000_000_000,
      format: 'bz-hub/1',
      minClient: '0.2.0',
    })
    expect(canonicalHubVaultMetaJson(vaultMeta)).toBe(canonical)
    expect(vaultEntryMeta).toEqual({
      k: 'v',
      h: createHash('sha256').update(canonical, 'utf8').digest('hex'),
      s: Buffer.byteLength(canonical, 'utf8'),
      m: 1_800_000_000_002,
    })
    // Property order of the input object must not change h/s.
    const reordered: HubVaultMeta = {
      minClient: vaultMeta.minClient,
      format: vaultMeta.format,
      createdAt: vaultMeta.createdAt,
      name: vaultMeta.name,
    }
    expect(hubVaultMetaEntryMeta(reordered, 5)).toEqual(
      hubVaultMetaEntryMeta(vaultMeta, 5),
    )
    expect(() => hubVaultMetaEntryMeta({ ...vaultMeta, format: 'x' as 'bz-hub/1' }, 1)).toThrow(
      'bad-vault-meta',
    )
    // h really binds the plaintext of the vault-meta blob: the canonical JSON is what was sealed.
    const entryWithWrongHash: HubVaultMetaEntryMeta = { ...vaultEntryMeta, h: 'f'.repeat(64) }
    expect(entryWithWrongHash.h).not.toBe(vaultEntryMeta.h)
  })

  it('round-trips k:v meta under _vaultmeta only, and rejects wrong v / key / tamper', async () => {
    const metaC = await sealHubMeta(vk, {
      vaultId,
      key: HUB_VAULT_META_KEY,
      v: 1,
      meta: vaultEntryMeta,
    })
    expect(await openHubMeta(vk, { vaultId, key: HUB_VAULT_META_KEY, v: 1, metaC })).toEqual(
      vaultEntryMeta,
    )
    await expect(
      openHubMeta(vk, { vaultId, key: HUB_VAULT_META_KEY, v: 2, metaC }),
    ).rejects.toThrow('meta-decrypt-failed')
    await expect(
      openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC }),
    ).rejects.toThrow('meta-decrypt-failed')
    await expect(
      openHubMeta(wrongVk, { vaultId, key: HUB_VAULT_META_KEY, v: 1, metaC }),
    ).rejects.toThrow('meta-decrypt-failed')
    await expect(
      openHubMeta(vk, { vaultId: otherVaultId, key: HUB_VAULT_META_KEY, v: 1, metaC }),
    ).rejects.toThrow('meta-decrypt-failed')
    const raw = Buffer.from(metaC, 'base64url')
    const tampered = Buffer.from(raw)
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1
    await expect(
      openHubMeta(vk, {
        vaultId,
        key: HUB_VAULT_META_KEY,
        v: 1,
        metaC: tampered.toString('base64url'),
      }),
    ).rejects.toThrow('meta-decrypt-failed')
  })

  it('rejects a k:v meta opened under a normal key even when the AEAD is valid', async () => {
    // Built with Node directly under the ordinary entry key to prove the semantic key binding is enforced.
    const metaC = nodeSealMeta(metaKey, 1, JSON.stringify(vaultEntryMeta))
    await expect(openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC })).rejects.toThrow(
      'bad-meta',
    )
    // And a file meta sealed under _vaultmeta by Node is rejected on open as well.
    const bad = nodeSealMeta(HUB_VAULT_META_KEY, 1, JSON.stringify(fileMeta))
    await expect(
      openHubMeta(vk, { vaultId, key: HUB_VAULT_META_KEY, v: 1, metaC: bad }),
    ).rejects.toThrow('bad-meta')
  })
})

describe('hub vault meta and VK verification', () => {
  it('seals to the independently precomputed BZB1 vector deterministically and opens it', async () => {
    const sealed = await sealHubVaultMeta(vk, vaultId, vaultMeta)
    expect(b64url(sealed.bytes)).toBe(
      'QlpCMQA22BL7NHezEnjM8IB-bW70RCjRLvV5juXffnQOOpksmT-gLQW_qBnLjo3mxtopZ3gmX8i13GowFR_WjP1kEOZTUDEnGtOPfjeuVuw4yvTQgagl9ocfPiaVFit87-pgvtyazXj82Wy4C9tMhab1K1dE3lY',
    )
    expect(sealed.blobId).toBe('leAdFg0RY5vsuon1I7F4lju4lC-0wPT7D57uGnhv1x0')
    expect(hubBlobId(sealed.bytes)).toBe(sealed.blobId)
    expect(await sealHubVaultMeta(vk, vaultId, vaultMeta)).toEqual(sealed)
    expect(await openHubVaultMeta(vk, vaultId, sealed.bytes)).toEqual(vaultMeta)
    // The container must not leak the plaintext vault name.
    expect(Buffer.from(sealed.bytes).includes(Buffer.from(vaultMeta.name, 'utf8'))).toBe(false)
  })

  it('treats a wrong VK as VK-verification failure; wrong vault or tamper also fails', async () => {
    const sealed = await sealHubVaultMeta(vk, vaultId, vaultMeta)
    await expect(openHubVaultMeta(wrongVk, vaultId, sealed.bytes)).rejects.toThrow(
      'vault-meta-decrypt-failed',
    )
    await expect(openHubVaultMeta(vk, otherVaultId, sealed.bytes)).rejects.toThrow(
      'vault-meta-decrypt-failed',
    )
    // A different vault yields a different deterministic container.
    const other = await sealHubVaultMeta(vk, otherVaultId, vaultMeta)
    expect(other.blobId).not.toBe(sealed.blobId)
    for (const index of [0, 3, 4, 5, 16, 17, sealed.bytes.length - 1]) {
      const tampered = sealed.bytes.slice()
      tampered[index] = (tampered[index] ?? 0) ^ 1
      await expect(openHubVaultMeta(vk, vaultId, tampered)).rejects.toThrow()
    }
    await expect(openHubVaultMeta(vk, vaultId, sealed.bytes.slice(0, 17))).rejects.toThrow(
      'bad-blob-envelope',
    )
    const badFlag = sealed.bytes.slice()
    badFlag[4] = 1
    await expect(openHubVaultMeta(vk, vaultId, badFlag)).rejects.toThrow('bad-blob-flags')
  })

  it('rejects invalid vault meta shapes/formats and bad vault ids or keys', async () => {
    for (const badMeta of [
      { ...vaultMeta, format: 'bz-hub/2' },
      { ...vaultMeta, name: '' },
      { ...vaultMeta, createdAt: 0 },
      { ...vaultMeta, minClient: '' },
    ]) {
      await expect(
        sealHubVaultMeta(vk, vaultId, badMeta as unknown as HubVaultMeta),
      ).rejects.toThrow('bad-vault-meta')
    }
    await expect(sealHubVaultMeta(vk, 'not-a-vault-id', vaultMeta)).rejects.toThrow(
      'bad-vault-id',
    )
    await expect(sealHubVaultMeta(new Uint8Array(31), vaultId, vaultMeta)).rejects.toThrow(
      'bad-vault-key',
    )
    // Node-built container with a valid AEAD tag but a non-bz-hub/1 format → bad-vault-meta.
    const P = Buffer.from(JSON.stringify({ ...vaultMeta, format: 'bz-hub/2' }), 'utf8')
    const nonce = Buffer.alloc(12, 5)
    const cipher = createCipheriv('aes-256-gcm', nodeHkdf('bz-sync/hub/v1/vault-meta'), nonce)
    cipher.setAAD(Buffer.from(`bz-sync/hub/v1/vault-meta|${vaultId}`))
    const ct = Buffer.concat([cipher.update(P), cipher.final(), cipher.getAuthTag()])
    const env = Buffer.concat([Buffer.from('BZB1'), Buffer.from([0]), nonce, ct])
    await expect(openHubVaultMeta(vk, vaultId, env)).rejects.toThrow('bad-vault-meta')
  })
})

const inviteSecret = b64url(Uint8Array.from({ length: 32 }, (_, i) => i + 1))

describe('hub enroll proof', () => {
  it('matches independent HMAC-SHA256 vectors', async () => {
    expect(await hubEnrollProof(inviteSecret, vaultId, 'inv_abc-123', 'dev-1')).toBe(
      'NNz5Oaha00h-EG_62QoUyKDorYXyWYSLnsToY3RTJ1U',
    )
    expect(await hubEnrollProof(inviteSecret, vaultId, 'inv_abc-123', 'dev-2')).toBe(
      'E7KOFOj232Ofouu2YjlgA7p9Wcnbeh1vlkBgFxF_aw4',
    )
  })

  it('binds every transcript field and rejects secrets that are not 32-byte base64url', async () => {
    const base = await hubEnrollProof(inviteSecret, vaultId, 'inv_abc-123', 'dev-1')
    expect(base).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await hubEnrollProof(inviteSecret, otherVaultId, 'inv_abc-123', 'dev-1')).not.toBe(base)
    expect(await hubEnrollProof(inviteSecret, vaultId, 'inv_other', 'dev-1')).not.toBe(base)
    expect(
      await hubEnrollProof(b64url(new Uint8Array(32).fill(7)), vaultId, 'inv_abc-123', 'dev-1'),
    ).not.toBe(base)
    // Transcript separators cannot be injected: the pipe is rejected in inviteId and deviceId.
    await expect(hubEnrollProof(inviteSecret, vaultId, 'a|b', 'c')).rejects.toThrow('bad-invite-id')
    await expect(hubEnrollProof(inviteSecret, vaultId, 'a', 'b|c')).rejects.toThrow('bad-device-id')
    await expect(hubEnrollProof(inviteSecret, 'not-a-vault-id', 'inv_abc-123', 'dev-1')).rejects.toThrow(
      'bad-vault-id',
    )
    await expect(hubEnrollProof('short', vaultId, 'inv_abc-123', 'dev-1')).rejects.toThrow(
      'bad-invite-secret',
    )
    await expect(
      hubEnrollProof(b64url(new Uint8Array(31)), vaultId, 'inv_abc-123', 'dev-1'),
    ).rejects.toThrow('bad-invite-secret')
  })
})

describe('hub derived-key reuse (hot path for H2/H3)', () => {
  it('accepts pre-derived HubDerivedKeys and yields the same results as vk-based calls', async () => {
    const keys = await deriveHubKeys(vk)
    const plainBlob = await sealHubBlob(vk, vaultId, plain)
    const withKeys = await sealHubBlob(vk, vaultId, plain, keys)
    expect(withKeys).toEqual(plainBlob)
    expect(await openHubBlob(vk, vaultId, withKeys.bytes, keys)).toEqual(plain)
    expect(await hubEntryKey(vk, 'f\0a.md', keys)).toBe(await hubEntryKey(vk, 'f\0a.md'))

    const metaC = await sealHubMeta(vk, { vaultId, key: metaKey, v: 1, meta: fileMeta }, keys)
    expect(await openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC }, keys)).toEqual(fileMeta)

    const vm = await sealHubVaultMeta(vk, vaultId, vaultMeta, keys)
    expect(vm).toEqual(await sealHubVaultMeta(vk, vaultId, vaultMeta))
    expect(await openHubVaultMeta(vk, vaultId, vm.bytes, keys)).toEqual(vaultMeta)
    // vk is still checked even when derived keys are supplied.
    await expect(sealHubBlob(new Uint8Array(31), vaultId, plain, keys)).rejects.toThrow(
      'bad-vault-key',
    )
  })

  it('rejects HubDerivedKeys that were derived from another VK (M-4 binding)', async () => {
    const keysOtherVk = await deriveHubKeys(wrongVk)
    const sealed = await sealHubBlob(vk, vaultId, plain)
    const metaC = await sealHubMeta(vk, { vaultId, key: metaKey, v: 1, meta: fileMeta })
    const vaultEnvelope = await sealHubVaultMeta(vk, vaultId, vaultMeta)
    await expect(sealHubBlob(vk, vaultId, plain, keysOtherVk)).rejects.toThrow(
      'derived-key-mismatch',
    )
    await expect(openHubBlob(vk, vaultId, sealed.bytes, keysOtherVk)).rejects.toThrow(
      'derived-key-mismatch',
    )
    await expect(hubEntryKey(vk, 'f\0a.md', keysOtherVk)).rejects.toThrow('derived-key-mismatch')
    await expect(
      sealHubMeta(vk, { vaultId, key: metaKey, v: 1, meta: fileMeta }, keysOtherVk),
    ).rejects.toThrow('derived-key-mismatch')
    await expect(
      openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC }, keysOtherVk),
    ).rejects.toThrow('derived-key-mismatch')
    await expect(sealHubVaultMeta(vk, vaultId, vaultMeta, keysOtherVk)).rejects.toThrow(
      'derived-key-mismatch',
    )
    await expect(
      openHubVaultMeta(vk, vaultId, vaultEnvelope.bytes, keysOtherVk),
    ).rejects.toThrow('derived-key-mismatch')

    const keys = await deriveHubKeys(vk)
    const tamperedCheck: typeof keys = { ...keys, vkCheck: keys.vkCheck.slice() }
    tamperedCheck.vkCheck[0] = tamperedCheck.vkCheck[0]! ^ 1
    await expect(sealHubBlob(vk, vaultId, plain, tamperedCheck)).rejects.toThrow(
      'derived-key-mismatch',
    )
  })
})

describe('hub crypto size limits (H0 M-3)', () => {
  it('rejects envelope-length arrays before encrypting/decrypting (plaintext/meta 64 MiB upper bound)', async () => {
    const tooBig = new Uint8Array(HUB_MAX_ENVELOPE_BYTES + 1)
    tooBig.set(Uint8Array.from([0x42, 0x5a, 0x42, 0x31, 0]))
    await expect(sealHubBlob(vk, vaultId, tooBig)).rejects.toThrow('blob-too-large')
    await expect(openHubBlob(vk, vaultId, tooBig)).rejects.toThrow('blob-too-large')
    await expect(openHubVaultMeta(vk, vaultId, tooBig)).rejects.toThrow('blob-too-large')
  })

  it('enforces the 16 KiB metaC limit on seal and open and accepts a meta just under it', async () => {
    const fits = await sealHubMeta(vk, {
      vaultId,
      key: metaKey,
      v: 1,
      meta: { ...fileMeta, p: 'a'.repeat(8_000) },
    })
    expect(fits.length).toBeLessThanOrEqual(HUB_MAX_META_BYTES)
    const opened = await openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC: fits })
    expect(opened.k).toBe('f')
    expect(opened.k === 'f' ? opened.p.length : 0).toBe(8_000)

    await expect(
      sealHubMeta(vk, {
        vaultId,
        key: metaKey,
        v: 1,
        meta: { ...fileMeta, p: 'a'.repeat(HUB_MAX_META_BYTES) },
      }),
    ).rejects.toThrow('meta-too-large')
    // R1: the size precheck happens before nonce/derived-key verification/encryption. Passing mismatched
    // derived keys must still yield meta-too-large (not derived-key-mismatch) for an oversized meta.
    const keysOtherVk = await deriveHubKeys(wrongVk)
    await expect(
      sealHubMeta(
        vk,
        { vaultId, key: metaKey, v: 1, meta: { ...fileMeta, p: 'a'.repeat(HUB_MAX_META_BYTES) } },
        keysOtherVk,
      ),
    ).rejects.toThrow('meta-too-large')
    await expect(
      openHubMeta(vk, {
        vaultId,
        key: metaKey,
        v: 1,
        metaC: 'A'.repeat(HUB_MAX_META_BYTES + 1),
      }),
    ).rejects.toThrow('meta-too-large')
    await expect(
      openHubMeta(vk, {
        vaultId,
        key: HUB_VAULT_META_KEY,
        v: 1,
        metaC: 'A'.repeat(HUB_MAX_META_BYTES + 1),
      }),
    ).rejects.toThrow('meta-too-large')
  })
})

describe('hub crypto WebCrypto availability (H0 L-4)', () => {
  it('surfaces webcrypto-unavailable instead of masking it as a decrypt failure', async () => {
    const keys = await deriveHubKeys(vk)
    const sealed = await sealHubBlob(vk, vaultId, plain)
    const metaC = await sealHubMeta(vk, { vaultId, key: metaKey, v: 1, meta: fileMeta })
    const vaultEnvelope = await sealHubVaultMeta(vk, vaultId, vaultMeta)

    const win = window as unknown as { crypto?: Crypto }
    const savedWindowCrypto = win.crypto
    vi.stubGlobal('crypto', undefined)
    win.crypto = undefined
    try {
      await expect(openHubBlob(vk, vaultId, sealed.bytes, keys)).rejects.toThrow(
        'webcrypto-unavailable',
      )
      await expect(
        openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC }, keys),
      ).rejects.toThrow('webcrypto-unavailable')
      await expect(openHubVaultMeta(vk, vaultId, vaultEnvelope.bytes, keys)).rejects.toThrow(
        'webcrypto-unavailable',
      )
    } finally {
      vi.unstubAllGlobals()
      win.crypto = savedWindowCrypto
    }
    // Sanity: after restoring, the same calls still work.
    expect(await openHubBlob(vk, vaultId, sealed.bytes, keys)).toEqual(plain)
    expect(
      await openHubMeta(vk, { vaultId, key: metaKey, v: 1, metaC }, keys),
    ).toEqual(fileMeta)
    expect(await openHubVaultMeta(vk, vaultId, vaultEnvelope.bytes, keys)).toEqual(vaultMeta)
  })
})
