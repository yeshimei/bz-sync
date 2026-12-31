/**
 * 手机端 HTTP 局域网发现。
 *
 * 为什么走 HTTP hello 主动探测而不是只靠 UDP 广播：
 * - 桌面端原有发现依赖 Node dgram（手机端不可用），且路由器/热点常隔离广播；
 * - 手机端通过 WebRTC host candidate / 已知本机 IP 拿局域网网段，对候选端口直接发 HTTP hello；
 * - 传输用 helloPeer + 主进程 http（Obsidian requestUrl，不受 WebView CORS 限制，连未升级的桌面端服务端也能探通）；
 * - 并发严格压在 8、单探测超时 600ms：死 IP 受超时约束把发起速率限在 ~13/s（避免大量未释放的 SYN 把主进程连接池挤垮），
 *   每发现一台立即 onFound 回调上屏，找到首台后宽限最多 1s 停止领取新任务。
 */
import { DEFAULT_PORT } from '../core/settings'
import { isPrivateLanIPv4 } from './lan-address'
import { helloPeer, type HttpFn } from './client'
import type { DiscoveredPeer } from '../core/discovery-registry'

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

/** 生成 /24 全量 .1–.254 主机列表（priorityHosts 排在最前，按 deviceId 排除自身而非排除本机 IP）；无本机前缀时扫常见三个网段兜底。 */
export function httpDiscoveryHosts(localIps: readonly string[], priorityHosts: readonly string[] = []): string[] {
  const prefixes: string[] = []
  for (const ip of localIps) {
    if (!isPrivateLanIPv4(ip)) continue
    const prefix = ip.slice(0, ip.lastIndexOf('.'))
    if (!prefixes.includes(prefix)) prefixes.push(prefix)
  }
  if (!prefixes.length) prefixes.push('192.168.1', '192.168.0', '192.168.31')
  const hosts: string[] = []
  for (const ip of priorityHosts) {
    if (isPrivateLanIPv4(ip) && prefixes.some((p) => ip.startsWith(`${p}.`)) && !hosts.includes(ip)) hosts.push(ip)
  }
  for (const prefix of prefixes) {
    for (let i = 1; i <= 254; i++) {
      const h = `${prefix}.${i}`
      if (!hosts.includes(h)) hosts.push(h)
    }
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

export interface ScanHttpDiscoveryOptions {
  http: HttpFn
  preferredPort?: number
  fallbackPorts?: number[]
  selfDeviceId?: string
  extraLocalIps?: readonly string[]
  priorityHosts?: readonly string[]
  timeoutMs?: number
  concurrency?: number
  now?: () => number
  localIps?: () => Promise<string[]>
  signal?: AbortSignal
  /** 每发现一台非自身对端立即回调（不等整片网段扫完），UI 可立刻显示 */
  onFound?: (peer: DiscoveredPeer) => void
}

/**
 * 扫网段发现运行 bz-sync 服务端的对端：
 * - 端口优先顺序，priorityHosts 排最前；
 * - 低并发 8 + 600ms 超时，控制死 IP 探测发起速率，保护主进程连接池；
 * - 找到一台立即 onFound，首台发现后宽限最多 1s 停止领取新任务。
 */
export async function scanHttpDiscovery(opts: ScanHttpDiscoveryOptions): Promise<DiscoveredPeer[]> {
  const webRtcIps = await (opts.localIps ?? (() => collectWebRtcLocalIps()))()
  const localIps = [...new Set([...webRtcIps, ...(opts.extraLocalIps ?? [])])]
  const priority = [...new Set([...(opts.priorityHosts ?? []), ...localIps])]
  const hosts = httpDiscoveryHosts(localIps, priority)
  const ports = candidateDiscoveryPorts(opts.preferredPort, opts.fallbackPorts)
  const tasks: Array<{ host: string; port: number }> = []
  for (const port of ports) {
    for (const host of hosts) tasks.push({ host, port })
  }

  const concurrency = Math.max(1, Math.min(10, opts.concurrency ?? 8))
  const timeoutMs = opts.timeoutMs ?? 600
  const now = opts.now ?? (() => Date.now())
  const byDevice = new Map<string, DiscoveredPeer>()
  let firstFoundAt = 0
  let next = 0

  const worker = async (): Promise<void> => {
    for (;;) {
      if (opts.signal?.aborted) return
      if (firstFoundAt && now() - firstFoundAt >= 1_000) return
      const i = next++
      if (i >= tasks.length) return
      const t = tasks[i]
      if (!t) return
      try {
        const r = await probeLanHello({
          address: `${t.host}:${t.port}`,
          http: opts.http,
          timeoutMs,
          signal: opts.signal,
        })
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
      } catch {
        /* 死地址 / 非 bz-sync 端口 / 超时：静默跳过 */
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()))
  return [...byDevice.values()]
}
