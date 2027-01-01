import { describe, expect, it } from 'vitest'

import { peerAddressCandidates } from '../src/core/peer-address'
import { connectionSignature, defaultSettings, normalizeSettings } from '../src/core/settings'
import type { Settings } from '../src/core/types'

describe('settings peer diagnostics', () => {
  it('旧配置迁移 lastGoodAddress，保留合法 lastDiscoveredAddress，坏值丢弃并可往返', () => {
    const settings = normalizeSettings({
      peers: [
        { id: 'old', token: 't', address: '192.168.1.5:8747' },
        {
          id: 'explicit',
          token: 't',
          address: '192.168.1.5:8747',
          lastGoodAddress: 'http://192.168.1.8:8747/',
          lastDiscoveredAddress: '192.168.1.9:8747',
        },
        { id: 'bad', token: 't', address: 'not-an-address', lastGoodAddress: 'nope', lastDiscoveredAddress: 'also bad' },
        { id: 'badlg', token: 't', address: '192.168.1.5:8747', lastGoodAddress: 'bad value' },
      ],
    })
    expect(settings.peers[0]).toMatchObject({ address: '192.168.1.5:8747', lastGoodAddress: '192.168.1.5:8747' })
    expect(settings.peers[0]?.lastDiscoveredAddress).toBeUndefined()
    expect(settings.peers[1]).toMatchObject({
      address: '192.168.1.5:8747',
      lastGoodAddress: '192.168.1.8:8747',
      lastDiscoveredAddress: '192.168.1.9:8747',
    })
    expect(settings.peers[2]).toMatchObject({
      address: '',
      lastGoodAddress: undefined,
      lastDiscoveredAddress: undefined,
    })
    expect(settings.peers[3]?.lastGoodAddress).toBeUndefined()

    const again = normalizeSettings({ peers: settings.peers })
    expect(again.peers[0]?.lastGoodAddress).toBe('192.168.1.5:8747')
    expect(again.peers[1]).toMatchObject({
      lastGoodAddress: '192.168.1.8:8747',
      lastDiscoveredAddress: '192.168.1.9:8747',
    })
    expect(again.peers[2]).toMatchObject({ address: '', lastGoodAddress: undefined, lastDiscoveredAddress: undefined })
    expect(peerAddressCandidates(again.peers[1]!)).toEqual([
      { address: '192.168.1.5:8747', source: 'current' },
      { address: '192.168.1.8:8747', source: 'last-good' },
      { address: '192.168.1.9:8747', source: 'discovered' },
    ])
  })

  it('p2p 设备重载后保留 p2p:<deviceId> 地址，不带候补地址；地址为空时补回', () => {
    const settings = normalizeSettings({
      peers: [
        { id: '1122334455667788', name: '云上', token: 't', address: 'p2p:1122334455667788', transport: 'p2p' },
        { id: 'aabbccddeeff0011', token: 't2', address: '', transport: 'p2p' },
        {
          id: 'ccddeeff00112233',
          token: 't3',
          address: 'not-an-address',
          transport: 'p2p',
          lastGoodAddress: '192.168.1.5:8747',
          lastDiscoveredAddress: '192.168.1.9:8747',
        },
      ],
    })
    expect(settings.peers[0]).toMatchObject({ address: 'p2p:1122334455667788', transport: 'p2p' })
    expect(settings.peers[1]?.address).toBe('p2p:aabbccddeeff0011')
    expect(settings.peers[2]).toMatchObject({
      address: 'p2p:ccddeeff00112233',
      lastGoodAddress: undefined,
      lastDiscoveredAddress: undefined,
    })
    const again = normalizeSettings({ peers: settings.peers })
    expect(again.peers.map((peer) => [peer?.address, peer?.lastGoodAddress, peer?.lastDiscoveredAddress])).toEqual([
      ['p2p:1122334455667788', undefined, undefined],
      ['p2p:aabbccddeeff0011', undefined, undefined],
      ['p2p:ccddeeff00112233', undefined, undefined],
    ])
    expect(peerAddressCandidates(again.peers[0]!)).toEqual([{ address: 'p2p:1122334455667788', source: 'current' }])
  })


  it('重载后 encryption-failed 分类不降级成 unknown，仍按加密失败提示', () => {
    const settings = normalizeSettings({
      peers: [
        {
          id: 'a',
          name: 'A',
          address: '192.168.1.2:8747',
          token: 't',
          platform: 'desktop',
          hasServer: true,
          lastFailure: { code: 'encryption-failed', at: 111 },
        },
      ],
    })
    expect(settings.peers[0]?.lastFailure).toEqual({ code: 'encryption-failed', at: 111 })
    expect(normalizeSettings({ peers: settings.peers }).peers[0]?.lastFailure).toEqual({
      code: 'encryption-failed',
      at: 111,
    })
  })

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

  it('已有 lastSuccessAt 时也吸收更新的 lastSyncAt，入站同步成功后重载不再显示离线', () => {
    const settings = normalizeSettings({
      peers: [
        { id: 'a', token: 't', address: '192.168.1.2:8747', lastSuccessAt: 100, lastSyncAt: 300 },
        { id: 'b', token: 't', address: '192.168.1.3:8747', lastSuccessAt: 400, lastSyncAt: 300 },
      ],
    })
    expect(settings.peers[0]?.lastSuccessAt).toBe(300)
    expect(settings.peers[1]?.lastSuccessAt).toBe(400)
  })

  it('clears stale address-invalid failures on client-only peers only', () => {
    const settings = normalizeSettings({
      peers: [
        { id: 'phone', token: 't', address: '', hasServer: false, lastFailure: { code: 'address-invalid', at: 10 } },
        { id: 'server', token: 't', address: '192.168.1.2:8747', hasServer: true, lastFailure: { code: 'address-invalid', at: 10 } },
      ],
    })
    expect(settings.peers[0]?.lastFailure).toBeUndefined()
    expect(settings.peers[1]?.lastFailure).toEqual({ code: 'address-invalid', at: 10 })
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

  it('设置签名只在设置/配对真正变化时改变，不因引擎写入的诊断时间戳变化', () => {
    const base = defaultSettings()
    base.peers = [
      {
        id: 'a',
        name: 'A',
        address: '192.168.1.2:8747',
        token: 't',
        platform: 'desktop',
        hasServer: true,
        autoSync: true,
        transport: 'ws',
      },
    ]
    const sig = connectionSignature(base)
    expect(sig).not.toBe('')
    const clone = (): Settings => ({ ...base, peers: base.peers.map((peer) => ({ ...peer })) })

    const diagnosticOnly = clone()
    diagnosticOnly.peers[0]!.lastFailure = { code: 'unauthorized', at: 1 }
    diagnosticOnly.peers[0]!.lastSuccessAt = 5
    diagnosticOnly.peers[0]!.lastSyncAt = 9
    diagnosticOnly.peers[0]!.lastSeenAt = 11
    diagnosticOnly.peers[0]!.lastGoodAddress = '192.168.1.5:8747'
    diagnosticOnly.peers[0]!.lastDiscoveredAddress = '192.168.1.9:8747'
    expect(connectionSignature(diagnosticOnly)).toBe(sig)

    const mutations: Array<(settings: Settings) => void> = [
      (settings) => {
        settings.encryption = false
      },
      (settings) => {
        settings.peers[0]!.address = '192.168.1.9:8747'
      },
      (settings) => {
        settings.peers[0]!.token = 't2'
      },
      (settings) => {
        settings.peers[0]!.transport = 'http'
      },
      (settings) => {
        settings.peers[0]!.hasServer = false
      },
      (settings) => {
        settings.peers[0]!.autoSync = false
      },
      (settings) => {
        settings.peers[0]!.name = 'Renamed'
      },
      (settings) => {
        settings.peers.push({ ...settings.peers[0]!, id: 'b' })
      },
      (settings) => {
        settings.deviceName = 'other'
      },
      (settings) => {
        settings.showStatusBar = false
      },
      (settings) => {
        settings.syncIntervalSec = 60
      },
      (settings) => {
        settings.discoveryEnabled = false
      },
    ]
    for (const mutate of mutations) {
      const changed = clone()
      mutate(changed)
      expect(connectionSignature(changed)).not.toBe(sig)
    }
  })
})

describe('S8 version retention setting normalization', () => {
  it('defaults to 30 days and migrates old configs without the field to 30', () => {
    expect(defaultSettings().versionRetentionDays).toBe(30)
    expect(normalizeSettings({}).versionRetentionDays).toBe(30)
    expect(normalizeSettings({ versionRetentionDays: undefined }).versionRetentionDays).toBe(30)
    expect(normalizeSettings({ versionRetentionDays: 0 }).versionRetentionDays).toBe(0)
  })

  it('keeps 0 as unlimited and falls back to 30 for bad values', () => {
    for (const bad of [-1, -30, '0', 'abc', null, true, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(normalizeSettings({ versionRetentionDays: bad as never }).versionRetentionDays, String(bad)).toBe(30)
    }
    expect(normalizeSettings({ versionRetentionDays: 7 }).versionRetentionDays).toBe(7)
    expect(normalizeSettings({ versionRetentionDays: 36500 }).versionRetentionDays).toBe(36500)
    expect(normalizeSettings({ versionRetentionDays: 999999 }).versionRetentionDays).toBe(36500)
    expect(normalizeSettings({ versionRetentionDays: 7.9 }).versionRetentionDays).toBe(7)
  })
})

describe('审计项 4/5/6/7/14 新设置归一', () => {
  it('旧配置不含新字段，保持兼容（安全默认不落盘）', () => {
    const legacy = normalizeSettings({ peers: [{ id: 'x', token: 't', address: '192.168.1.2' }] })
    expect(legacy.wsLimits).toBeUndefined()
    expect(legacy.discoverySegments).toBeUndefined()
    expect(legacy.turn).toBeUndefined()
    expect(legacy.transportSecurity).toBeUndefined()
    expect(legacy.tls).toBeUndefined()
  })

  it('wsLimits 坏值归一到安全区间', () => {
    const out = normalizeSettings({ wsLimits: { maxConnections: -3, pingIntervalMs: 5 } })
    expect(out.wsLimits?.maxConnections).toBe(1)
    expect(out.wsLimits?.pingIntervalMs).toBeGreaterThanOrEqual(1_000)
  })

  it('自定义网段只保留私有前缀，公网/非法丢弃', () => {
    const out = normalizeSettings({ discoverySegments: ['192.168.10', '8.8.8.8', '10.0.0.2'] })
    expect(out.discoverySegments).toEqual(['192.168.10', '10.0.0'])
  })

  it('TURN 只认 turn:/turns: 地址，凭据限长', () => {
    const out = normalizeSettings({
      turn: { urls: ['turns://t.example:3478', 'ws://bad.example'], username: 'u', credential: 'secret' },
    })
    expect(out.turn?.urls).toEqual(['turns://t.example:3478'])
    expect(out.turn?.username).toBe('u')
    expect(out.turn?.credential).toBe('secret')
  })

  it('传输安全默认关闭宽松例外；TLS 半配剥离', () => {
    const out = normalizeSettings({ transportSecurity: { allowLoopbackHttp: 1, requireTls: 'yes' } })
    expect(out.transportSecurity).toEqual({ allowLoopbackHttp: false, requireTls: false })
    const tls = normalizeSettings({ tls: { cert: ' CERT ', key: '' } })
    expect(tls.tls).toBeUndefined()
  })
})
