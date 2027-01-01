import { describe, expect, it } from 'vitest'

import {
  decodeMdnsPacket,
  encodePtrQuery,
  startMdnsDiscovery,
  MDNS_MULTICAST_GROUP,
  MDNS_PORT,
} from '../src/platform/mdns'

// ─────────────────────────── 报文构造辅助 ───────────────────────────

function labelBytes(text: string): Uint8Array {
  const b = new Uint8Array(text.length + 1)
  b[0] = text.length
  for (let i = 0; i < text.length; i += 1) b[i + 1] = text.charCodeAt(i)
  return b
}

function concatAll(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function u16(value: number): Uint8Array {
  return new Uint8Array([(value >> 8) & 0xff, value & 0xff])
}

function ptr(offset: number): Uint8Array {
  return new Uint8Array([0xc0, offset & 0xff])
}

function nameBytes(labels: string[]): Uint8Array {
  return concatAll([...labels.map(labelBytes), new Uint8Array([0])])
}

/** 构造一个含压缩指针的 PTR + SRV + TXT + A 响应包。 */
export function buildSamplePacket(): Uint8Array {
  const parts: Uint8Array[] = []
  let off = 0
  const add = (buf: Uint8Array): number => {
    const at = off
    parts.push(buf)
    off += buf.length
    return at
  }

  // 头部占位（ANCOUNT=4）
  const header = new Uint8Array(12)
  header[7] = 4
  add(header)

  // PTR：owner 内联服务类型（12 起），RDATA=实例名（压缩指回服务类型）
  const ownerBytes = nameBytes(['_bz-sync', '_tcp', 'local'])
  const serviceAt = 12
  const localAt = serviceAt + 1 + 8 + 1 + 4 // 第三个标签（local）长度字节偏移
  const instanceName = concatAll([labelBytes('dev-a'), ptr(serviceAt)])
  const hostName = concatAll([labelBytes('host-a'), ptr(localAt)])

  const ptrHeader = concatAll([ownerBytes, u16(12), u16(1), u16(0), u16(120), u16(instanceName.length)])
  add(ptrHeader)
  const instanceOffset = off
  add(instanceName)

  // SRV：owner=实例名（压缩指针），RDATA priority/weight/port/target
  const srvBody = concatAll([u16(0), u16(0), u16(8747), hostName])
  add(concatAll([ptr(instanceOffset), u16(33), u16(1), u16(0), u16(120), u16(srvBody.length), srvBody]))

  // TXT：owner=实例名，RDATA id/name
  const txtBody = concatAll([
    (() => {
      const t = 'id=peer-a'
      const b = new Uint8Array(t.length + 1)
      b[0] = t.length
      for (let i = 0; i < t.length; i += 1) b[i + 1] = t.charCodeAt(i)
      return b
    })(),
    (() => {
      const t = 'name=Phone-A'
      const b = new Uint8Array(t.length + 1)
      b[0] = t.length
      for (let i = 0; i < t.length; i += 1) b[i + 1] = t.charCodeAt(i)
      return b
    })(),
  ])
  add(concatAll([ptr(instanceOffset), u16(16), u16(1), u16(0), u16(120), u16(txtBody.length), txtBody]))

  // A：owner=主机名，RDATA=192.168.1.20
  const aBody = new Uint8Array([192, 168, 1, 20])
  add(concatAll([hostName, u16(1), u16(1), u16(0), u16(120), u16(aBody.length), aBody]))

  return concatAll(parts)
}

describe('mDNS 纯函数编解码（审计项 5）', () => {
  it('解码含压缩指针的 PTR/SRV/TXT/A 响应，提取实例名、端口、IPv4 与 TXT', () => {
    const peers = decodeMdnsPacket(buildSamplePacket())
    expect(peers).toHaveLength(1)
  const peer = peers[0]!
    expect(peer.instance).toBe('dev-a._bz-sync._tcp.local')
    expect(peer.serviceType).toBe('_bz-sync._tcp.local')
    expect(peer.port).toBe(8747)
    expect(peer.target).toBe('host-a.local')
    expect(peer.ipv4).toBe('192.168.1.20')
    expect(Object.fromEntries(peer.txt)).toEqual({ id: 'peer-a', name: 'Phone-A' })
  })

  it('忽略非 bz-sync 服务类型的 PTR 记录', () => {
    // 手工构造一个 _http._tcp.local. PTR
  const parts: Uint8Array[] = []
  let off = 0
  const add = (buf: Uint8Array): number => {
    const at = off
    parts.push(buf)
    off += buf.length
    return at
  }
  const header = new Uint8Array(12)
  header[7] = 1
  add(header)
  const httpOwner = nameBytes(['_http', '_tcp', 'local'])
  const instance = concatAll([labelBytes('other'), ptr(12)])
  add(concatAll([httpOwner, u16(12), u16(1), u16(0), u16(120), u16(instance.length), instance]))
  expect(decodeMdnsPacket(concatAll(parts))).toHaveLength(0)
  })

  it('坏包 / 截断 / 循环指针不抛异常，返回空列表', () => {
    expect(decodeMdnsPacket(new Uint8Array(0))).toEqual([])
    expect(decodeMdnsPacket(new Uint8Array(11))).toEqual([])
    expect(decodeMdnsPacket(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 1, 0, 0, 0, 0, 0, 0]))).toEqual([])
    // 自指指针：offset 12 指向 12，形成循环
    const loop = new Uint8Array(16)
    loop[7] = 1
    loop[12] = 0xc0
    loop[13] = 12
    expect(() => decodeMdnsPacket(loop)).not.toThrow()
    expect(decodeMdnsPacket(loop)).toEqual([])
    // 越界指针
    const over = new Uint8Array(20)
    over[7] = 1
    over[12] = 0xc0
    over[13] = 100
    expect(() => decodeMdnsPacket(over)).not.toThrow()
    expect(decodeMdnsPacket(over)).toEqual([])
  })

  it('PTR 查询报文可被自身解码器识别为合法查询结构', () => {
    const query = encodePtrQuery()
    expect(query.length).toBeGreaterThan(12)
    // 查询不包含回答，解码返回空但不抛
    expect(decodeMdnsPacket(query)).toEqual([])
  })
})

