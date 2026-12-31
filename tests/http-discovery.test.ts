import { describe, expect, it, vi } from 'vitest'

import {
  candidateDiscoveryPorts,
  extractPrivateIpv4FromCandidates,
  httpDiscoveryHosts,
  probeLanHello,
  scanHttpDiscovery,
} from '../src/platform/http-discovery'
import type { HttpFn } from '../src/platform/client'

function helloReply(deviceId: string, deviceName: string, platform: 'desktop' | 'mobile' = 'desktop', status = 200) {
  return {
    status,
    text: JSON.stringify({ ok: status === 200, protocol: 1, deviceId, deviceName, platform, hasServer: true }),
  }
}

describe('mobile HTTP LAN discovery pure helpers', () => {
  it('candidate ports include preferred port, default 8747 and fallback 8748, deduped', () => {
    expect(candidateDiscoveryPorts(8747)).toEqual([8747, 8748])
    expect(candidateDiscoveryPorts(8748)).toEqual([8748, 8747])
    expect(candidateDiscoveryPorts(9123)).toEqual([9123, 8747, 8748])
    expect(candidateDiscoveryPorts(0)).toEqual([8747, 8748])
    expect(candidateDiscoveryPorts(undefined)).toEqual([8747, 8748])
  })

  it('extracts only private LAN IPv4s from WebRTC candidate strings (ignores IPv6, public IPs, malformed)', () => {
    const lines = [
      'candidate:1 1 udp 2122129151 192.168.1.87 50000 typ host generation 0',
      'a=candidate:2 1 udp 2122129151 10.0.0.12 50001 typ host generation 0',
      'candidate:3 1 udp 2122129151 172.16.5.20 50002 typ host generation 0',
      'candidate:4 1 udp 2122129151 192.168.1.87 50003 typ host generation 0',
      'candidate:5 1 udp 2122129151 8.8.8.8 50004 typ host generation 0',
      'candidate:6 1 udp 2122129151 100.64.1.2 50005 typ host generation 0',
      'candidate:7 1 udp 2122129151 2409:8a44::1234 50006 typ host generation 0',
      'candidate:8 1 tcp 1518 127.0.0.1 9 typ host tcptype active',
      'candidate:9 1 udp 1 abcd.local 50007 typ host',
    ]
    expect(extractPrivateIpv4FromCandidates(lines)).toEqual(['192.168.1.87', '10.0.0.12', '172.16.5.20'])
  })

  it('builds /24 host candidates across .1-.254 (self filtered by deviceId, not IP) with priority hosts first; falls back when empty', () => {
    const hosts = httpDiscoveryHosts(['192.168.1.87', '192.168.1.87', 'not-ip', '127.0.0.1'], ['192.168.1.45'])
    expect(hosts).toHaveLength(254)
    expect(hosts[0]).toBe('192.168.1.45')
    expect(hosts[1]).toBe('192.168.1.1')
    expect(hosts).toContain('192.168.1.87')
    expect(hosts).not.toContain('192.168.1.255')
    expect(hosts).not.toContain('192.168.1.0')

    const fallback = httpDiscoveryHosts([])
    expect(fallback.length).toBeGreaterThanOrEqual(254 * 3)
    expect(fallback).toContain('192.168.1.45')
    expect(fallback).toContain('192.168.31.10')
  })

  it('discovers a peer running on the same IP but different port as local address (self filtered only by deviceId)', async () => {
    const http: HttpFn = async (req) => {
      if (req.url === 'http://192.168.1.45:8747/api') return helloReply('pc-other-instance', '书房电脑')
      return Promise.reject(new Error('ECONNREFUSED'))
    }
    const found = await scanHttpDiscovery({
      http,
      selfDeviceId: 'self-same-ip',
      preferredPort: 8748,
      localIps: async () => ['192.168.1.45'],
      concurrency: 8,
    })
    expect(found.map((p) => p.deviceId)).toEqual(['pc-other-instance'])
  })

  it('scanHttpDiscovery finds desktop on fallback port 8748 from phone IP subnet, skips self/errors, dedups by deviceId', async () => {
    const seenUrls: string[] = []
    const http: HttpFn = async (req) => {
      seenUrls.push(req.url)
      if (req.url === 'http://192.168.1.45:8748/api') return helloReply('pc-1', '包仔的 Windows 工作站')
      if (req.url === 'http://192.168.1.99:8747/api') return helloReply('self-phone', '本手机', 'mobile')
      if (req.url === 'http://192.168.1.50:8747/api') return helloReply('pc-2', '书房电脑')
      if (req.url === 'http://192.168.1.50:8748/api') return helloReply('pc-2', '书房电脑')
      if (req.url === 'http://192.168.1.60:8747/api') return { status: 200, text: '<html>router</html>' }
      if (req.url === 'http://192.168.1.61:8747/api') return { status: 200, text: JSON.stringify({ ok: true, protocol: 2, deviceId: 'wrong-proto' }) }
      return Promise.reject(new Error('ECONNREFUSED'))
    }
    const localIps = vi.fn(async () => ['192.168.1.87'])

    const found = await scanHttpDiscovery({
      http,
      selfDeviceId: 'self-phone',
      preferredPort: 8747,
      localIps,
      concurrency: 8,
      now: () => 1_700_000_000_000,
    })

    expect(localIps).toHaveBeenCalledTimes(1)
    expect(found.map((p) => p.deviceId).sort()).toEqual(['pc-1', 'pc-2'])
    const pc1 = found.find((p) => p.deviceId === 'pc-1')!
    expect(pc1).toMatchObject({
      deviceName: '包仔的 Windows 工作站',
      address: '192.168.1.45:8748',
      port: 8748,
      platform: 'desktop',
      lastSeenAt: 1_700_000_000_000,
    })
    expect(seenUrls.every((url) => url.startsWith('http://192.168.1.'))).toBe(true)
  })

  it('scanHttpDiscovery honours extraLocalIps when WebRTC returns no IPv4 (mDNS-hidden fallback)', async () => {
    const http: HttpFn = async (req) => {
      if (req.url === 'http://10.0.5.8:8747/api') return helloReply('pc-lan', 'LAN PC')
      return Promise.reject(new Error('unreachable'))
    }
    const found = await scanHttpDiscovery({
      http,
      selfDeviceId: 'self-phone',
      preferredPort: 8747,
      extraLocalIps: ['10.0.5.99'],
      localIps: async () => [],
      concurrency: 8,
    })
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ deviceId: 'pc-lan', address: '10.0.5.8:8747' })
  })

  it('probeLanHello delegates to helloPeer over http with timeout and propagates failure', async () => {
    const httpOk = vi.fn(async () => helloReply('pc-from-http', 'HTTP PC'))
    const viaHttp = await probeLanHello({ address: '192.168.1.45:8747', http: httpOk, timeoutMs: 600 })
    expect(viaHttp).toEqual({ deviceId: 'pc-from-http', deviceName: 'HTTP PC', platform: 'desktop' })
    expect(httpOk).toHaveBeenCalledTimes(1)

    const httpFail = vi.fn(async () => {
      throw new Error('timeout')
    })
    await expect(probeLanHello({ address: '192.168.1.99:8747', http: httpFail, timeoutMs: 200 })).rejects.toThrow()
    expect(httpFail).toHaveBeenCalledTimes(1)
  })

  it('scanHttpDiscovery calls onFound immediately per peer and stops picking new tasks after grace window', async () => {
    const onFound = vi.fn()
    let clock = 0
    const http: HttpFn = async (req) => {
      if (req.url === 'http://192.168.1.2:8747/api') return helloReply('pc-found', '书房电脑')
      return Promise.reject(new Error('ECONNREFUSED'))
    }
    const found = await scanHttpDiscovery({
      http,
      selfDeviceId: 'self-phone',
      preferredPort: 8747,
      localIps: async () => ['192.168.1.87'],
      concurrency: 1,
      now: () => {
        clock += 100
        return clock
      },
      onFound: (p) => {
        onFound(p)
        clock += 2_000
      },
    })
    expect(onFound).toHaveBeenCalledTimes(1)
    expect(onFound.mock.calls[0]?.[0]).toMatchObject({ deviceId: 'pc-found', address: '192.168.1.2:8747' })
    expect(found).toHaveLength(1)
  })
})
