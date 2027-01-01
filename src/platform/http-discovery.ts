/**
 * 手机端 HTTP 局域网发现。
 *
 * 为什么走 HTTP hello 主动探测而不是只靠 UDP 广播：
 * - 桌面端原有发现依赖 Node dgram（手机端不可用），且路由器/热点常隔离广播；
 * - 手机端通过 WebRTC host candidate / 已知本机 IP 拿局域网网段，对候选端口直接发 HTTP hello；
 * - 参考社区插件（obsidian-lan-sync / obsync-plugin / obsidian-local-lan-sync）的候选网段表与扫描顺序：
 *   上次连过的地址 → 本机网段 → 常见家用路由器 / 手机热点网段，DHCP 常见主机位（1、2–45、100–145）先扫；
 * - 有浏览器 fetch 通道时先走 fetch（可真正 abort、并发更高），被 CORS / 混合内容拦截后自动退回
 *   Obsidian requestUrl（不受 WebView CORS 限制，连未升级的桌面端服务端也能探通）；
 *   requestUrl 并发压在 8、单探测超时 600ms，死 IP 受超时约束控制发起速率，保护主进程连接池；
 * - 每发现一台立即 onFound 回调上屏，找到首台后宽限最多 1s 停止领取新任务；整轮有总时长上限。
 */
import { DEFAULT_PORT } from '../core/settings'
import { isPrivateLanIPv4 } from './lan-address'
import { helloPeer, type HttpFn } from './client'
import type { DiscoveredPeer } from '../core/discovery-registry'
import { parseCustomSegment } from './discovery-memory'

/** 常见家用路由器 / 手机热点网段（参考社区插件候选表；排在前面的更常见）。 */
export const COMMON_LAN_PREFIXES: readonly string[] = [
  '192.168.1',
  '192.168.0',
  '192.168.31',
  '192.168.2',
  '192.168.3',
  '192.168.10',
  '192.168.50',
  '192.168.43',
  '192.168.137',
  '192.168.123',
  '192.168.100',
  '172.20.10',
  '10.0.0',
  '10.0.1',
]

/** 社区插件的「像 DHCP 分配」主机顺序：先 1（网关）+ 2–45 + 100–145，再剩下的 46–99、146–254。 */
export function lanProbeOctets(quick: boolean): number[] {
  const out: number[] = []
  if (quick) {
    out.push(1)
    for (let i = 2; i <= 45; i++) out.push(i)
    for (let i = 100; i <= 145; i++) out.push(i)
  } else {
    for (let i = 46; i <= 99; i++) out.push(i)
    for (let i = 146; i <= 254; i++) out.push(i)
  }
  return out
}

/** 浏览器 fetch 的最小形状（测试可注入；生产传 window.fetch）。 */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>

/** 由设置端口 + 默认端口 + 8748 顺延端口组成候选端口（偏好端口在前，去重）。 */
export function candidateDiscoveryPorts(preferred?: number, fallbackPorts: number[] = [DEFAULT_PORT, DEFAULT_PORT + 1]): number[] {
  const list: number[] = []
  const push = (p: unknown): void => {
    const n = typeof p === 'number' ? p : Number(p)
    if (Number.isInteger(n) && n >= 1024 && n <= 65535 && !list.includes(n)) list.push(n)
  }
  push(preferred)
  for (const p of fallbackPorts) push(p)
  push(DEFAULT_PORT)
  push(DEFAULT_PORT + 1)
  return list.length ? list : [DEFAULT_PORT, DEFAULT_PORT + 1]
}

/** 从 WebRTC candidate 文本里提取私网 IPv4（排除公网、CGNAT 100.64/10、IPv6、回环与 mDNS 主机名）。 */
export function extractPrivateIpv4FromCandidates(lines: string[]): string[] {
  const out: string[] = []
  for (const line of lines) {
    const m = /(?:^|\s)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?:\s|$)/.exec(line)
    const ip = m?.[1]
    if (ip && isPrivateLanIPv4(ip) && !out.includes(ip)) out.push(ip)
  }
  return out
}

