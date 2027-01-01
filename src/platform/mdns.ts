/**
 * mDNS / DNS-SD 浏览与公告（审计项 5）。
 *
 * - 纯函数 DNS-SD 报文编解码：PTR 查询（`_bz-sync._tcp.local.`，类型 12 PTR），
 *   PTR/SRV/TXT/A 响应解码；DNS 压缩指针解压带防循环与越界读；
 * - 组播客户端：桌面端经注入的 `node:dgram` 动态建 socket（不静态 import Node 内置，
 *   避免移动端构建报错）；绑定 5353 失败退回随机端口，组播异常静默忽略；
 * - 移动端 / 无 dgram / 建 socket 失败时整体静默禁用，不影响 UDP 广播与 HTTP 探测；
 * - mDNS 结果只作候补提示，不当可信身份。
 *
 * 协议：组播组 224.0.0.251，端口 5353，服务类型沿用 MDNS_SERVICE_TYPE。
 */
import { MDNS_SERVICE_TYPE } from './discovery-memory'
import { hostOfAddress, isPrivateLanIPv4 } from './lan-address'

export const MDNS_MULTICAST_GROUP = '224.0.0.251'
export const MDNS_PORT = 5353

const TYPE_PTR = 12
const TYPE_SRV = 33
const TYPE_TXT = 16
const TYPE_A = 1
const CLASS_IN = 1
/** mDNS 单播响应位（QU）：置在 QCLASS 高位。 */
const QU_BIT = 0x8000
const MAX_PACKET_BYTES = 9_000
const MAX_POINTER_HOPS = 16
const MAX_LABEL_LEN = 63
const MAX_NAME_LEN = 255

// ─────────────────────────── 纯函数：报文编解码 ───────────────────────────

function u16(buf: Uint8Array, offset: number): number {
  return (buf[offset]! << 8) | buf[offset + 1]!
}

function asciiDecode(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += String.fromCharCode(byte)
  return out
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/, '')
}

function firstLabel(name: string): string {
  const idx = name.indexOf('.')
  return idx > 0 ? name.slice(0, idx) : name
}

interface ParsedName {
  name: string
  next: number
}

/** 解压 DNS 名称（支持压缩指针）；指针循环 / 越界 / 超长一律返回 null。 */
function parseName(buf: Uint8Array, start: number, seen: ReadonlySet<number>, hops: number): ParsedName | null {
  if (hops > MAX_POINTER_HOPS || start < 0 || start >= buf.length) return null
  const labels: string[] = []
  let offset = start
  for (;;) {
    if (offset >= buf.length) return null
    const len = buf[offset]!
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1]!
      if (ptr >= buf.length || seen.has(ptr)) return null
      const nextSeen = new Set(seen)
      nextSeen.add(ptr)
      const target = parseName(buf, ptr, nextSeen, hops + 1)
      if (!target) return null
      const joined = labels.length ? `${labels.join('.')}.${target.name}` : target.name
      if (joined.length > MAX_NAME_LEN) return null
      return { name: joined, next: offset + 2 }
    }
    if (len === 0) {
      return { name: labels.join('.'), next: offset + 1 }
    }
    if (len > MAX_LABEL_LEN || offset + 1 + len > buf.length) return null
    labels.push(asciiDecode(buf.subarray(offset + 1, offset + 1 + len)))
    offset += 1 + len
  }
}

interface RawRecord {
  type: number
  ttl: number
  data: Uint8Array
  dataOffset: number
  name: string
}

function parseRecord(buf: Uint8Array, offset: number, seen: ReadonlySet<number>): { record: RawRecord; next: number } | null {
  const name = parseName(buf, offset, seen, 0)
  if (!name) return null
  let cursor = name.next
  if (cursor + 10 > buf.length) return null
  const type = u16(buf, cursor)
  const ttl = (u16(buf, cursor + 4) << 16) | u16(buf, cursor + 6)
  const dataLen = u16(buf, cursor + 8)
  cursor += 10
  if (cursor + dataLen > buf.length) return null
  const data = buf.subarray(cursor, cursor + dataLen)
  return { record: { type, ttl, data, dataOffset: cursor, name: name.name }, next: cursor + dataLen }
}

