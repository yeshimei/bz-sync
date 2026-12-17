/** 子网广播地址计算（纯函数，无 Node 内置依赖）。 */

export interface RawNetworkInterface {
  address?: unknown
  netmask?: unknown
  cidr?: unknown
  family?: unknown
  internal?: unknown
}

function ipv4ToInt(address: string): number | null {
  const parts = address.trim().split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    value = ((value << 8) | n) >>> 0
  }
  return value
}

function intToIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => String((value >>> shift) & 255)).join('.')
}

function maskFromPrefix(prefix: number): number {
  return prefix === 32 ? 0xffffffff : ((0xffffffff << (32 - prefix)) >>> 0)
}

/** 解析 CIDR 前缀或点分掩码；只接受 1..32 的连续掩码（/0 与非法/不连续掩码返回 null）。 */
export function prefixFromNetmask(netmask: string | number): number | null {
  if (typeof netmask === 'number') {
    return Number.isInteger(netmask) && netmask >= 1 && netmask <= 32 ? netmask : null
  }
  const raw = netmask.trim()
  if (!raw) return null
  if (/^\/?\d+$/.test(raw)) {
    const n = Number(raw.replace(/^\//, ''))
    return Number.isInteger(n) && n >= 1 && n <= 32 ? n : null
  }
  const mask = ipv4ToInt(raw)
  if (mask === null || mask === 0) return null
  let prefix = 0
  for (let bit = 31; bit >= 0; bit -= 1) {
    if (((mask >>> bit) & 1) === 1) prefix += 1
    else break
  }
  if (prefix === 0 || prefix > 32) return null
  return maskFromPrefix(prefix) === mask ? prefix : null
}

/**
 * IPv4 子网广播地址。支持点分掩码、CIDR 前缀数字或 '/24'。
 * /31 按 RFC 3021 点对点链路：两个地址的广播目标均为对端地址（ip ^ 1）；/32 主机路由广播即自身。
 * 非法地址/非法或非连续掩码/ /0 返回 null。
 */
export function subnetBroadcastAddress(address: string, netmask: string | number): string | null {
  const ip = ipv4ToInt(address)
  const prefix = prefixFromNetmask(netmask)
  if (ip === null || prefix === null) return null
  const mask = maskFromPrefix(prefix)
  // RFC 3021 /31：仅两点链路，两个地址的广播目标都是对端（ip ^ 1），不是“自身”
  const broadcast = prefix === 31 ? (ip ^ 1) >>> 0 : (ip | (~mask >>> 0)) >>> 0
  return intToIpv4(broadcast)
}

const GLOBAL_DISCOVERY_TARGETS = ['255.255.255.255', '127.0.0.1']

/** 发现广播目标：保留全局广播与回环测试地址，再为每个可用 IPv4 网卡补子网广播地址；单网卡失败不中断。 */
export function discoveryBroadcastTargets(
  interfaces: Record<string, RawNetworkInterface[] | undefined> | RawNetworkInterface[] | null | undefined,
): string[] {
  const targets = [...GLOBAL_DISCOVERY_TARGETS]
  if (!interfaces) return targets
  const groups = Array.isArray(interfaces) ? [interfaces] : Object.values(interfaces)
  for (const group of groups) {
    if (!Array.isArray(group)) continue
    for (const item of group) {
      if (!item || typeof item !== 'object') continue
      if (item.internal === true) continue
      if (typeof item.address !== 'string') continue
      const family = item.family
      if (family === 'IPv6' || family === 6) continue
      let mask: string | number | null = null
      if (typeof item.netmask === 'string' && item.netmask.trim()) mask = item.netmask
      else if (typeof item.cidr === 'string' && item.cidr.includes('/')) {
        const slash = item.cidr.lastIndexOf('/')
        mask = item.cidr.slice(slash + 1)
      }
      if (mask === null) continue
      try {
        const broadcast = subnetBroadcastAddress(item.address, mask)
        if (broadcast && !targets.includes(broadcast)) targets.push(broadcast)
      } catch {
        // 单网卡失败不影响其他目标
      }
    }
  }
  return targets
}
