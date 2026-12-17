import { describe, expect, it } from 'vitest'

import {
  FixedWindowRateLimiter,
  generateToken,
  hashToken,
  isValidAdminToken,
  isValidDeviceId,
  isPlatform,
  sha256Hex,
  timingSafeHexEqual,
  timingSafeUtf8Equal,
} from '../hub/src/auth'

describe('hub auth primitives', () => {
  it('sha256Hex matches known SHA-256 vectors and accepts bytes', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Hex(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(sha256Hex(Buffer.from('abc', 'utf8'))).toBe(sha256Hex('abc'))
  })

  it('generates 32-byte base64url tokens and hashes them to 64 hex', () => {
    const a = generateToken()
    const b = generateToken()
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(a, 'base64url').length).toBe(32)
    expect(a).not.toBe(b)
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/)
    expect(hashToken(a)).not.toBe(a)
    expect(hashToken(a)).toBe(sha256Hex(a))
  })

  it('constant-time hex equality is strict and never throws on malformed input', () => {
    const h = hashToken('x')
    expect(timingSafeHexEqual(h, h)).toBe(true)
    expect(timingSafeHexEqual(h, hashToken('y'))).toBe(false)
    expect(timingSafeHexEqual(h, h.toUpperCase())).toBe(false)
    expect(timingSafeHexEqual(h, 'zz')).toBe(false)
    expect(timingSafeHexEqual('', '')).toBe(false)
  })

  it('constant-time UTF-8 equality handles different lengths and non-ASCII', () => {
    expect(timingSafeUtf8Equal('abc', 'abc')).toBe(true)
    expect(timingSafeUtf8Equal('abc', 'abd')).toBe(false)
    expect(timingSafeUtf8Equal('abc', 'abcd')).toBe(false)
    expect(timingSafeUtf8Equal('', '')).toBe(true)
    expect(timingSafeUtf8Equal('包仔', '包仔')).toBe(true)
    expect(timingSafeUtf8Equal('包仔', '包仔x')).toBe(false)
  })

  it('validates admin tokens (>= 32 chars, no control chars) and device ids', () => {
    expect(isValidAdminToken('a'.repeat(32))).toBe(true)
    expect(isValidAdminToken('a'.repeat(31))).toBe(false)
    expect(isValidAdminToken('a'.repeat(32) + '\n')).toBe(false)
    expect(isValidAdminToken(123)).toBe(false)
    expect(isValidAdminToken(undefined)).toBe(false)

    expect(isValidDeviceId('abc')).toBe(true)
    expect(isValidDeviceId('dev-1.a_b:c')).toBe(true)
    expect(isValidDeviceId('')).toBe(false)
    expect(isValidDeviceId('a b')).toBe(false)
    expect(isValidDeviceId('a|b')).toBe(false)
    expect(isValidDeviceId('a/b')).toBe(false)
    expect(isValidDeviceId('../x')).toBe(false)
    expect(isValidDeviceId('x'.repeat(128))).toBe(true)
    expect(isValidDeviceId('x'.repeat(129))).toBe(false)
    expect(isValidDeviceId(42)).toBe(false)
  })

  it('recognises platforms only for desktop/mobile', () => {
    expect(isPlatform('desktop')).toBe(true)
    expect(isPlatform('mobile')).toBe(true)
    expect(isPlatform('web')).toBe(false)
    expect(isPlatform(undefined)).toBe(false)
  })
})

describe('hub fixed-window rate limiter', () => {
  it('allows `limit` attempts per window, then denies with a retry-after', () => {
    const limiter = new FixedWindowRateLimiter(5, 60_000)
    const t0 = 1_800_000_000_000
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.consume('dev-a', t0 + i)).toMatchObject({ allowed: true, remaining: 4 - i })
    }
    expect(limiter.consume('dev-a', t0 + 5)).toEqual({
      allowed: false,
      remaining: 0,
      retryAfterSec: 60,
    })
    expect(limiter.consume('dev-a', t0 + 59_999).allowed).toBe(false)
    expect(limiter.consume('dev-a', t0 + 59_999).retryAfterSec).toBe(1)
    // First attempt of the next window starts at that attempt's timestamp.
    expect(limiter.consume('dev-a', t0 + 60_000)).toMatchObject({ allowed: true, remaining: 4 })
  })

  it('keeps buckets per key, supports reset and prune', () => {
    const limiter = new FixedWindowRateLimiter(1, 1_000)
    expect(limiter.consume('a', 0).allowed).toBe(true)
    expect(limiter.consume('a', 1).allowed).toBe(false)
    expect(limiter.consume('b', 1).allowed).toBe(true)
    limiter.prune(1_000)
    expect(limiter.consume('a', 1_000).allowed).toBe(true)
    limiter.reset()
    expect(limiter.consume('a', 1_001).allowed).toBe(true)
  })

  it('rejects bad configuration', () => {
    expect(() => new FixedWindowRateLimiter(0, 1_000)).toThrow('bad-rate-limit')
    expect(() => new FixedWindowRateLimiter(1, 0)).toThrow('bad-rate-window')
  })
})