/** 解析 TXT RDATA：长度前缀字符串列表，按 `key=value` 拆分。 */
function parseTxt(data: Uint8Array): Array<[string, string]> {
  const out: Array<[string, string]> = []
  let offset = 0
  while (offset < data.length) {
    const len = data[offset]!
    if (len === 0) {
      offset += 1
      continue
    }
    if (offset + len > data.length) break
    const text = asciiDecode(data.subarray(offset + 1, offset + 1 + len))
    const eq = text.indexOf('=')
    if (eq > 0) {
      out.push([text.slice(0, eq).trim(), text.slice(eq + 1)])
    } else if (text) {
      out.push([text.trim(), ''])
    }
    offset += 1 + len
  }
  return out
}

function decodeA(data: Uint8Array): string | null {
  if (data.length !== 4) return null
  return `${data[0]!}.${data[1]!}.${data[2]!}.${data[3]!}`
}

export interface MdnsDecodedPeer {
  instance: string
  serviceType: string
  port?: number
  target?: string
  ipv4?: string
  txt: Array<[string, string]>
}

/** 解码 mDNS 响应包；坏包静默返回空列表，不抛异常。 */
export function decodeMdnsPacket(buf: Uint8Array): MdnsDecodedPeer[] {
  if (!buf || buf.length < 12 || buf.length > MAX_PACKET_BYTES) return []
  try {
    const qd = u16(buf, 4)
    const an = u16(buf, 6)
    const ns = u16(buf, 8)
    const ar = u16(buf, 10)
    let offset = 12
    const seen = new Set<number>()

    for (let i = 0; i < qd; i += 1) {
      const qName = parseName(buf, offset, seen, 0)
      if (!qName || qName.next + 4 > buf.length) return []
      offset = qName.next + 4
    }

    const ptr = new Map<string, string>()
    const srv = new Map<string, { port: number; target: string }>()
    const txt = new Map<string, Array<[string, string]>>()
    const a = new Map<string, string>()

    const consume = (count: number): boolean => {
      for (let i = 0; i < count; i += 1) {
        const parsed = parseRecord(buf, offset, seen)
        if (!parsed) return false
        offset = parsed.next
        const { type, data, dataOffset, name } = parsed.record
        if (type === TYPE_PTR) {
          // PTR RDATA 是实例名（可能为压缩指针），从 data 起始位置解压
          const ptrName = parseName(buf, dataOffset, new Set(seen), 0)
          if (ptrName) ptr.set(ptrName.name, name)
        } else if (type === TYPE_SRV) {
          if (data.length < 7) continue
          const port = u16(data, 4)
          const target = parseName(buf, dataOffset + 6, new Set(seen), 0)
          if (target) srv.set(name, { port, target: target.name })
        } else if (type === TYPE_TXT) {
          txt.set(name, parseTxt(data))
        } else if (type === TYPE_A) {
          const ipv4 = decodeA(data)
          if (ipv4) a.set(normalizeName(name), ipv4)
        }
      }
      return true
    }

    if (!consume(an)) return []
    if (!consume(ns)) return []
    if (!consume(ar)) return []

    const peers: MdnsDecodedPeer[] = []
    for (const [instance, recordName] of ptr) {
      const serviceType = normalizeName(recordName)
      if (serviceType !== normalizeName(MDNS_SERVICE_TYPE)) continue
      const service = srv.get(instance)
      const ipv4 = service?.target ? a.get(normalizeName(service.target)) : undefined
      peers.push({
        instance,
        serviceType,
        port: service?.port,
        target: service?.target,
        ipv4,
        txt: txt.get(instance) ?? [],
      })
    }
    return peers
  } catch {
    return []
  }
}

