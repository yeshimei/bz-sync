import { describe, expect, it } from 'vitest'

import {
  isSamePeerTarget,
  markPeerAddressGood,
  peerAddressCandidates,
  recordPeerDiscovery,
  selectPeerCandidateAddresses,
} from '../src/core/peer-address'
import type { PeerConfig } from '../src/core/types'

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
    ...overrides,
  }
}

describe('peer address memory', () => {
  it('候选按 当前→上次可用→发现候补 排序，归一后去重并丢弃非法值', () => {
    const peer = makePeer({
      address: 'http://192.168.1.5:8747/',
      lastGoodAddress: '192.168.1.5:8747',
      lastDiscoveredAddress: '192.168.1.6:8747',
    })
    expect(peerAddressCandidates(peer)).toEqual([
      { address: '192.168.1.5:8747', source: 'current' },
      { address: '192.168.1.6:8747', source: 'discovered' },
    ])

    expect(
      peerAddressCandidates({
        address: 'not-an-address',
        lastGoodAddress: '10.0.0.2:8747',
        lastDiscoveredAddress: 'bad value',
      }),
    ).toEqual([{ address: '10.0.0.2:8747', source: 'last-good' }])

    expect(peerAddressCandidates(makePeer({ address: '', lastGoodAddress: undefined, lastDiscoveredAddress: undefined }))).toEqual([])
    expect(
      peerAddressCandidates({
        address: '192.168.1.5:8747',
        lastGoodAddress: '192.168.1.6:8747',
        lastDiscoveredAddress: '192.168.1.7:8747',
      }),
    ).toEqual([
      { address: '192.168.1.5:8747', source: 'current' },
      { address: '192.168.1.6:8747', source: 'last-good' },
      { address: '192.168.1.7:8747', source: 'discovered' },
    ])
  })

  it('p2p 设备地址作为唯一当前候选；非法 p2p 地址不作为候选', () => {
    const p2p = makePeer({
      transport: 'p2p',
      address: 'p2p:1122334455667788',
      lastGoodAddress: undefined,
      lastDiscoveredAddress: undefined,
    })
    expect(peerAddressCandidates(p2p)).toEqual([{ address: 'p2p:1122334455667788', source: 'current' }])
    expect(selectPeerCandidateAddresses(p2p, false)).toEqual(['p2p:1122334455667788'])
    expect(peerAddressCandidates(makePeer({ transport: 'p2p', address: 'p2p:' }))).toEqual([])
    expect(peerAddressCandidates(makePeer({ transport: 'p2p', address: 'p2p:bad value' }))).toEqual([])
    expect(peerAddressCandidates(makePeer({ transport: 'p2p', address: 'p2p:abc/../def' }))).toEqual([])
    expect(peerAddressCandidates(makePeer({ transport: 'p2p', address: `p2p:${'a'.repeat(65)}` }))).toEqual([])
  })


  it('发现到已配对设备只写合法候补地址，绝不改当前 address 或上次可用地址', () => {
    const peer = makePeer()
    expect(recordPeerDiscovery(peer, 'http://192.168.1.9:8747/')).toBe(true)
    expect(peer.lastDiscoveredAddress).toBe('192.168.1.9:8747')
    expect(peer.address).toBe('192.168.1.5:8747')
    expect(peer.lastGoodAddress).toBeUndefined()

    expect(recordPeerDiscovery(peer, '192.168.1.9:8747')).toBe(false)
    expect(recordPeerDiscovery(peer, 'not-an-address')).toBe(false)
    expect(peer.lastDiscoveredAddress).toBe('192.168.1.9:8747')
    expect(peer.address).toBe('192.168.1.5:8747')

    // 即使当前地址为空（如等待配对的旧配置），UDP 发现也只作候补，绝不直接填当前地址
    const empty = makePeer({ address: '', lastGoodAddress: undefined })
    expect(recordPeerDiscovery(empty, '192.168.1.7:8747')).toBe(true)
    expect(empty.address).toBe('')
    expect(empty.lastDiscoveredAddress).toBe('192.168.1.7:8747')
  })

  it('未加密模式只允许当前地址（不把明文 token 发往候补）；加密模式返回全部候选', () => {
    const peer = makePeer({
      address: '192.168.1.5:8747',
      lastGoodAddress: '192.168.1.6:8747',
      lastDiscoveredAddress: '192.168.1.7:8747',
    })
    expect(selectPeerCandidateAddresses(peer, false)).toEqual(['192.168.1.5:8747'])
    expect(selectPeerCandidateAddresses(peer, true)).toEqual([
      '192.168.1.5:8747',
      '192.168.1.6:8747',
      '192.168.1.7:8747',
    ])
    const noCurrent = makePeer({
      address: 'not-an-address',
      lastGoodAddress: '192.168.1.6:8747',
      lastDiscoveredAddress: '192.168.1.7:8747',
    })
    expect(selectPeerCandidateAddresses(noCurrent, false)).toEqual([])
    expect(selectPeerCandidateAddresses(noCurrent, true)).toEqual(['192.168.1.6:8747', '192.168.1.7:8747'])
  })

  it('测试结果只在同 peer 的地址与令牌都未变时写回；同地址换 token 不误记成功', () => {
    const launch = { address: '192.168.1.5:8747', token: 'token-a' }
    expect(isSamePeerTarget({ address: '192.168.1.5:8747', token: 'token-a' }, launch)).toBe(true)
    expect(isSamePeerTarget({ address: '192.168.1.5:8747', token: 'token-b' }, launch)).toBe(false)
    expect(isSamePeerTarget({ address: '192.168.1.6:8747', token: 'token-a' }, launch)).toBe(false)
    expect(isSamePeerTarget(undefined, launch)).toBe(false)
  })

  it('只有验证成功才把归一地址同时写成当前地址与上次可用地址；非法值不动', () => {
    const peer = makePeer({ address: '192.168.1.5:8747', lastGoodAddress: '192.168.1.4:8747' })
    expect(markPeerAddressGood(peer, 'http://192.168.1.8:8747/')).toBe(true)
    expect(peer.address).toBe('192.168.1.8:8747')
    expect(peer.lastGoodAddress).toBe('192.168.1.8:8747')
    expect(markPeerAddressGood(peer, 'bad')).toBe(false)
    expect(peer.address).toBe('192.168.1.8:8747')
    expect(peer.lastGoodAddress).toBe('192.168.1.8:8747')
  })
})
