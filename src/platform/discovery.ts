/**
 * 局域网 UDP 发现：桌面端广播自己、监听同网段的其他 bz sync。
 * 只负责“看见彼此”，配对仍然要六位码/二维码，避免同网段随便一台机器就能连。
 *
 * 手机端没有 dgram，不加载本文件；手机靠二维码或手输地址。
 */
import { utf8Decode, utf8Encode } from '../core/bytes'

export interface DiscoveredPeer {
  deviceId: string
  deviceName: string
  address: string
  port: number
  platform: 'desktop' | 'mobile'
  lastSeenAt: number
}

export interface DiscoveryOptions {
  dgram: unknown
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
  serverPort: number
  /** 默认 8749，避开同步端口 */
  port?: number
  intervalMs?: number
  onPeer: (peer: DiscoveredPeer) => void
  log?: (message: string) => void
}

export interface DiscoveryHandle {
  close(): void
}

interface DgramSocketLike {
  on(event: 'message', cb: (msg: Uint8Array, rinfo: { address: string; port: number }) => void): void
  on(event: 'error', cb: (error: Error & { code?: string }) => void): void
  bind(port: number, cb: () => void): void
  setBroadcast(flag: boolean): void
  send(buf: Uint8Array, offset: number, length: number, port: number, address: string, cb?: (error?: Error) => void): void
  close(): void
}

interface DgramModuleLike {
  createSocket(options: { type: 'udp4'; reuseAddr?: boolean }): DgramSocketLike
}

interface DiscoveryPacket {
  v: number
  t: 'bz-sync'
  id: string
  name: string
  port: number
  platform: 'desktop' | 'mobile'
}

export const DISCOVERY_PORT = 8749
export const DISCOVERY_INTERVAL_MS = 3_000

function parsePacket(text: string): DiscoveryPacket | null {
  try {
    const value = JSON.parse(text) as Partial<DiscoveryPacket>
    if (value.t !== 'bz-sync' || value.v !== 1) return null
    if (!value.id || !Number.isFinite(Number(value.port))) return null
    return {
      v: 1,
      t: 'bz-sync',
      id: String(value.id).slice(0, 128),
      name: String(value.name ?? 'device').slice(0, 128),
      port: Number(value.port),
      platform: value.platform === 'mobile' ? 'mobile' : 'desktop',
    }
  } catch {
    return null
  }
}

export function startDiscovery(opts: DiscoveryOptions): DiscoveryHandle {
  const dgram = opts.dgram as DgramModuleLike
  if (!dgram || typeof dgram.createSocket !== 'function') throw new Error('dgram-unavailable')

  const port = opts.port ?? DISCOVERY_PORT
  const intervalMs = opts.intervalMs ?? DISCOVERY_INTERVAL_MS
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  let closed = false
  let timer: ReturnType<typeof setInterval> | null = null

  const packet: DiscoveryPacket = {
    v: 1,
    t: 'bz-sync',
    id: opts.deviceId,
    name: opts.deviceName,
    port: opts.serverPort,
    platform: opts.platform,
  }
  const payload = utf8Encode(JSON.stringify(packet))

  const announce = (): void => {
    if (closed) return
    // 广播到同网段；再补一条本机回环，方便同一台机器开两个库测试。
    socket.send(payload, 0, payload.length, port, '255.255.255.255', () => undefined)
    socket.send(payload, 0, payload.length, port, '127.0.0.1', () => undefined)
  }

  socket.on('message', (msg, rinfo) => {
    const parsed = parsePacket(utf8Decode(msg))
    if (!parsed || parsed.id === opts.deviceId) return
    if (!Number.isFinite(parsed.port) || parsed.port <= 0 || parsed.port > 65535) return
    opts.onPeer({
      deviceId: parsed.id,
      deviceName: parsed.name,
      address: `${rinfo.address}:${parsed.port}`,
      port: parsed.port,
      platform: parsed.platform,
      lastSeenAt: Date.now(),
    })
  })

  socket.on('error', (error) => {
    opts.log?.(`discovery error: ${error.code ?? error.message}`)
  })

  socket.bind(port, () => {
    try {
      socket.setBroadcast(true)
    } catch {
      /* 某些系统/网络不允许广播，保留监听也好 */
    }
    announce()
    timer = setInterval(announce, intervalMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })

  return {
    close: () => {
      closed = true
      if (timer) clearInterval(timer)
      timer = null
      try {
        socket.close()
      } catch {
        /* 已关闭 */
      }
    },
  }
}
