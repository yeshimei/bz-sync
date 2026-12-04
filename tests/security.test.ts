import { describe, expect, it } from 'vitest'

import { PairRateLimiter } from '../src/platform/pair-rate-limit'
import { ReplayCache } from '../src/platform/replay-cache'
import { SyncLock } from '../src/platform/sync-lock'

describe('replay cache', () => {
  const now = 1_700_000_000_000
  const nonce = '0123456789abcdef'

  it('accepts once, then rejects a duplicate nonce', () => {
    const cache = new ReplayCache()
    expect(cache.accept('peer-a', nonce, now, now)).toBe(true)
    expect(cache.accept('peer-a', nonce, now, now)).toBe(false)
    expect(cache.accept('peer-b', nonce, now, now)).toBe(true)
  })

  it('rejects stale timestamps and malformed nonces', () => {
    const cache = new ReplayCache()
    expect(cache.accept('peer-a', nonce, now - 6 * 60_000, now)).toBe(false)
    expect(cache.accept('peer-a', 'short', now, now)).toBe(false)
    expect(cache.accept('', nonce, now, now)).toBe(false)
  })

  it('reuses a nonce after the window expires', () => {
    const cache = new ReplayCache(1000)
    expect(cache.accept('peer-a', nonce, now, now)).toBe(true)
    expect(cache.accept('peer-a', nonce, now + 1001, now + 1001)).toBe(true)
  })
})

describe('pair rate limiter', () => {
  it('counts only failures and resets on success', () => {
    const limiter = new PairRateLimiter(2, 60_000)
    expect(limiter.allowed('ip')).toBe(true)
    limiter.fail('ip')
    limiter.fail('ip')
    expect(limiter.allowed('ip')).toBe(false)
    limiter.success('ip')
    expect(limiter.allowed('ip')).toBe(true)
  })

  it('lets the window expire', () => {
    const limiter = new PairRateLimiter(1, 1000)
    const now = 1_700_000_000_000
    limiter.fail('ip', now)
    expect(limiter.allowed('ip', now + 500)).toBe(false)
    expect(limiter.allowed('ip', now + 1001)).toBe(true)
  })
})

describe('global sync lock', () => {
  it('allows one peer and blocks another until release or expiry', () => {
    const lock = new SyncLock(1000)
    const now = 1_700_000_000_000
    expect(lock.acquire('a', now)).toBe(true)
    expect(lock.acquire('b', now + 1)).toBe(false)
    expect(lock.acquire('a', now + 2)).toBe(true)
    lock.release('a')
    expect(lock.acquire('b', now + 3)).toBe(true)
  })

  it('automatically expires a stale owner', () => {
    const lock = new SyncLock(100)
    const now = 1_700_000_000_000
    expect(lock.acquire('a', now)).toBe(true)
    expect(lock.current(now + 101)).toBeNull()
    expect(lock.acquire('b', now + 102)).toBe(true)
  })
})
