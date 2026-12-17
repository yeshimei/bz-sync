import { describe, expect, it } from 'vitest'

import { buildDiagnostics, diagnosticsBaseName, type DiagnosticsInput } from '../src/core/diagnostics'

function sampleInput(overrides: Partial<DiagnosticsInput> = {}): DiagnosticsInput {
  return {
    generatedAt: Date.UTC(2026, 11, 17, 4, 30, 0),
    version: '0.1.0',
    platform: 'desktop',
    os: 'win32',
    port: 8747,
    serverEnabled: true,
    serverRunning: true,
    wsEnabled: true,
    discoveryEnabled: true,
    encryption: true,
    autoSync: true,
    syncIntervalSec: 30,
    deviceName: '书房电脑',
    addresses: [
      { name: 'Wi-Fi', address: '192.168.1.23', usable: true },
      { name: 'vEthernet (WSL)', address: '172.24.0.1', usable: false, reason: 'virtual' },
    ],
    peers: [
      {
        name: '我的手机',
        platform: 'mobile',
        address: '192.168.1.30:8747',
        transport: 'ws',
        lastSyncAt: 1700000000000,
        lastSuccessAt: 1700000000000,
        lastFailure: { code: 'timeout', at: 1699999999000 },
      },
    ],
    errors: [{ at: 1700000000000, peerName: '我的手机', detail: 'timeout' }],
    serverError: undefined,
    ...overrides,
  }
}

describe('diagnostics export', () => {
  it('输出含版本/平台/端口/开关/带网卡名的地址/设备结果/错误摘要的 markdown 与可解析 JSON', () => {
    const out = buildDiagnostics(sampleInput())
    expect(out.markdown).not.toBe('')
    expect(out.markdown).toContain('0.1.0')
    expect(out.markdown).toContain('desktop')
    expect(out.markdown).toContain('8747')
    expect(out.markdown).toContain('Wi-Fi')
    expect(out.markdown).toContain('192.168.1.23')
    expect(out.markdown).toContain('vEthernet (WSL)')
    expect(out.markdown).toContain('我的手机')
    expect(out.markdown).toContain('书房电脑')
    expect(out.markdown).toContain('timeout')
    const snapshot = JSON.parse(out.json) as {
      format: string
      generatedAt: number
      plugin: { version: string; platform: string; os?: string; deviceName?: string }
      server: { port: number; serverRunning: boolean; encryption: boolean }
      addresses: Array<{ name: string; address: string; usable: boolean }>
      peers: Array<{ name: string; platform?: string; lastFailure?: { code: string; at: number } }>
      recentErrors: Array<{ code: string; at: number }>
    }
    expect(snapshot.format).toBe('bz-sync-diagnostics')
    expect(snapshot.generatedAt).toBe(sampleInput().generatedAt)
    expect(snapshot.plugin).toMatchObject({ version: '0.1.0', platform: 'desktop', os: 'win32', deviceName: '书房电脑' })
    expect(snapshot.server).toMatchObject({ port: 8747, serverRunning: true, encryption: true })
    expect(snapshot.addresses[0]).toMatchObject({ name: 'Wi-Fi', address: '192.168.1.23', usable: true })
    expect(snapshot.peers[0]).toMatchObject({ name: '我的手机', platform: 'mobile', lastFailure: { code: 'timeout', at: 1699999999000 } })
    expect(snapshot.recentErrors).toEqual([{ at: 1700000000000, peer: '我的手机', code: 'timeout' }])
  })

  it('加密失败规范码在设备结果与错误摘要里不被改写成 unknown', () => {
    const input = sampleInput({
      peers: [
        {
          name: '我的手机',
          platform: 'mobile',
          address: '192.168.1.30:8747',
          lastFailure: { code: 'encryption-failed', at: 1700000000000 },
        },
      ],
      errors: [{ at: 1700000000001, peerName: '我的手机', detail: 'bad-envelope' }],
    })
    const out = buildDiagnostics(input)
    const snapshot = JSON.parse(out.json) as {
      peers: Array<{ lastFailure?: { code: string } }>
      recentErrors: Array<{ code: string }>
    }
    expect(snapshot.peers[0]?.lastFailure?.code).toBe('encryption-failed')
    expect(snapshot.recentErrors[0]?.code).toBe('encryption-failed')
    expect(out.markdown).toContain('encryption-failed')
    expect(out.json).not.toContain('"code": "unknown"')
  })

  it('导出文件名用本地时间戳到毫秒，同名 md/json 共用', () => {
    const ts = new Date(2026, 11, 17, 12, 30, 5, 42).getTime()
    expect(diagnosticsBaseName(ts)).toBe('bz-sync-diagnostics-20261217-123005-042')
  })

  it('只留最近 50 条错误摘要；名称/地址去控制字符并截断；token/配对码/secret/路径/正文都不出现', () => {
    const secrets = ['tok-SECRET-123', 'pair-CODE-654321', 'qr-SECRET-xyz', 'SECRET note body', '/Users/alice/private/note.md']
    const errors = Array.from({ length: 60 }, (_, index) => ({
      at: 1000 + index,
      peerName: index === 59 ? '我的手机' : `dev\n${'x'.repeat(100)}`,
      detail:
        index % 2 === 0
          ? `timeout token ${secrets[0]} ${secrets[4]}`
          : `unauthorized ${secrets[1]} ${secrets[2]} ${secrets[3]} ${secrets[4]}`,
    }))
    const input = sampleInput({
      errors,
      peers: [
        {
          name: `我的\n${'长'.repeat(200)}`,
          platform: 'mobile',
          address: `192.168.1.30:8747\n${secrets[0]}`,
          lastFailure: { code: 'timeout', at: 123 },
        },
      ],
      addresses: [{ name: `Wi-Fi\n${'a'.repeat(200)}`, address: '192.168.1.23', usable: true }],
      serverError: `bad token ${secrets[0]} ${secrets[4]}`,
    })
    const out = buildDiagnostics(input)
    const both = out.markdown + out.json
    for (const secret of secrets) expect(both).not.toContain(secret)
    const snapshot = JSON.parse(out.json) as {
      recentErrors: Array<{ at: number; peer?: string; code: string }>
      peers: Array<{ name: string; address?: string }>
      addresses: Array<{ name: string }>
      serverError?: string
    }
    expect(snapshot.recentErrors).toHaveLength(50)
    expect(snapshot.recentErrors.map((error) => error.at).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 50 }, (_, index) => 1010 + index),
    )
    expect(snapshot.recentErrors[0]?.at).toBe(1059)
    expect(snapshot.recentErrors[0]?.peer).toBe('我的手机')
    for (const error of snapshot.recentErrors) {
      expect(['timeout', 'unknown']).toContain(error.code)
      expect(error.peer?.includes('\n')).not.toBe(true)
      expect((error.peer ?? '').length).toBeLessThanOrEqual(64)
    }
    expect(snapshot.peers[0]?.name.includes('\n')).toBe(false)
    expect(snapshot.peers[0]?.name.length).toBeLessThanOrEqual(64)
    expect(snapshot.peers[0]?.address).toBeUndefined()
    expect(snapshot.addresses[0]?.name.includes('\n')).toBe(false)
    expect(snapshot.addresses[0]?.name.length).toBeLessThanOrEqual(64)
    expect(snapshot.serverError).toBe('unknown')
    expect(out.markdown).not.toContain('SECRET')
    expect(out.json).not.toContain('SECRET')
  })
})
