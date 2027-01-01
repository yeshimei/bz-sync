import { describe, expect, it } from 'vitest'

import type { Diagnosis } from '../src/core/diagnosis'
import type { PeerConfig } from '../src/core/types'
import { changePeerAddress } from '../src/platform/peer-address-actions'
import { isClientOnlyPeer } from '../src/core/peer-address'

function makePeer(overrides: Partial<PeerConfig> = {}): PeerConfig {
  return {
    id: 'peer-1',
    name: '书房电脑',
    address: '192.168.1.5:8747',
    token: 'test-token',
    platform: 'desktop',
    hasServer: true,
    autoSync: true,
    transport: 'ws',
    lastGoodAddress: '192.168.1.5:8747',
    lastFailure: { code: 'timeout', at: 50 },
    lastSuccessAt: 40,
    ...overrides,
  }
}

function trackingDeps(result: Diagnosis) {
  const events: string[] = []
  const tested: string[] = []
  const noted: Diagnosis[] = []
  let savedUserAddress = ''
  const deps = {
    async testAddress(address: string): Promise<Diagnosis> {
      events.push('test')
      tested.push(address)
      return result
    },
    async saveUserSettings(): Promise<void> {
      events.push('saveUser')
      savedUserAddress = currentPeer.address
    },
    async saveInternalSettings(): Promise<void> {
      events.push('saveInternal')
    },
    noteManualTest(outcome: Diagnosis): void {
      events.push('noteManualTest')
      noted.push(outcome)
    },
    now: () => 999,
  }
  let currentPeer: PeerConfig
  return {
    deps,
    events,
    tested,
    noted,
    savedUserAddress: () => savedUserAddress,
    bind(peer: PeerConfig) {
      currentPeer = peer
      return deps
    },
  }
}

describe('isClientOnlyPeer', () => {
  it('treats non-p2p peers without a server as client-only, keeps p2p peers untouched', () => {
    expect(isClientOnlyPeer({ hasServer: false, transport: 'http' })).toBe(true)
    expect(isClientOnlyPeer({ hasServer: false, transport: undefined })).toBe(true)
    expect(isClientOnlyPeer({ hasServer: true, transport: 'http' })).toBe(false)
    expect(isClientOnlyPeer({ hasServer: false, transport: 'p2p' })).toBe(false)
  })
})

describe('changePeerAddress', () => {
  it('非法或空的 host:port 被拒：不保存、不测试、不改地址也不记诊断', async () => {
    const peer = makePeer()
    const track = trackingDeps({ ok: true, code: 'ok', at: 999 })
    track.bind(peer)
    const result = await changePeerAddress(peer, 'not-an-address', track.deps)
    expect(result).toEqual({ ok: false, code: 'address-invalid', at: 999 })
    expect(track.events).toEqual([])
    expect(peer.address).toBe('192.168.1.5:8747')
    expect(peer.lastGoodAddress).toBe('192.168.1.5:8747')
    expect(peer.lastFailure).toEqual({ code: 'timeout', at: 50 })
    expect(peer.lastSuccessAt).toBe(40)
  })

  it('合法地址先按归一值保存并立即测试；成功后写当前地址与 lastGood，并沿用成功/失败互不覆盖', async () => {
    const peer = makePeer()
    const success: Diagnosis = { ok: true, code: 'ok', at: 800, deviceName: '书房电脑', platform: 'desktop' }
    const track = trackingDeps(success)
    track.bind(peer)
    const result = await changePeerAddress(peer, 'http://192.168.1.8:8747/', track.deps)
    expect(result).toEqual(success)
    expect(track.tested).toEqual(['192.168.1.8:8747'])
    expect(track.savedUserAddress()).toBe('192.168.1.8:8747')
    expect(track.events).toEqual(['saveUser', 'test', 'saveInternal', 'noteManualTest'])
    expect(track.noted).toEqual([success])
    expect(peer.address).toBe('192.168.1.8:8747')
    expect(peer.lastGoodAddress).toBe('192.168.1.8:8747')
    expect(peer.lastSuccessAt).toBe(800)
    expect(peer.lastFailure).toEqual({ code: 'timeout', at: 50 })
  })

  it('新地址测试失败：新地址保留、lastGood 不写成失败地址，记录失败分类并通知手动测试', async () => {
    const peer = makePeer()
    const failure: Diagnosis = { ok: false, code: 'unauthorized', at: 700 }
    const track = trackingDeps(failure)
    track.bind(peer)
    const result = await changePeerAddress(peer, '192.168.1.9:8747', track.deps)
    expect(result).toEqual(failure)
    expect(track.tested).toEqual(['192.168.1.9:8747'])
    expect(track.events).toEqual(['saveUser', 'test', 'saveInternal', 'noteManualTest'])
    expect(track.noted).toEqual([failure])
    expect(peer.address).toBe('192.168.1.9:8747')
    expect(peer.lastGoodAddress).toBe('192.168.1.5:8747')
    expect(peer.lastFailure).toEqual({ code: 'unauthorized', at: 700 })
    expect(peer.lastSuccessAt).toBe(40)
  })
})