// ─────────────────────────── 组播客户端 ───────────────────────────

class FakeSocket {
  handlers: Record<string, Array<(...args: unknown[]) => void>> = {}
  bindPort: number | null = null
  memberships: string[] = []
  sends: Array<{ address: string; port: number }> = []
  closed = false

  on(event: string, cb: (...args: unknown[]) => void): void {
    const list = this.handlers[event] ?? []
    list.push(cb)
    this.handlers[event] = list
  }

  bind(port: number, cb?: () => void): void {
    this.bindPort = port
    cb?.()
  }

  addMembership(group: string): void {
    this.memberships.push(group)
  }

  send(buf: Uint8Array, _off: number, _len: number, port: number, address: string): void {
    this.sends.push({ address, port })
    void buf
  }

  close(): void {
    this.closed = true
  }

  emit(message: Uint8Array, rinfo: { address: string; port: number }): void {
    for (const cb of this.handlers.message ?? []) cb(message, rinfo)
  }

  emitError(error: Error & { code?: string }): void {
    for (const cb of this.handlers.error ?? []) cb(error)
  }
}

function makeDgram(socket: FakeSocket) {
  return { createSocket: () => socket }
}

describe('mDNS 客户端（审计项 5）', () => {
  it('桌面端发出组播查询，收到响应后回调非本机候选地址', () => {
    const socket = new FakeSocket()
  const peers: Array<{ address: string }> = []
  const handle = startMdnsDiscovery({
      dgram: makeDgram(socket),
      platform: 'desktop',
      selfDeviceId: 'self-id',
      selfAddresses: ['192.168.1.10'],
      selfDeviceName: 'Self',
      onPeer: (peer) => peers.push(peer),
    })
    expect(handle.enabled).toBe(true)
    expect(socket.bindPort).toBe(MDNS_PORT)
    expect(socket.memberships).toContain(MDNS_MULTICAST_GROUP)
    expect(socket.sends.some((s) => s.address === MDNS_MULTICAST_GROUP && s.port === MDNS_PORT)).toBe(true)

    socket.emit(buildSamplePacket(), { address: '192.168.1.20', port: MDNS_PORT })
    expect(peers).toHaveLength(1)
    expect(peers[0]?.address).toBe('192.168.1.20:8747')
    handle.stop()
    expect(socket.closed).toBe(true)
  })

  it('本机地址被过滤，不回调自己的公告', () => {
    const socket = new FakeSocket()
  const peers: Array<{ address: string }> = []
  const handle = startMdnsDiscovery({
      dgram: makeDgram(socket),
      platform: 'desktop',
      selfAddresses: ['192.168.1.20'],
      onPeer: (peer) => peers.push(peer),
    })
    socket.emit(buildSamplePacket(), { address: '192.168.1.20', port: MDNS_PORT })
    expect(peers).toHaveLength(0)
    handle.stop()
  })

  it('移动端 / 无 dgram / 建 socket 失败 / 绑定失败均静默禁用，不抛异常', () => {
    const peers: unknown[] = []
    expect(
      startMdnsDiscovery({ dgram: makeDgram(new FakeSocket()), platform: 'mobile', onPeer: (p) => peers.push(p) }).enabled,
    ).toBe(false)
    expect(startMdnsDiscovery({ dgram: null, platform: 'desktop', onPeer: () => undefined }).enabled).toBe(false)

    const boom = { createSocket: () => { throw new Error('no-dgram') } }
    expect(startMdnsDiscovery({ dgram: boom, platform: 'desktop', onPeer: () => undefined }).enabled).toBe(false)

    const failBind = new FakeSocket()
    failBind.bind = () => { throw new Error('EADDRINUSE') }
    expect(
      startMdnsDiscovery({ dgram: makeDgram(failBind), platform: 'desktop', onPeer: () => undefined }).enabled,
    ).toBe(false)
  })

  it('5353 被占用时退回随机端口，仍完成组播加入与浏览', () => {
    const socket = new FakeSocket()
    let firstBind = true
    const originalBind = socket.bind.bind(socket)
    socket.bind = (port: number, cb?: () => void) => {
      if (firstBind) {
        firstBind = false
  throw new Error('EADDRINUSE')
      }
      originalBind(port, cb)
    }
    const handle = startMdnsDiscovery({
      dgram: makeDgram(socket),
      platform: 'desktop',
      onPeer: () => undefined,
    })
    expect(handle.enabled).toBe(true)
    expect(socket.bindPort).toBe(0)
    expect(socket.memberships).toContain(MDNS_MULTICAST_GROUP)
    handle.stop()
  })
})