/** 收集本机局域网 IPv4（WebRTC host candidate，默认最多 1200ms）。 */
export function collectWebRtcLocalIps(timeoutMs = 1200): Promise<string[]> {
  const w = window as unknown as { RTCPeerConnection?: typeof RTCPeerConnection }
  const Ctor = w.RTCPeerConnection
  if (!Ctor) return Promise.resolve([])
  return new Promise<string[]>((resolve) => {
    const found: string[] = []
    let settled = false
    let pc: RTCPeerConnection | null = null
    const finish = (ips: string[]): void => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      try {
        pc?.close()
      } catch {
        /* 已关闭 */
      }
      resolve(ips)
    }
    const timer = window.setTimeout(() => finish(found), timeoutMs)
    try {
      const conn = new Ctor({ iceServers: [] })
      pc = conn
      conn.onicecandidate = (ev) => {
        const cand = ev.candidate?.candidate
        if (typeof cand === 'string') {
          for (const ip of extractPrivateIpv4FromCandidates([cand])) {
            if (!found.includes(ip)) found.push(ip)
          }
        }
        if (ev.candidate === null) finish(found)
      }
      conn.onicegatheringstatechange = () => {
        if (conn.iceGatheringState === 'complete') finish(found)
      }
      conn.createDataChannel('bzs-discover')
      void conn
        .createOffer()
        .then((offer) => conn.setLocalDescription(offer))
        .catch(() => finish(found))
    } catch {
      finish(found)
    }
  })
}

/** 生成 /24 全量候选主机列表（priorityHosts 排最前，其次本机 / 上次连过网段，再常见网段；主机位按 DHCP 常见顺序）。 */
export function httpDiscoveryHosts(localIps: readonly string[], priorityHosts: readonly string[] = []): string[] {
  const prefixes: string[] = []
  const addPrefix = (ip: string): void => {
    if (!isPrivateLanIPv4(ip)) return
    const prefix = ip.slice(0, ip.lastIndexOf('.'))
    if (!prefixes.includes(prefix)) prefixes.push(prefix)
  }
  for (const ip of localIps) addPrefix(ip)
  for (const ip of priorityHosts) addPrefix(ip)
  for (const prefix of COMMON_LAN_PREFIXES) if (!prefixes.includes(prefix)) prefixes.push(prefix)
  const hosts: string[] = []
  const add = (ip: string): void => {
    if (!hosts.includes(ip)) hosts.push(ip)
  }
  for (const ip of priorityHosts) if (isPrivateLanIPv4(ip)) add(ip)
  const octets = [...lanProbeOctets(true), ...lanProbeOctets(false)]
  for (const prefix of prefixes) {
    for (const octet of octets) add(`${prefix}.${octet}`)
  }
  return hosts
}

export interface ProbeHelloResult {
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
}