function encodeLabels(name: string): Uint8Array[] {
  return name.split('.').filter((label) => label.length > 0).map((label) => {
    const bytes = new Uint8Array(label.length + 1)
    bytes[0] = label.length
    for (let i = 0; i < label.length; i += 1) bytes[i + 1] = label.charCodeAt(i)
    return bytes
  })
}

function encodeU16(value: number): Uint8Array {
  return new Uint8Array([(value >> 8) & 0xff, value & 0xff])
}

/** 构造 PTR 查询报文（QTYPE=12，QCLASS 置 QU 位）。 */
export function encodePtrQuery(serviceType: string = MDNS_SERVICE_TYPE): Uint8Array {
  const header = new Uint8Array(12)
  header[4] = 0
  header[5] = 0
  header[6] = 0
  header[7] = 1
  const qname = encodeLabels(serviceType)
  const zero = new Uint8Array([0])
  const qtype = encodeU16(TYPE_PTR)
  const qclass = encodeU16(CLASS_IN | QU_BIT)
  return concat(header, ...qname, zero, qtype, qclass)
}

/** 构造本机公告响应包：PTR + SRV + TXT（+ 可选 A）。 */
export function encodeMdnsAnnounce(opts: {
  instance: string
  host: string
  port: number
  txt: Array<[string, string]>
  ipv4?: string
  ttl?: number
}): Uint8Array {
  const ttl = opts.ttl ?? 120
  const answers: Uint8Array[] = []

  // PTR：实例名 -> 服务类型
  answers.push(buildRecord(MDNS_SERVICE_TYPE, TYPE_PTR, concat(...encodeLabels(opts.instance), 0), ttl))
  // SRV：priority=0 weight=0 port=target
  const srvBody = new Uint8Array(6)
  srvBody[4] = (opts.port >> 8) & 0xff
  srvBody[5] = opts.port & 0xff
  const srvTarget = concat(...encodeLabels(opts.host), 0)
  answers.push(buildRecord(opts.instance, TYPE_SRV, concat(srvBody, ...srvTarget), ttl))
  // TXT
  const txtBody = encodeTxt(opts.txt)
  answers.push(buildRecord(opts.instance, TYPE_TXT, txtBody, ttl))
  // A
  if (opts.ipv4 && isPrivateLanIPv4(opts.ipv4)) {
    const aBody = Uint8Array.from(opts.ipv4.split('.').map((part) => Number(part)))
    answers.push(buildRecord(opts.host, TYPE_A, aBody, ttl))
  }

  const header = new Uint8Array(12)
  header[2] = 0x84 // 响应 + 权威回答位
  header[7] = answers.length
  return concat(header, ...answers)
}

function encodeTxt(txt: Array<[string, string]>): Uint8Array {
  const parts: Uint8Array[] = []
  for (const [key, value] of txt) {
    const text = value ? `${key}=${value}` : key
    const bytes = new Uint8Array(text.length + 1)
    bytes[0] = text.length
    for (let i = 0; i < text.length; i += 1) bytes[i + 1] = text.charCodeAt(i)
    parts.push(bytes)
  }
  return parts.length ? concat(...parts) : new Uint8Array([0])
}

function buildRecord(name: string, type: number, body: Uint8Array, ttl: number): Uint8Array {
  const nameBytes = encodeLabels(name).concat([new Uint8Array([0])])
  const header = concat(
    ...nameBytes,
    encodeU16(type),
    encodeU16(CLASS_IN),
    new Uint8Array([(ttl >> 24) & 0xff, (ttl >> 16) & 0xff, (ttl >> 8) & 0xff, ttl & 0xff]),
    encodeU16(body.length),
  )
  return concat(header, body)
}

