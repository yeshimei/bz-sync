import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import BzSyncPlugin from '../src/main'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import { createT } from '../src/i18n/strings'
import { buildPairingLink } from '../src/core/pairing'
import type { DiscoveredPeer } from '../src/core/discovery-registry'
import { scanHttpDiscovery } from '../src/platform/http-discovery'
import { pairWithPeerLan } from '../src/platform/lan-pair-client'
import { pairWithPeerWs } from '../src/platform/ws-client'
import { pairWithPeer } from '../src/platform/client'

vi.mock('../src/platform/ws-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/ws-client')>()
  return { ...actual, pairWithPeerWs: vi.fn() }
})

vi.mock('../src/platform/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/client')>()
  return { ...actual, pairWithPeer: vi.fn() }
})

vi.mock('../src/platform/http-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/http-discovery')>()
  return { ...actual, scanHttpDiscovery: vi.fn() }
})

vi.mock('../src/platform/lan-pair-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/lan-pair-client')>()
  return { ...actual, pairWithPeerLan: vi.fn() }
})

function makePlugin(overrides: Partial<{ isMobile: boolean; discoveryEnabled: boolean }> = {}): BzSyncPlugin {
  const plugin = new BzSyncPlugin({} as never, { id: 'bz-sync', version: '0.1.0' } as never)
  plugin.settings = { ...defaultSettings(), port: 8747, peers: [], discoveryEnabled: overrides.discoveryEnabled ?? true }
  plugin.state = emptyState('self-device')
  plugin.t = createT('zh')
  plugin.isMobile = overrides.isMobile ?? true
  ;(plugin as unknown as { notify: (msg: string) => void }).notify = () => undefined
  ;(plugin as unknown as { httpPost: unknown }).httpPost = vi.fn(async () => ({ status: 200, text: '{}' }))
  plugin.addressViews = () => [{ name: 'Wi-Fi', address: '192.168.1.87', kind: 'wifi', usable: true }]
  return plugin
}

