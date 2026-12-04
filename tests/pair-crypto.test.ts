import { describe, expect, it } from 'vitest'

import {
  createPairKeyPair,
  derivePairSecret,
  makePairProof,
  pairAuthKeyForCode,
  pairAuthKeyForSecret,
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
})
