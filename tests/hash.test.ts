import { describe, expect, it } from 'vitest'

import { sha256, sha256Text } from '../src/core/hash'

describe('sha256', () => {
  it('matches known vectors', () => {
    expect(sha256Text('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Text('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Text('hello')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  })

  it('handles multi-block input', () => {
    const bytes = new Uint8Array(1000).fill(97)
    expect(sha256(bytes)).toHaveLength(64)
    expect(sha256(bytes)).toBe(sha256(bytes))
  })
})
