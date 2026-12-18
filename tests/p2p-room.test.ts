import { describe, expect, it } from 'vitest'

import {
  p2pPairPassword,
  p2pPairRoomId,
  p2pPassword,
  p2pRoomId,
} from '../src/platform/p2p-room'

describe('p2p room derivation', () => {
  it('derives a stable room id and password from the six-digit code', () => {
    expect(p2pRoomId('123456')).toBe(p2pRoomId('123456'))
    expect(p2pRoomId('123456')).not.toBe(p2pRoomId('654321'))
    expect(p2pRoomId('123456')).toMatch(/^bz-[0-9a-f]{32}$/)
    expect(p2pPassword('123456')).toContain('123456')
  })

  it('derives the same persistent room for both paired devices regardless of order', () => {
    const a = p2pPairRoomId('device-a', 'device-b', 'token-1')
    expect(a).toBe(p2pPairRoomId('device-b', 'device-a', 'token-1'))
    expect(a).not.toBe(p2pPairRoomId('device-a', 'device-b', 'token-2'))
    expect(a).toMatch(/^bz-[0-9a-f]{32}$/)
    expect(p2pPairPassword('token-1')).toBe(p2pPairPassword('token-1'))
    expect(p2pPairPassword('token-1')).not.toBe(p2pPairPassword('token-2'))
  })

  it('does not take vaultId as an input: room depends only on pair and token', () => {
    const left = p2pPairRoomId('dev-1', 'dev-2', 'tok')
    // 同一对设备、同一 token 下，不存在第二个输入参与派生；重复调用结果一致。
    expect(left).toBe(p2pPairRoomId('dev-1', 'dev-2', 'tok'))
  })
})