function concat(...parts: Array<Uint8Array | number>): Uint8Array {
  const out: Uint8Array[] = []
  for (const part of parts) {
    if (typeof part === 'number') out.push(new Uint8Array([part]))
    else out.push(part)
  }
  let total = 0
  for (const p of out) total += p.length
  const result = new Uint8Array(total)
  let off = 0
  for (const p of out) {
    result.set(p, off)
    off += p.length
  }
  return result
}

// ─────────────────────────── 组播客户端 ───────────────────────────

export interface MdnsPeerInfo {
  deviceId: string
  deviceName: string
  address: string
  host: string
  port: number
}

export interface MdnsDiscoveryOptions {
  /** 动态注入的 node:dgram；缺失/非桌面端时静默禁用。 */
  dgram: unknown
  platform: 'desktop' | 'mobile'
  selfDeviceId?: string
  /** 本机 IPv4 列表（用于过滤自己的公告）。 */
  selfAddresses?: readonly string[]
  selfDeviceName?: string
  /** 本机 LAN server 端口；有值则周期公告自己。 */
  serverPort?: number
  queryIntervalMs?: number
  announceIntervalMs?: number
  onPeer: (peer: MdnsPeerInfo) => void
  log?: (message: string) => void
  /** 测试 seam：覆盖 socket 工厂。 */
  createSocket?: (dgram: unknown) => MdnsSocket
}

export interface MdnsSocket {
  on(event: 'message', cb: (msg: Uint8Array, rinfo: { address: string; port: number }) => void): void
  on(event: 'error', cb: (error: Error & { code?: string }) => void): void
  bind(port?: number, cb?: () => void): void
  addMembership(group: string, iface?: string): void
  send(buf: Uint8Array, offset: number, length: number, port: number, address: string, cb?: (error?: Error) => void): void
  close(): void
}

export interface MdnsDiscoveryHandle {
  readonly enabled: boolean
  stop(): void
}

const DEFAULT_QUERY_INTERVAL_MS = 15_000
const DEFAULT_ANNOUNCE_INTERVAL_MS = 10_000

function errorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return error instanceof Error ? error.message : String(error)
}

function sanitizeLabel(text: string): string {
  const clean = text.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24)
  return clean || 'bz-sync'
}

