/** 发现包解析与「按 deviceId 去重 + 30s TTL」纯状态；不把 UDP 内容当可信身份，只作候补提示。 */
import { utf8Encode } from './bytes'

export const DISCOVERY_PORT = 8749
export const DISCOVERY_INTERVAL_MS = 3_000
export const DISCOVERY_TTL_MS = 30_000
export const MAX_DISCOVERY_PACKET_BYTES = 1024

export interface DiscoveredPeer {
  deviceId: string
  deviceName: string
  address: string
  port: number
  platform: 'desktop' | 'mobile'
  lastSeenAt: number
}

export interface ParsedDiscoveryPacket {
  deviceId: string
  deviceName: string
  port: number
  platform: 'desktop' | 'mobile'
}

/** 严格解析发现包：拒绝错版本/错类型/超长/自己/端口越界（0、>65535、非整数）。 */
export function parseDiscoveryPacket(text: string, selfDeviceId = ''): ParsedDiscoveryPacket | null {
  if (typeof text !== 'string' || !text) return null
  let byteLength = 0
  try {
    byteLength = utf8Encode(text).length
  } catch {
    return null
  }
  if (byteLength > MAX_DISCOVERY_PACKET_BYTES) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (raw.v !== 1 || raw.t !== 'bz-sync') return null
  if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 128) return null
  const deviceId = raw.id
  if (selfDeviceId && deviceId === selfDeviceId) return null
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 128) return null
  if (raw.platform !== 'desktop' && raw.platform !== 'mobile') return null
  if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port <= 0 || raw.port > 65535) return null
  return {
    deviceId,
    deviceName: raw.name,
    port: raw.port,
    platform: raw.platform,
  }
}

/** 附近设备表：同 deviceId 只保留最新一条；超过 30s 未见消失。 */
export class DiscoveryRegistry {
  private peers = new Map<string, DiscoveredPeer>()

  constructor(private readonly selfDeviceId = '') {}

  add(peer: DiscoveredPeer): void {
    if (!peer.deviceId || peer.deviceId === this.selfDeviceId) return
    const prev = this.peers.get(peer.deviceId)
    if (prev && prev.lastSeenAt > peer.lastSeenAt) return
    this.peers.set(peer.deviceId, { ...peer })
  }

  list(now = Date.now()): DiscoveredPeer[] {
    for (const [deviceId, peer] of this.peers) {
      if (now - peer.lastSeenAt > DISCOVERY_TTL_MS) this.peers.delete(deviceId)
    }
    return [...this.peers.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.deviceId.localeCompare(b.deviceId))
  }

  clear(): void {
    this.peers.clear()
  }
}
