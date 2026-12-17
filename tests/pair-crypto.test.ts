import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  createPairKeyPair,
  derivePairSecret,
  formatPairLanCode,
  makePairProof,
  normalizePairLanCode,
  pairAuthKeyForCode,
  pairAuthKeyForSecret,
  pairLanAuthKeyForCode,
  pairSessionKey,
  pairTranscript,
  verifyPairProof,
} from '../src/core/pair-crypto'
import { toBase64 } from '../src/core/bytes'

describe('pair cryptography', () => {
  it('derives the same ECDH secret on both sides', async () => {
    const a = await createPairKeyPair()
    const b = await createPairKeyPair()
    const ab = await derivePairSecret(a.privateKey, b.publicKey)
    const ba = await derivePairSecret(b.privateKey, a.publicKey)
    expect(toBase64(ab)).toBe(toBase64(ba))
    expect(ab).toHaveLength(32)
  })

  it('proves knowledge of the code without sending it', async () => {
    const key = await pairAuthKeyForCode('123456')
    const transcript = pairTranscript({
      pairId: 'p1',
      salt: 's1',
      serverPublicKey: 'server-key',
      clientPublicKey: 'client-key',
      authMode: 'code',
    })
    const proof = await makePairProof(key, transcript)
    expect(verifyPairProof(proof, proof)).toBe(true)
    const wrong = await makePairProof(await pairAuthKeyForCode('654321'), transcript)
    expect(verifyPairProof(proof, wrong)).toBe(false)
  })

  it('uses a 32-byte QR secret and a transcript-bound session key', async () => {
    const secret = toBase64(new Uint8Array(32).fill(7))
    const key = await pairAuthKeyForSecret(secret)
    expect(key).toHaveLength(32)
    await expect(pairAuthKeyForSecret('short')).rejects.toThrow('bad-pair-secret')

    const shared = new Uint8Array(32).fill(3)
    const one = await pairSessionKey(shared, 'transcript-one')
    const two = await pairSessionKey(shared, 'transcript-two')
    expect(toBase64(one)).not.toBe(toBase64(two))
  })

  it('R1: new pair-lan KDF uses its own domain-separated tag/vector; normalization rejects old 6-digit and ambiguous letters', async () => {
    // 归一化：去连字符/空白、大小写不敏感；仅 Crockford Base32（排除 I/L/O/U），必须 12 位
    expect(normalizePairLanCode(' abcd-efgh jkmn ')).toBe('ABCDEFGHJKMN')
    expect(normalizePairLanCode('ABCD-EFGH-JKMN')).toBe('ABCDEFGHJKMN')
    expect(formatPairLanCode('abcdefghjkmn')).toBe('ABCD-EFGH-JKMN')
    expect(normalizePairLanCode('123456')).toBeNull()
    expect(normalizePairLanCode('ABCD-EFGH-JKM')).toBeNull()
    expect(normalizePairLanCode('ABCD-EFGH-JKMNI')).toBeNull()
    expect(normalizePairLanCode('ABCD-EFGH-JKMO')).toBeNull()
    expect(normalizePairLanCode('ABCD-EFGH-JKML')).toBeNull()
    expect(normalizePairLanCode('ABCD-EFGH-JKMU')).toBeNull()
    await expect(pairLanAuthKeyForCode('123456')).rejects.toThrow('bad-pair-lan-code')

    // 独立期望值（不调用实现）：SHA-256('bz-sync/pair-lan-code/v1/' + 规范 12 位码)
    const expectedNew = createHash('sha256').update('bz-sync/pair-lan-code/v1/ABCDEFGHJKMN').digest()
    const keyNew = await pairLanAuthKeyForCode('abcd-efgh-jkmn')
    expect(toBase64(keyNew)).toBe(expectedNew.toString('base64'))

    // 旧 pair 6 位标签完全不变，且新旧 KDF 域分离互不相等
    const expectedOld = createHash('sha256').update('bz-sync/pair-code/v2/123456').digest()
    const keyOld = await pairAuthKeyForCode('123456')
    expect(toBase64(keyOld)).toBe(expectedOld.toString('base64'))
    expect(toBase64(keyNew)).not.toBe(toBase64(keyOld))
  })
})