/** 启动 mDNS 浏览；移动端 / 无 dgram / 建 socket 失败时返回禁用句柄，stop 为空操作。 */
export function startMdnsDiscovery(opts: MdnsDiscoveryOptions): MdnsDiscoveryHandle {
  const disabled: MdnsDiscoveryHandle = { enabled: false, stop: () => undefined }
  if (opts.platform === 'mobile') return disabled
  const dgram = opts.dgram as { createSocket?: (options: unknown) => unknown } | null
  if (!dgram || typeof dgram.createSocket !== 'function') return disabled

  let socket: MdnsSocket | null = null
  let stopped = false
  let bound = false
  let randomBindTried = false
  let queryTimer: number | null = null
  let announceTimer: number | null = null
  const selfSet = new Set((opts.selfAddresses ?? []).map((addr) => hostOfAddress(addr)).filter(Boolean))

  const log = (message: string): void => opts.log?.(message)

  const deliver = (peer: MdnsDecodedPeer, sourceAddress: string): void => {
    const ip = peer.ipv4 ?? sourceAddress
    if (!ip) return
    if (selfSet.has(ip)) return
    if (!isPrivateLanIPv4(ip)) return
    const port = peer.port
    if (!port || !Number.isInteger(port) || port <= 0 || port > 65535) return
    const txtMap = new Map(peer.txt)
    const deviceId = txtMap.get('id') || peer.instance
    const deviceName = txtMap.get('name') || firstLabel(peer.instance)
    opts.onPeer({
      deviceId,
      deviceName,
      address: `${ip}:${port}`,
      host: ip,
      port,
    })
  }

  const onMessage = (msg: Uint8Array, rinfo: { address: string; port: number }): void => {
    if (stopped) return
    let peers: MdnsDecodedPeer[] = []
    try {
      peers = decodeMdnsPacket(msg)
    } catch {
      return
    }
    for (const peer of peers) {
      try {
        deliver(peer, rinfo.address)
      } catch {
        // 单条候选异常不中断后续解析
      }
    }
  }

  try {
    const created = opts.createSocket
      ? opts.createSocket(dgram)
      : (dgram.createSocket({ type: 'udp4', reuseAddr: true }) as MdnsSocket)
    socket = created
  } catch (error) {
    log(`mdns unavailable: ${errorCode(error)}`)
    return disabled
  }

  socket.on('error', (error) => {
    if (stopped) return
    log(`mdns error: ${errorCode(error)}`)
    if (!bound && !randomBindTried) {
      // 5353 被占用（EADDRINUSE 等）：退回随机端口，仍保留组播监听能力
      randomBindTried = true
      try {
        socket?.bind(0, onBound)
      } catch {
        disableSocket()
      }
    }
  })
  socket.on('message', onMessage)

  const queryOnce = (): void => {
    if (stopped) return
    const packet = encodePtrQuery()
    try {
      socket?.send(packet, 0, packet.length, MDNS_PORT, MDNS_MULTICAST_GROUP)
    } catch (error) {
      log(`mdns query send failed: ${errorCode(error)}`)
    }
  }

  const announceOnce = (): void => {
    if (stopped || !opts.serverPort) return
    const host = [...selfSet][0] ?? 'local'
    const instance = `${sanitizeLabel(opts.selfDeviceName ?? 'bz-sync')}-${(opts.selfDeviceId ?? 'x').slice(0, 6)}`
    const packet = encodeMdnsAnnounce({
      instance,
      host,
      port: opts.serverPort,
      txt: (
        [
          ['id', opts.selfDeviceId ?? ''],
          ['name', opts.selfDeviceName ?? ''],
        ] as Array<[string, string]>
      ).filter(([, value]) => Boolean(value)),
      ipv4: [...selfSet][0],
    })
    try {
      socket?.send(packet, 0, packet.length, MDNS_PORT, MDNS_MULTICAST_GROUP)
    } catch (error) {
      log(`mdns announce send failed: ${errorCode(error)}`)
    }
  }

  function onBound(this: void): void {
    if (stopped) {
      disableSocket()
      return
    }
    bound = true
    try {
      socket?.addMembership(MDNS_MULTICAST_GROUP)
    } catch {
      // 组播组加入失败（权限 / 接口）不阻断浏览
    }
    queryOnce()
    queryTimer = window.setInterval(queryOnce, opts.queryIntervalMs ?? DEFAULT_QUERY_INTERVAL_MS)
    ;(queryTimer as unknown as { unref?: () => void }).unref?.()
    if (opts.serverPort) {
      announceOnce()
      announceTimer = window.setInterval(announceOnce, opts.announceIntervalMs ?? DEFAULT_ANNOUNCE_INTERVAL_MS)
      ;(announceTimer as unknown as { unref?: () => void }).unref?.()
    }
  }

  function disableSocket(this: void): void {
    if (socket) {
      try {
        socket.close()
      } catch {
        // 已关闭
      }
    }
    socket = null
  }

  try {
    socket.bind(MDNS_PORT, onBound)
  } catch {
    randomBindTried = true
    try {
      socket.bind(0, onBound)
    } catch (error) {
      log(`mdns bind failed: ${errorCode(error)}`)
      disableSocket()
      return disabled
    }
  }

  return {
    enabled: true,
    stop(): void {
      if (stopped) return
      stopped = true
      if (queryTimer !== null) window.clearInterval(queryTimer)
      if (announceTimer !== null) window.clearInterval(announceTimer)
      queryTimer = null
      announceTimer = null
      disableSocket()
    },
  }
}
