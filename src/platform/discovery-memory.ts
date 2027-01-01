/**
 * 发现记忆与自定义网段（审计项 5）。
 *
 * - 记住上次可用的地址 / 网段，下一轮发现优先复用（精确地址 > 记忆网段 > 其余候选）；
 * - 支持自定义网段探测（`192.168.10` 或 `192.168.10.0/24`），只接受私有 IPv4 /24 前缀；
 * - mDNS 服务名常量与安全降级口径：WebView / 手机端拿不到 mDNS 浏览时，安静退回 UDP 广播与 HTTP 探测，
 *   不把 mDNS 主机名当可信身份。
 *
 * 持久化由注入的存储适配完成（生产存插件 data.json / localStorage；测试用内存 Map）。
 */
import { isPrivateLanIPv4, hostOfAddress } from './lan-address'

/** mDNS 服务类型（桌面端若有 mdns 栈时广播/浏览；不可用时降级到 UDP 广播）。 */
export const MDNS_SERVICE_TYPE = '_bz-sync._tcp.local.'
export const MDNS_DOMAIN = 'local'

/** 判断主机名是否为 mDNS 名（`.local` 结尾）。 */
export function isMdnsHost(host: string): boolean {
  return /\.local\.?$/i.test(host.trim())
}

/** 从 host:port / IP 取 /24 前缀（仅私有 IPv4）；非法返回空串。 */
export function segmentOf(address: string): string {
  const host = hostOfAddress(address)
  if (!isPrivateLanIPv4(host)) return ''
  const idx = host.lastIndexOf('.')
  return idx > 0 ? host.slice(0, idx) : ''
}

/**
 * 解析自定义网段条目。接受：
 * - `192.168.10`（/24 前缀）
 * - `192.168.10.0/24`（/24；其他掩码归一为 /24 前缀）
 * - `192.168.10.5:8747`（取主机所在 /24）
 * 只接受私有 IPv4；公网 / 回环 / 链路本地 / 非法字符一律丢弃。
 */
export function parseCustomSegment(raw: string): string {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  const withoutCidr = text.split('/')[0]!.trim()
  const host = hostOfAddress(withoutCidr)
  if (isPrivateLanIPv4(host)) return segmentOf(host)
  // 三段式前缀简写：192.168.10 → 192.168.10.0，再按 /24 提取
  const parts = withoutCidr.split('.')
  if (parts.length === 3 && parts.every((p) => /^\d{1,3}$/.test(p))) {
    const expanded = `${parts.join('.')}.0`
    if (isPrivateLanIPv4(expanded)) return segmentOf(expanded)
  }
  return ''
}

/** 批量归一自定义网段，去重保序。 */
export function normalizeCustomSegments(raw: readonly unknown[] | undefined): string[] {
  const out: string[] = []
  for (const entry of raw ?? []) {
    const seg = parseCustomSegment(typeof entry === 'string' ? entry : '')
    if (seg && !out.includes(seg)) out.push(seg)
  }
  return out
}

/** 持久化适配：生产接 settings / localStorage，测试接内存 Map。 */
export interface DiscoveryMemoryStore {
  get(key: string): string | undefined
  set(key: string, value: string): void
  delete(key: string): void
}

export interface DiscoveryMemorySnapshot {
  lastGoodAddress: string
  segments: string[]
}

const KEY_ADDRESS = 'lastGoodAddress'
const KEY_SEGMENTS = 'segments'

/**
 * 发现记忆：记录上次成功连通的地址与网段，输出优先探测顺序。
 * 记忆只作候补/提速，绝不覆盖已配对设备的当前地址（与 UDP 发现同一口径）。
 */
export class DiscoveryMemory {
  private lastGoodAddress = ''
  private segments: string[] = []

  constructor(private readonly store: DiscoveryMemoryStore = new MapStore()) {
    const savedAddress = this.store.get(KEY_ADDRESS)
    if (savedAddress) this.lastGoodAddress = hostOfAddress(savedAddress)
    const savedSegments = this.store.get(KEY_SEGMENTS)
    if (savedSegments) {
      this.segments = normalizeCustomSegments(savedSegments.split(','))
    }
  }

  snapshot(): DiscoveryMemorySnapshot {
    return { lastGoodAddress: this.lastGoodAddress, segments: [...this.segments] }
  }

  /** 记录一次成功连通：刷新精确地址，并把其网段并入记忆网段（限 8 条）。 */
  remember(address: string): void {
    const host = hostOfAddress(address)
    if (!host) return
    this.lastGoodAddress = host
    this.store.set(KEY_ADDRESS, host)
    const seg = segmentOf(host)
    if (seg && !this.segments.includes(seg)) {
      this.segments = [seg, ...this.segments].slice(0, 8)
      this.store.set(KEY_SEGMENTS, this.segments.join(','))
    }
  }

  /**
   * 优先级主机序列：记忆中的精确地址 → 记忆网段（调用方按主机位展开）→ 输入候选。
   * 只做去重与排序，不发起任何探测。
   */
  priorityHosts(input: readonly string[] = []): string[] {
    const out: string[] = []
    const push = (host: string): void => {
      const clean = hostOfAddress(host)
      if (clean && !out.includes(clean)) out.push(clean)
    }
    if (this.lastGoodAddress) push(this.lastGoodAddress)
    for (const host of input) push(host)
    return out
  }

  /** 记忆网段 + 自定义网段，去重保序（记忆网段优先）。 */
  preferredSegments(custom: readonly string[] = []): string[] {
    const out: string[] = []
    for (const seg of [...this.segments, ...custom]) {
      const clean = parseCustomSegment(seg)
      if (clean && !out.includes(clean)) out.push(clean)
    }
    return out
  }

  clear(): void {
    this.lastGoodAddress = ''
    this.segments = []
    this.store.delete(KEY_ADDRESS)
    this.store.delete(KEY_SEGMENTS)
  }
}

/** 内存存储适配（测试 / 无持久化环境降级）。 */
export class MapStore implements DiscoveryMemoryStore {
  private readonly map = new Map<string, string>()
  get(key: string): string | undefined {
    return this.map.get(key)
  }
  set(key: string, value: string): void {
    this.map.set(key, value)
  }
  delete(key: string): void {
    this.map.delete(key)
  }
}
