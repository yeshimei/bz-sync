import { describe, expect, it } from 'vitest'

import { buildPairingLink, checkPairing, normalizePayload, parsePairingLink } from '../src/core/pairing'

const payload = {
  v: 2,
  address: '192.168.1.5:8747',
  code: '123456',
  deviceId: 'desk-1',
  deviceName: '我的电脑',
  platform: 'desktop' as const,
  expiresAt: 1_800_000_000_000,
}

describe('pairing link', () => {
  it('round-trips through obsidian:// deep link', () => {
    const link = buildPairingLink(payload)
    expect(link.startsWith('obsidian://bz-sync-pair?')).toBe(true)
    const parsed = parsePairingLink(link)
    expect(parsed).toEqual(payload)
  })

  it('accepts raw JSON and strips http:// from the address', () => {
    const parsed = normalizePayload({ ...payload, address: 'http://192.168.1.5:8747/' })
    expect(parsed?.address).toBe('192.168.1.5:8747')
  })

  it('rejects a short code or an address without a port', () => {
    expect(normalizePayload({ ...payload, code: '12' })).toBeNull()
    expect(normalizePayload({ ...payload, address: '192.168.1.5' })).toBeNull()
  })

  it('rejects a malformed QR secret instead of downgrading to the code', () => {
    expect(normalizePayload({ ...payload, secret: 'not-base64' })).toBeNull()
    const secret = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)))
    expect(normalizePayload({ ...payload, secret })?.secret).toBe(secret)
  })

  it('checks expiry, self and protocol', () => {
    expect(checkPairing(payload, { now: 1_700_000_000_000, selfDeviceId: 'phone' })).toBe('ok')
    expect(checkPairing(payload, { now: 1_900_000_000_000, selfDeviceId: 'phone' })).toBe('expired')
    expect(checkPairing(payload, { now: 1_700_000_000_000, selfDeviceId: 'desk-1' })).toBe('self')
    expect(checkPairing({ ...payload, v: 1 }, { now: 1_700_000_000_000, selfDeviceId: 'phone' })).toBe('version')
  })
})
