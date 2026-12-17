/** 局域网地址筛选：纯函数，输入 Node networkInterfaces() 的完整结构，不碰系统、不碰 DOM。 */

export type LanAddressKind = 'wifi' | 'ethernet' | 'other'
export type LanAddressReason = 'loopback' | 'link-local' | 'not-private' | 'virtual' | 'not-ipv4'

export interface NetworkInterfaceInfo {
  family: string | number
  address: string
  netmask?: string
  internal?: boolean
  mac?: string
}

export type NetworkInterfaceMap = Record<string, NetworkInterfaceInfo[] | undefined>

export interface LanAddress {
  /** 网卡名，例如 Wi-Fi / 以太网 */
  name: string
  address: string
  kind: LanAddressKind
}

export interface LanAddressView extends LanAddress {
  usable: boolean
  /** 被排除的原因；可用地址不填 */
  reason?: LanAddressReason
}

const KIND_ORDER: Record<LanAddressKind, number> = { wifi: 0, ethernet: 1, other: 2 }

/** 虚拟网卡 / 隧道 / 回环：名字命中就不拿来给手机当服务地址。 */
const VIRTUAL_NAME =
  /vethernet|wsl|hyper-v|vmware|vmnet\d|virtualbox|vbox|docker|utun|tailscale|zerotier|vpn|wintun|wireguard|npcap|loopback|bluetooth|\bveth|\bbr-|\btun\d|\btap\d|\bwg\d|virtual/i

function kindOf(name: string): LanAddressKind {
  // Linux 可预测名：wlp*/wlx*/wlo* 是 Wi‑Fi；enp*/eno*/ens*/enx*/eth*/em* 是以太网
  if (/wi-?fi|wlan|wireless|无线|^wl/i.test(name)) return 'wifi'
  if (/ethernet|以太网|本地连接|^(?:en(?:o|p|s|x)\w*\d|en\d+|eth\d+|em\d+)/i.test(name)) return 'ethernet'
  return 'other'
}

function parseIPv4(text: string): [number, number, number, number] | null {
  const parts = text.trim().split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    if (part.length > 1 && part.startsWith('0')) return null
    const value = Number(part)
    if (value < 0 || value > 255) return null
    nums.push(value)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

/** 仅私有 IPv4（10/8、172.16/12、192.168/16）；回环、链路本地、公网都返回 false。 */
export function isPrivateLanIPv4(host: string): boolean {
  const octets = parseIPv4(host)
  if (!octets) return false
  const [a, b] = octets
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return a === 192 && b === 168
}

function isLinkLocalIPv4(host: string): boolean {
  const octets = parseIPv4(host)
  return octets !== null && octets[0] === 169 && octets[1] === 254
}

function isLoopbackIPv4(host: string): boolean {
  const octets = parseIPv4(host)
  return octets !== null && octets[0] === 127
}

function isIPv4Family(family: string | number): boolean {
  return family === 'IPv4' || family === 4
}

function rejectReason(name: string, net: NetworkInterfaceInfo): LanAddressReason | null {
  const host = String(net.address || '').trim()
  if (net.internal || isLoopbackIPv4(host)) return 'loopback'
  if (VIRTUAL_NAME.test(name)) return 'virtual'
  if (!isIPv4Family(net.family)) return 'not-ipv4'
  if (isLinkLocalIPv4(host)) return 'link-local'
  if (!isPrivateLanIPv4(host)) return 'not-private'
  return null
}

function collect(nets: NetworkInterfaceMap): LanAddressView[] {
  const out: LanAddressView[] = []
  for (const [name, entries] of Object.entries(nets ?? {})) {
    for (const net of entries ?? []) {
      if (!net || !net.address) continue
      const usable = rejectReason(name, net) === null
      out.push({
        name,
        address: String(net.address),
        kind: kindOf(name),
        usable,
        ...(usable ? {} : { reason: rejectReason(name, net) ?? 'not-private' }),
      })
    }
  }
  return out
}

/** 可用于跨设备连接的局域网地址：仅私有 IPv4，按 Wi‑Fi → 以太网 → 其他排序。 */
export function lanAddresses(nets: NetworkInterfaceMap): LanAddress[] {
  return collect(nets)
    .filter((entry) => entry.usable)
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => KIND_ORDER[a.entry.kind] - KIND_ORDER[b.entry.kind] || a.index - b.index)
    .map(({ entry }) => ({ name: entry.name, address: entry.address, kind: entry.kind }))
}

/** 全部网卡地址（含被排除的）及排除原因，供「查看全部地址」折叠区使用。 */
export function allLanAddresses(nets: NetworkInterfaceMap): LanAddressView[] {
  const all = collect(nets)
  const usable = all
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.usable)
    .sort((a, b) => KIND_ORDER[a.entry.kind] - KIND_ORDER[b.entry.kind] || a.index - b.index)
    .map(({ entry }) => entry)
  return [...usable, ...all.filter((entry) => !entry.usable)]
}

/** 从 host:port 里取 host（IPv4 / 主机名；IPv6 不支持）。 */
export function hostOfAddress(address: string): string {
  const value = address.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')
  const idx = value.lastIndexOf(':')
  return idx > 0 ? value.slice(0, idx) : value
}