describe('main.ts mobile nearby discovery and pairing', () => {
  it('refreshDiscovered works on mobile without local sync server, feeds discoveredPeers()', async () => {
    const plugin = makePlugin({ isMobile: true })
    const found: DiscoveredPeer[] = [{
      deviceId: 'pc-1',
      deviceName: '包仔的 Windows 工作站',
      address: '192.168.1.45:8748',
      port: 8748,
      platform: 'desktop',
      lastSeenAt: Date.now(),
    }]
    vi.mocked(scanHttpDiscovery).mockReset()
    vi.mocked(scanHttpDiscovery).mockResolvedValue(found)

    expect(plugin.server).toBeNull()
    await plugin.refreshDiscovered()

    expect(scanHttpDiscovery).toHaveBeenCalledTimes(1)
    const callArg = vi.mocked(scanHttpDiscovery).mock.calls[0]![0]
    expect(callArg.selfDeviceId).toBe('self-device')
    expect(callArg.preferredPort).toBe(8747)
    expect(callArg.extraLocalIps).toContain('192.168.1.87')
    expect(plugin.discoveredPeers().map((p) => p.deviceId)).toEqual(['pc-1'])
  })

  it('refreshDiscovered respects discoveryEnabled=false and skips overlapping scans', async () => {
    const plugin = makePlugin({ isMobile: true, discoveryEnabled: false })
    vi.mocked(scanHttpDiscovery).mockReset()
    await plugin.refreshDiscovered()
    expect(scanHttpDiscovery).not.toHaveBeenCalled()

    plugin.settings.discoveryEnabled = true
    let release!: (v: DiscoveredPeer[]) => void
    vi.mocked(scanHttpDiscovery).mockReturnValue(new Promise<DiscoveredPeer[]>((res) => { release = res }))
    const first = plugin.refreshDiscovered()
    const second = plugin.refreshDiscovered()
    release([])
    await Promise.all([first, second])
    expect(scanHttpDiscovery).toHaveBeenCalledTimes(1)
  })

  it('pairDiscovered no longer rejects mobile and pairs mobile via HTTP lan-pair then adds http peer', async () => {
    const plugin = makePlugin({ isMobile: true })
    vi.mocked(pairWithPeerLan).mockReset()
    vi.mocked(pairWithPeerLan).mockResolvedValue({
      token: 'paired-token',
      peerId: 'pc-1',
      deviceId: 'pc-1',
      deviceName: '包仔的 Windows 工作站',
      platform: 'desktop',
    })
    plugin.addPeer = vi.fn(async () => undefined)
    const peer: DiscoveredPeer = {
      deviceId: 'pc-1',
      deviceName: '包仔的 Windows 工作站',
      address: '192.168.1.45:8748',
      port: 8748,
      platform: 'desktop',
      lastSeenAt: Date.now(),
    }

    await plugin.pairDiscovered(peer, {})

    expect(pairWithPeerLan).toHaveBeenCalledTimes(1)
    const lanOpts = vi.mocked(pairWithPeerLan).mock.calls[0]![0]
    expect(lanOpts.platform).toBe('mobile')
    expect(lanOpts.expectedDeviceId).toBe('pc-1')
    expect(lanOpts.address).toBe('192.168.1.45:8748')
    expect(plugin.addPeer).toHaveBeenCalledTimes(1)
    expect(vi.mocked(plugin.addPeer).mock.calls[0]![0]).toMatchObject({
      id: 'pc-1',
      address: '192.168.1.45:8748',
      token: 'paired-token',
      transport: 'http',
    })
  })

  it('fullMobile modal header CSS leaves room for phone top safe-area inset', () => {
    const cssPath = fileURLToPath(new URL('../styles.css', import.meta.url))
    const css = readFileSync(cssPath, 'utf8')
    const ruleMatch = /body\.is-mobile \.bz-sync-modal-full-m \.bz-sync-modal-h\s*\{([^}]+)\}/.exec(css)
    expect(ruleMatch, 'mobile fullMobile header rule must exist').toBeTruthy()
    expect(ruleMatch![1]).toMatch(/padding[^;]*safe-area-inset-top/)
  })

  describe('pairFromLink', () => {
    function validLink(expiresAt = Date.now() + 600_000): string {
      return buildPairingLink({
        v: 2,
        address: '192.168.1.45:8747',
        code: '482910',
        deviceId: 'pc-pair-1',
        deviceName: '书房电脑',
        platform: 'desktop',
        expiresAt,
        secret: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
      })
    }

    it('rejects malformed or expired links and returns error message', async () => {
      const plugin = makePlugin({ isMobile: true })
      const bad = await plugin.pairFromLink('not-a-pair-link')
      expect(bad.ok).toBe(false)
      expect(bad.error).toBeTruthy()
      const expired = await plugin.pairFromLink(validLink(Date.now() - 60_000))
      expect(expired.ok).toBe(false)
      expect(pairWithPeerWs).not.toHaveBeenCalled()
    })

    it('pairs via WS first when QR link is valid', async () => {
      const plugin = makePlugin({ isMobile: true })
      plugin.addPeer = vi.fn(async () => undefined)
      vi.mocked(pairWithPeerWs).mockReset()
      vi.mocked(pairWithPeerWs).mockResolvedValue({ token: 'ws-tok', peerId: 'pc-pair-1', deviceId: 'pc-pair-1', deviceName: '书房电脑', platform: 'desktop' })
      const result = await plugin.pairFromLink(validLink())
      expect(result).toEqual({ ok: true })
      expect(plugin.addPeer).toHaveBeenCalledTimes(1)
      expect(vi.mocked(plugin.addPeer).mock.calls[0]![0]).toMatchObject({ id: 'pc-pair-1', token: 'ws-tok', transport: 'ws' })
    })

    it('falls back to HTTP pairing when WS fails and reports failure when both fail', async () => {
      const plugin = makePlugin({ isMobile: true })
      plugin.addPeer = vi.fn(async () => undefined)
      vi.mocked(pairWithPeerWs).mockReset()
      vi.mocked(pairWithPeer).mockReset()
      vi.mocked(pairWithPeerWs).mockRejectedValue(new Error('ws down'))
      vi.mocked(pairWithPeer).mockResolvedValueOnce({ token: 'http-tok', peerId: 'pc-pair-1', deviceId: 'pc-pair-1', deviceName: '书房电脑', platform: 'desktop' })
      const ok = await plugin.pairFromLink(validLink())
      expect(ok).toEqual({ ok: true })
      expect(vi.mocked(plugin.addPeer).mock.calls[0]![0]).toMatchObject({ token: 'http-tok', transport: 'http' })

      vi.mocked(pairWithPeer).mockRejectedValueOnce(new Error('network unreachable'))
      const fail = await plugin.pairFromLink(validLink())
      expect(fail.ok).toBe(false)
      expect(fail.error).toContain('连接失败')
    })
  })
})
