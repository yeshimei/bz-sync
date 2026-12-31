// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import {
  COMMON_LAN_PREFIXES,
  candidateDiscoveryPorts,
  extractPrivateIpv4FromCandidates,
  httpDiscoveryHosts,
  lanProbeOctets,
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

  it('builds /24 host candidates across .1-.254 for hint prefixes first, then common router/hotspot prefixes; priority hosts first', () => {
    const hosts = httpDiscoveryHosts(['192.168.1.87', '192.168.1.87', 'not-ip', '127.0.0.1'], ['192.168.1.45'])
    const ownPrefix = hosts.filter((h) => h.startsWith('192.168.1.'))
    expect(ownPrefix).toHaveLength(254)
    expect(hosts[0]).toBe('192.168.1.45')
    expect(hosts[1]).toBe('192.168.1.1')
    expect(hosts).toContain('192.168.1.87')
    expect(ownPrefix).not.toContain('192.168.1.255')
    expect(ownPrefix).not.toContain('192.168.1.0')

    const fallback = httpDiscoveryHosts([])
    expect(fallback.length).toBeGreaterThanOrEqual(254 * COMMON_LAN_PREFIXES.length)
    expect(fallback).toContain('192.168.1.45')
    expect(fallback).toContain('192.168.31.10')
    // 常见热点与家用网段也在候选里（对应社区插件的常用网段表）
    expect(fallback).toContain('192.168.43.1')
    expect(fallback).toContain('192.168.137.1')
    expect(fallback).toContain('172.20.10.1')
    expect(fallback).toContain('10.0.0.1')

    // 上次连过的地址即使不在常见网段里，也排在最前并把它所在网段提前
    const cached = httpDiscoveryHosts([], ['192.168.77.8'])
    expect(cached[0]).toBe('192.168.77.8')
    expect(cached.indexOf('192.168.77.1')).toBeLessThan(cached.indexOf('192.168.1.1'))
  })

  it('probes likely DHCP octets first (1, 2-45, 100-145) and covers every host octet exactly once', () => {
    const quick = lanProbeOctets(true)
    const rest = lanProbeOctets(false)
    expect(quick[0]).toBe(1)
    expect(quick).toContain(2)
    expect(quick).toContain(45)
    expect(quick).toContain(100)
    expect(quick).toContain(145)
    expect(quick).not.toContain(46)
    const all = [...quick, ...rest]
    expect(all).toHaveLength(254)
    expect(new Set(all).size).toBe(254)
    expect(Math.min(...all)).toBe(1)
    expect(Math.max(...all)).toBe(254)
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
    const probedHosts = seenUrls.map((url) => (/^http:\/\/[^/]+\/api$/.test(url) ? new URL(url).hostname : ''))
    expect(probedHosts.every((h) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h))).toBe(true)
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

  it('probes the cached priority host first before sweeping subnets', async () => {
    const seen: string[] = []
    const controller = new AbortController()
    const http: HttpFn = async (req) => {
      seen.push(req.url)
      if (req.url === 'http://192.168.43.22:8747/api') return helloReply('pc-hotspot', '手机热点电脑')
      return Promise.reject(new Error('ECONNREFUSED'))
    }
    const found = await scanHttpDiscovery({
      http,
      selfDeviceId: 'self-phone',
      preferredPort: 8747,
      priorityHosts: ['192.168.43.22'],
      localIps: async () => [],
      concurrency: 1,
      signal: controller.signal,
      onFound: () => controller.abort(),
    })
    expect(seen[0]).toBe('http://192.168.43.22:8747/api')
    expect(found[0]).toMatchObject({ deviceId: 'pc-hotspot', address: '192.168.43.22:8747' })
  })

  it('uses the browser fetch channel first when provided (no requestUrl needed)', async () => {
    const controller = new AbortController()
    const http = vi.fn(async () => {
      throw new Error('requestUrl should not be used when fetch works')
    })
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === 'http://192.168.1.2:8747/api') {
        return {
          status: 200,
          text: async () =>
            JSON.stringify({ ok: true, protocol: 1, deviceId: 'pc-fetch', deviceName: '书房电脑', platform: 'desktop' }),
        }
      }
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    })
    const found = await scanHttpDiscovery({
      http: http as unknown as HttpFn,
      fetchImpl,
      selfDeviceId: 'self-phone',
      preferredPort: 8747,
      localIps: async () => ['192.168.1.87'],
      concurrency: 1,
      signal: controller.signal,
      onFound: () => controller.abort(),
    })
    expect(found[0]).toMatchObject({ deviceId: 'pc-fetch', address: '192.168.1.2:8747' })
    expect(fetchImpl).toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
  })

  it('falls back to requestUrl after the fetch channel is blocked (CORS / mixed content)', async () => {
    const controller = new AbortController()
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    const http: HttpFn = async (req) => {
      if (req.url === 'http://192.168.1.2:8747/api') return helloReply('pc-native', '书房电脑')
      throw new Error('ECONNREFUSED')
    }
    const found = await scanHttpDiscovery({
      http,
      fetchImpl,
      selfDeviceId: 'self-phone',
      preferredPort: 8747,
      localIps: async () => ['192.168.1.87'],
      concurrency: 1,
      signal: controller.signal,
      onFound: () => controller.abort(),
    })
    expect(fetchImpl).toHaveBeenCalled()
    expect(found[0]).toMatchObject({ deviceId: 'pc-native', address: '192.168.1.2:8747' })
  })

  it('does not hit requestUrl for hosts where fetch simply timed out (AbortError)', async () => {
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    })
    const http = vi.fn(async () => helloReply('should-not-appear', 'x'))
    const found = await scanHttpDiscovery({
      http: http as unknown as HttpFn,
      fetchImpl,
      selfDeviceId: 'self-phone',
      preferredPort: 8747,
      extraLocalIps: ['192.168.5.9'],
      localIps: async () => [],
      concurrency: 8,
      budgetMs: 200,
    })
    expect(fetchImpl).toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
    expect(found).toHaveLength(0)
  })
})
