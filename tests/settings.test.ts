import { describe, expect, it } from 'vitest'

import { normalizeSettings } from '../src/core/settings'

describe('settings peer diagnostics', () => {
  it('重载后保留每台设备的上次失败分类与时间、上次成功时间', () => {
    const settings = normalizeSettings({
      peers: [
        {
          id: 'a',
          name: 'A',
          address: '192.168.1.2:8747',
          token: 't',
          platform: 'desktop',
          hasServer: true,
          lastFailure: { code: 'http-502', at: 111 },
          lastSuccessAt: 99,
        },
        {
          id: 'b',
          name: 'B',
          address: '192.168.1.3:8747',
          token: 't2',
          platform: 'mobile',
          hasServer: true,
          lastSuccessAt: 50,
        },
      ],
    })
    expect(settings.peers[0]?.lastFailure).toEqual({ code: 'http-502', at: 111 })
    expect(settings.peers[0]?.lastSuccessAt).toBe(99)
    expect(settings.peers[1]?.lastFailure).toBeUndefined()
    expect(settings.peers[1]?.lastSuccessAt).toBe(50)
  })

  it('旧配置没有 lastSuccessAt 时从 lastSyncAt 迁移，不把已同步过的设备显示成从未连上', () => {
    const settings = normalizeSettings({
      peers: [{ id: 'a', token: 't', address: '192.168.1.2:8747', lastSyncAt: 500 }],
    })
    expect(settings.peers[0]?.lastSuccessAt).toBe(500)
    const noSuccess = normalizeSettings({ peers: [{ id: 'b', token: 't' }] })
    expect(noSuccess.peers[0]?.lastSuccessAt).toBeUndefined()
  })

  it('坏记录不炸，非数值时间丢弃，分类码归一（不原样保留任意长文）', () => {
    const settings = normalizeSettings({
      peers: [
        { id: 'a', token: 't', lastFailure: { code: '/very/secret/token path', at: 'x' }, lastSuccessAt: '2' },
        { id: 'b', token: 't', lastFailure: { code: 'timeout', at: 7 }, lastSuccessAt: Number.NaN },
        { id: 'c', token: 't', lastFailure: { code: '/very/secret/token path', at: 8 } },
      ],
    })
    expect(settings.peers[0]?.lastFailure).toBeUndefined()
    expect(settings.peers[0]?.lastSuccessAt).toBeUndefined()
    expect(settings.peers[1]?.lastFailure).toEqual({ code: 'timeout', at: 7 })
    expect(settings.peers[1]?.lastSuccessAt).toBeUndefined()
    expect(settings.peers[2]?.lastFailure).toEqual({ code: 'unknown', at: 8 })
  })
})