/** 单点 HTTP hello 探测。 */
export async function probeLanHello(opts: {
  address: string
  http: HttpFn
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<ProbeHelloResult> {
  if (opts.signal?.aborted) throw new Error('aborted')
  const r = await helloPeer({ address: opts.address, http: opts.http, timeoutMs: opts.timeoutMs ?? 600 })
  return {
    deviceId: r.deviceId,
    deviceName: r.deviceName || opts.address,
    platform: r.platform === 'mobile' ? 'mobile' : 'desktop',
  }
}

/**
 * 通过浏览器 fetch 探测 hello。
 * 返回 blocked 表示整个 fetch 通道不可用（CORS / 混合内容拦截等），调用方应退回 requestUrl；
 * 超时 / 非 bz-sync 响应返回 none，不触发退回。
 */
async function probeHelloViaFetch(
  fetchImpl: FetchLike,
  address: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ kind: 'peer'; peer: ProbeHelloResult } | { kind: 'none' } | { kind: 'blocked' }> {
  if (signal?.aborted) return { kind: 'none' }
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  signal?.addEventListener('abort', onAbort)
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`http://${address}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: JSON.stringify({ op: 'hello', protocol: 1 }),
      signal: controller.signal,
    })
    if (res.status !== 200) return { kind: 'none' }
    const text = await res.text()
    let parsed: { ok?: unknown; protocol?: unknown; deviceId?: unknown; deviceName?: unknown; platform?: unknown }
    try {
      parsed = JSON.parse(text) as typeof parsed
    } catch {
      return { kind: 'none' }
    }
    if (
      !parsed ||
      parsed.ok !== true ||
      parsed.protocol !== 1 ||
      typeof parsed.deviceId !== 'string' ||
      !parsed.deviceId
    ) {
      return { kind: 'none' }
    }
    return {
      kind: 'peer',
      peer: {
        deviceId: parsed.deviceId,
        deviceName: typeof parsed.deviceName === 'string' && parsed.deviceName ? parsed.deviceName : address,
        platform: parsed.platform === 'mobile' ? 'mobile' : 'desktop',
      },
    }
  } catch (error) {
    if (signal?.aborted || controller.signal.aborted) return { kind: 'none' }
    const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : ''
    if (name === 'AbortError') return { kind: 'none' }
    return { kind: 'blocked' }
  } finally {
    window.clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export interface ScanHttpDiscoveryOptions {
  http: HttpFn
  /** 浏览器 fetch 通道；传了就先走 fetch（可中止、可更高并发），被拦后自动退回 http（requestUrl） */
  fetchImpl?: FetchLike
  preferredPort?: number
  fallbackPorts?: number[]
  selfDeviceId?: string
  extraLocalIps?: readonly string[]
  priorityHosts?: readonly string[]
  /** 自定义探测网段（审计项 5）：私有 IPv4 /24 前缀，归一后并入提示网段。 */
  extraSegments?: readonly string[]
  timeoutMs?: number
  concurrency?: number
  /** 整轮扫描总时长上限（默认 20s，到点停止领取新任务） */
  budgetMs?: number
  now?: () => number
  localIps?: () => Promise<string[]>
  signal?: AbortSignal
  /** 每发现一台非自身对端立即回调（不等整片网段扫完），UI 可立刻显示 */
  onFound?: (peer: DiscoveredPeer) => void
}

/**
 * 扫网段发现运行 bz-sync 服务端的对端：
 * - 任务顺序：上次地址 → 本机网段（DHCP 常见主机位先扫）→ 常见家用/热点网段（先快后慢）；
 * - 有 fetch 通道先 fetch，失败退回 requestUrl（8 并发）；整轮有总时长上限；
 * - 找到一台立即 onFound，首台发现后宽限最多 1s 停止领取新任务。
 */
export async function scanHttpDiscovery(opts: ScanHttpDiscoveryOptions): Promise<DiscoveredPeer[]> {
  const webRtcIps = await (opts.localIps ?? (() => collectWebRtcLocalIps()))()
  const localIps = [...new Set([...webRtcIps, ...(opts.extraLocalIps ?? [])])].filter((ip) => isPrivateLanIPv4(ip))
  const priority = [...new Set([...(opts.priorityHosts ?? []), ...localIps])].filter((ip) => isPrivateLanIPv4(ip))
  const ports = candidateDiscoveryPorts(opts.preferredPort, opts.fallbackPorts)
  const preferredPort = ports[0] ?? DEFAULT_PORT

  const prefixOf = (ip: string): string => ip.slice(0, ip.lastIndexOf('.'))
  const hintPrefixes: string[] = []
  for (const ip of [...localIps, ...(opts.priorityHosts ?? [])]) {
    if (!isPrivateLanIPv4(ip)) continue
    const prefix = prefixOf(ip)
    if (!hintPrefixes.includes(prefix)) hintPrefixes.push(prefix)
  }
  for (const rawSegment of opts.extraSegments ?? []) {
    const segment = parseCustomSegment(rawSegment)
    if (segment && !hintPrefixes.includes(segment)) hintPrefixes.push(segment)
  }
  const commonPrefixes = COMMON_LAN_PREFIXES.filter((p) => !hintPrefixes.includes(p))
  const quick = lanProbeOctets(true)
  const rest = lanProbeOctets(false)

  const tasks: Array<{ host: string; port: number; priority: boolean }> = []
  const seen = new Set<string>()
  const push = (host: string, port: number, isPriority = false): void => {
    const key = `${host}:${port}`
    if (seen.has(key)) return
    seen.add(key)
    tasks.push({ host, port, priority: isPriority })
  }
  // 0) 上次连过的地址 / 本机地址：先直接试（缓存优先）
  for (const host of priority) for (const port of ports) push(host, port, true)
  // 1) 本机 / 上次网段：先扫 DHCP 常见主机位
  for (const prefix of hintPrefixes) for (const octet of quick) for (const port of ports) push(`${prefix}.${octet}`, port)
  // 2) 常见网段：先扫 DHCP 常见主机位（首选端口）
  for (const prefix of commonPrefixes) for (const octet of quick) push(`${prefix}.${octet}`, preferredPort)
  // 3) 本机 / 上次网段：再补剩下的主机位
  for (const prefix of hintPrefixes) for (const octet of rest) for (const port of ports) push(`${prefix}.${octet}`, port)
  // 4) 常见网段：再补剩下的主机位（首选端口）
  for (const prefix of commonPrefixes) for (const octet of rest) push(`${prefix}.${octet}`, preferredPort)

  const concurrency = Math.max(1, Math.min(48, opts.concurrency ?? (opts.fetchImpl ? 24 : 8)))
  const timeoutMs = opts.timeoutMs ?? 600
  const budgetMs = opts.budgetMs ?? 20_000
  const budgetStart = Date.now()
  const now = opts.now ?? (() => Date.now())
  const byDevice = new Map<string, DiscoveredPeer>()
  let firstFoundAt = 0
  let next = 0
  let fetchBlocked = !opts.fetchImpl

  const probe = async (address: string, probeTimeoutMs: number): Promise<ProbeHelloResult | null> => {
    if (!fetchBlocked && opts.fetchImpl) {
      const outcome = await probeHelloViaFetch(opts.fetchImpl, address, probeTimeoutMs, opts.signal)
      if (outcome.kind === 'peer') return outcome.peer
      if (outcome.kind === 'none') return null
      fetchBlocked = true
    }
    try {
      return await probeLanHello({ address, http: opts.http, timeoutMs: probeTimeoutMs, signal: opts.signal })
    } catch {
      return null
    }
  }

  const worker = async (): Promise<void> => {
    for (;;) {
      if (opts.signal?.aborted) return
      if (firstFoundAt && now() - firstFoundAt >= 1_000) return
      if (Date.now() - budgetStart > budgetMs) return
      const i = next++
      if (i >= tasks.length) return
      const t = tasks[i]
      if (!t) return
      const r = await probe(`${t.host}:${t.port}`, t.priority ? Math.max(timeoutMs, 2_000) : timeoutMs)
      if (!r) continue
      if (r.deviceId === opts.selfDeviceId || byDevice.has(r.deviceId)) continue
      const peer: DiscoveredPeer = {
        deviceId: r.deviceId,
        deviceName: r.deviceName,
        address: `${t.host}:${t.port}`,
        port: t.port,
        platform: r.platform,
        lastSeenAt: now(),
      }
      byDevice.set(r.deviceId, peer)
      if (!firstFoundAt) firstFoundAt = now()
      opts.onFound?.(peer)
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()))
  return [...byDevice.values()]
}
