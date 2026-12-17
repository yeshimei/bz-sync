/**
 * 局域网 UDP 发现（仅桌面端）：广播自己、监听同网段其他 bz sync。
 * 不静态加载 Node 内置：dgram 与 os 网卡枚举由 main 在桌面动态传入；手机端不启动本模块。
 * UDP 发现内容只作候补/提示，绝不写已配对地址、不当可信身份。
 */
import { utf8Decode, utf8Encode } from '../core/bytes'
import { discoveryBroadcastTargets, type RawNetworkInterface } from '../core/broadcast'
import {
  DISCOVERY_INTERVAL_MS,
  DISCOVERY_PORT,
  DISCOVERY_TTL_MS,
  MAX_DISCOVERY_PACKET_BYTES,
  DiscoveryRegistry,
  parseDiscoveryPacket,
  type DiscoveredPeer,
  type ParsedDiscoveryPacket,
} from '../core/discovery-registry'

export {
  DISCOVERY_INTERVAL_MS,
  DISCOVERY_PORT,
  DISCOVERY_TTL_MS,
  MAX_DISCOVERY_PACKET_BYTES,
  DiscoveryRegistry,
  parseDiscoveryPacket,
  type DiscoveredPeer,
  type ParsedDiscoveryPacket,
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
  /** 桌面动态注入 os.networkInterfaces；每次广播重新取样以适配网卡变化 */
  networkInterfaces?: () => Record<string, RawNetworkInterface[] | undefined> | RawNetworkInterface[] | undefined
  now?: () => number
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

export function startDiscovery(opts: DiscoveryOptions): DiscoveryHandle {
  const dgram = opts.dgram as DgramModuleLike
  if (!dgram || typeof dgram.createSocket !== 'function') throw new Error('dgram-unavailable')

  const port = opts.port ?? DISCOVERY_PORT
  const intervalMs = opts.intervalMs ?? DISCOVERY_INTERVAL_MS
  const now = opts.now ?? (() => Date.now())
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  const registry = new DiscoveryRegistry(opts.deviceId)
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

  const targetsNow = (): string[] => {
    if (!opts.networkInterfaces) return discoveryBroadcastTargets(undefined)
    try {
      return discoveryBroadcastTargets(opts.networkInterfaces())
    } catch {
      // 枚举网卡失败不应阻断广播；至少保留全局广播与回环
      return discoveryBroadcastTargets(undefined)
    }
  }

  const announce = (): void => {
    if (closed) return
    for (const address of targetsNow()) {
      try {
        socket.send(payload, 0, payload.length, port, address, (error?: Error & { code?: string }) => {
          // 异步发送失败也记录（仅错误码/消息，不含发现载荷），不中断其他目标
          if (error) opts.log?.(`discovery send failed: ${error.code ?? error.message}`)
        })
      } catch (error) {
        // 单网卡/单地址发送失败不中断其他目标
        opts.log?.(`discovery send failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  socket.on('message', (msg, rinfo) => {
    if (msg.length > MAX_DISCOVERY_PACKET_BYTES) return
    const parsed = parseDiscoveryPacket(utf8Decode(msg), opts.deviceId)
    if (!parsed) return
    const peer: DiscoveredPeer = {
      deviceId: parsed.deviceId,
      deviceName: parsed.deviceName,
      address: `${rinfo.address}:${parsed.port}`,
      port: parsed.port,
      platform: parsed.platform,
      lastSeenAt: now(),
    }
    registry.add(peer)
    opts.onPeer(peer)
  })

  socket.on('error', (error) => {
    opts.log?.(`discovery error: ${error.code ?? error.message}`)
  })

  socket.bind(port, () => {
    if (closed) {
      // close 发生在 bind 回调之前：不再启动 3s 定时器，并关闭刚绑定成功的 socket
      try {
        socket.close()
      } catch {
        /* 已关闭 */
      }
      return
    }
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
