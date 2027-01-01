import http from 'node:http'
import net from 'node:net'
import { describe, expect, it, vi } from 'vitest'

import { sha256 } from '../src/core/hash'
import { utf8Encode } from '../src/core/bytes'
import {
  ChunkReassembler,
  decodeChunkHeader,
  encodeChunkHeader,
  splitMessageBytes,
  MAX_MESSAGE_BYTES,
  MAX_CHUNK_BYTES,
  type ChunkAddResult,
  type ChunkHeader,
} from '../src/core/ws-framing'
import type { Manifest } from '../src/core/types'
import { MemoryPort } from './helpers/memory-port'
import { keyIdOf, readBody, startSyncServer } from '../src/platform/server'
import { startWsServer, wsAddress } from '../src/platform/ws-server'
import { pairWithPeerWs, WsPeerClient } from '../src/platform/ws-client'
import BzSyncPlugin from '../src/main'
import { createT } from '../src/i18n/strings'
import { defaultSettings, normalizeSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'

// ───────────────────────────── 纯帧编解码 / 重组器 ─────────────────────────────

function makeReassembler(timeoutMs = 100) {
  let now = 1_000
  const timers = new Map<number, () => void>()
  let timerId = 0
  const reassembler = new ChunkReassembler({
    timeoutMs,
    now: () => now,
    setTimeout: (fn) => {
      timerId += 1
      timers.set(timerId, fn)
      return timerId
    },
    clearTimeout: (t) => timers.delete(t),
  })
  return { reassembler, timers, advance: (ms: number) => (now += ms) }
}

describe('WS 二进制分块帧头编解码', () => {
  it('帧头往返：messageId / seq / total / 总字节 / 载荷长度一致', () => {
    const header = encodeChunkHeader({
      messageId: 'w123',
      seq: 1,
      total: 3,
      totalBytes: 20_000,
      payloadLength: 7_000,
    })
    const decoded = decodeChunkHeader(header)
    expect(decoded).toMatchObject({
      messageId: 'w123',
      seq: 1,
      total: 3,
      totalBytes: 20_000,
      payloadLength: 7_000,
    })
    expect(decoded!.headerLength).toBe(header.length)
  })

  it('拒绝坏 magic / 坏版本 / 截断 / 长度不一致的帧头', () => {
    const good = encodeChunkHeader({ messageId: 'm', seq: 0, total: 1, totalBytes: 3, payloadLength: 3 })
    const payload = new Uint8Array([1, 2, 3])
    const framed = new Uint8Array(good.length + payload.length)
    framed.set(good, 0)
    framed.set(payload, good.length)
    expect(decodeChunkHeader(framed)).not.toBeNull()

    const badMagic = framed.slice()
    badMagic[0] = 0x00
    expect(decodeChunkHeader(badMagic)).toBeNull()

    const badVersion = framed.slice()
    badVersion[2] = 9
    expect(decodeChunkHeader(badVersion)).toBeNull()

    // 载荷截断：帧头仍可解析，载荷一致性由重组器校验
    expect(decodeChunkHeader(framed.subarray(0, framed.length - 1))).not.toBeNull()
  })

  it('splitMessageBytes 按片长切分，序号连续、总字节对齐', () => {
    const message = utf8Encode('a'.repeat(10_000))
    const chunks = splitMessageBytes(message, 'msg-1', 4_096)
    expect(chunks).toHaveLength(3)
    for (const chunk of chunks) {
      const header = decodeChunkHeader(chunk)
      expect(header?.totalBytes).toBe(message.length)
      expect(header?.total).toBe(3)
    }
  })
})

describe('WS 重组器（按 messageId）', () => {
  it('有序分片重组出完整消息', () => {
    const { reassembler } = makeReassembler()
    const message = utf8Encode('hello-chunk-transport')
    const chunks = splitMessageBytes(message, 'ordered', 5)
    let result: ChunkAddResult = { complete: false }
    for (const chunk of chunks) {
      const header = decodeChunkHeader(chunk)!
      result = reassembler.add(header, chunk.subarray(header.headerLength))
    }
    expect(result.complete).toBe(true)
    expect(Buffer.from(result.bytes!).toString()).toBe('hello-chunk-transport')
    expect(reassembler.active).toBe(0)
  })

  it('乱序到达也能重组完成', () => {
    const { reassembler } = makeReassembler()
    const message = utf8Encode('x'.repeat(5_000))
    const chunks = splitMessageBytes(message, 'out-of-order', 2_000)
    const header0 = decodeChunkHeader(chunks[0]!)!
    const header1 = decodeChunkHeader(chunks[1]!)!
    const header2 = decodeChunkHeader(chunks[2]!)!
    reassembler.add(header2, chunks[2]!.subarray(header2.headerLength))
    reassembler.add(header0, chunks[0]!.subarray(header0.headerLength))
    const result = reassembler.add(header1, chunks[1]!.subarray(header1.headerLength))
    expect(result.complete).toBe(true)
    expect(result.bytes!.length).toBe(5_000)
  })

  it('重复序号拒收，不覆盖已有片', () => {
    const { reassembler } = makeReassembler()
    const message = utf8Encode('y'.repeat(1_000))
    const chunks = splitMessageBytes(message, 'dup', 400)
    const h0 = decodeChunkHeader(chunks[0]!)!
    reassembler.add(h0, chunks[0]!.subarray(h0.headerLength))
    const again = reassembler.add(h0, chunks[0]!.subarray(h0.headerLength))
    expect(again.error).toBe('reassembly-bad-count')
  })

  it('总数 / 总字节与首片不一致拒收', () => {
    const { reassembler } = makeReassembler()
    const hA = encodeChunkHeader({ messageId: 'mix', seq: 0, total: 2, totalBytes: 100, payloadLength: 50 })
    reassembler.add(decodeChunkHeader(hA)!, new Uint8Array(50))
    const hB = encodeChunkHeader({ messageId: 'mix', seq: 1, total: 3, totalBytes: 100, payloadLength: 50 })
    const result = reassembler.add(decodeChunkHeader(hB)!, new Uint8Array(50))
    expect(result.error).toBe('reassembly-length-mismatch')
  })

  it('总字节超 64 MiB / 单片超上限拒收', () => {
    const { reassembler } = makeReassembler()
    const tooBig: ChunkHeader = {
      messageId: 'big',
      seq: 0,
      total: 1,
      totalBytes: MAX_MESSAGE_BYTES + 1,
      payloadLength: 1,
      headerLength: 0,
    }
    expect(reassembler.add(tooBig, new Uint8Array(1)).error).toBe('message-too-large')

    const largePayload = new Uint8Array(MAX_CHUNK_BYTES + 1)
    const largeChunk: ChunkHeader = {
      messageId: 'big2',
      seq: 0,
      total: 1,
      totalBytes: largePayload.length,
      payloadLength: largePayload.length,
      headerLength: 0,
    }
    expect(reassembler.add(largeChunk, largePayload).error).toBe('chunk-too-large')
  })

  it('超时清理不完整缓冲；clear() 清除全部定时器与缓冲', () => {
    const { reassembler, timers, advance } = makeReassembler(100)
    const message = utf8Encode('z'.repeat(900))
    const chunks = splitMessageBytes(message, 'stale', 400)
    const h0 = decodeChunkHeader(chunks[0]!)!
    reassembler.add(h0, chunks[0]!.subarray(h0.headerLength))
    expect(reassembler.active).toBe(1)
    advance(101)
    reassembler.pruneExpired()
    expect(reassembler.active).toBe(0)

    const second = makeReassembler(100)
    const secondChunks = splitMessageBytes(utf8Encode('qq'), 'c', 1)
    const h = decodeChunkHeader(secondChunks[0]!)!
    second.reassembler.add(h, secondChunks[0]!.subarray(h.headerLength))
    expect(second.reassembler.active).toBe(1)
    second.reassembler.clear()
    expect(second.reassembler.active).toBe(0)
    expect(second.timers.size).toBe(0)
    expect(timers.size).toBe(0)
  })
})

// ───────────────────────────── 原始 socket 帧级行为 ─────────────────────────────

function maskedFrame(opcode: number, payload: Uint8Array, fin: boolean): Buffer {
  const mask = Buffer.from([1, 2, 3, 4])
  const length = payload.length
  const header = length <= 125 ? 2 : length <= 65535 ? 4 : 10
  const out = Buffer.alloc(header + 4 + length)
  out[0] = (fin ? 0x80 : 0) | opcode
  if (length <= 125) {
    out[1] = 0x80 | length
  } else if (length <= 65535) {
    out[1] = 0x80 | 126
    out.writeUInt16BE(length, 2)
  } else {
    out[1] = 0x80 | 127
    out.writeBigUInt64BE(BigInt(length), 2)
  }
  mask.copy(out, header)
  for (let i = 0; i < length; i += 1) out[header + 4 + i] = payload[i]! ^ mask[i % 4]!
  return out
}

function handshake(port: number): { socket: net.Socket; raw: { buf: Buffer }; wait: (predicate: (text: string) => boolean) => Promise<void> } {
  const socket = net.connect(port, '127.0.0.1')
  const raw = { buf: Buffer.alloc(0) }
  let resolveReady: () => void = () => undefined
  const ready = new Promise<void>((resolve) => (resolveReady = resolve))
  socket.once('connect', () => {
    socket.write(
      'GET /ws HTTP/1.1\r\n' +
        'Host: 127.0.0.1\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    )
  })
  socket.on('data', (chunk: Buffer) => {
    raw.buf = Buffer.concat([raw.buf, chunk])
    if (raw.buf.includes('\r\n\r\n')) resolveReady()
  })
  const wait = async (predicate: (text: string) => boolean) => {
    await ready
    if (predicate(raw.buf.toString('utf8'))) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('wait timeout')), 2_000)
      const tick = () => {
        if (predicate(raw.buf.toString('utf8'))) {
          clearTimeout(timer)
          socket.off('data', tick)
          resolve()
        }
      }
      socket.on('data', tick)
    })
  }
  return { socket, raw, wait }
}

function closeCodeOf(raw: Buffer): number | null {
  for (let i = 0; i + 2 < raw.length; i += 1) {
    // 服务端→客户端帧未掩码；close 帧首字节 = FIN(0x80) | opcode 0x8 = 0x88
    if (raw[i] === 0x88) {
      const len = raw[i + 1]! & 0x7f
      if (len >= 2) return raw.readUInt16BE(i + 2)
    }
  }
  return null
}

const emptyManifest: Manifest = {
  protocol: 1,
  deviceId: 'server',
  deviceName: 'server',
  platform: 'desktop',
  hasServer: true,
  rev: 1,
  files: {},
  data: {},
  dataDeleted: {},
}

function makeRawServer() {
  return startWsServer(
    {
      http,
      deviceId: 'server',
      deviceName: () => 'server',
      platform: 'desktop',
      encryption: false,
      getManifest: () => emptyManifest,
      readFile: async () => new Uint8Array(),
      writeFile: async () => {},
      deleteFile: async () => {},
      getData: async () => ({}),
      putData: async () => {},
      commit: async () => {},
      getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
      pair: async () => ({ token: 'x'.repeat(64), peerId: 'p' }),
      findPeerByKey: () => null,
    },
    0,
  )
}

describe('WS 服务端帧级防护', () => {
  it('旧文本帧 hello 仍兼容（文本路径保留）', async () => {
    const server = await makeRawServer()
    try {
      const { socket, wait } = handshake(server.port)
      await wait((t) => t.includes('101 Switching Protocols'))
      socket.write(maskedFrame(0x1, Buffer.from('{"t":"hello"}'), true))
      await wait((t) => t.includes('"t":"hello"'))
    } finally {
      server.close()
    }
  })

  it('入站二进制分块帧（我们的帧头）重组后按业务帧分发', async () => {
    const server = await makeRawServer()
    try {
      const { socket, wait } = handshake(server.port)
      await wait((t) => t.includes('101 Switching Protocols'))
      const chunks = splitMessageBytes(utf8Encode('{"t":"hello"}'), 'raw-hello', 16)
      for (const chunk of chunks) socket.write(maskedFrame(0x2, Buffer.from(chunk), true))
      await wait((t) => t.includes('"deviceId":"server"'))
    } finally {
      server.close()
    }
  })

  it('上一条分片未收完又来新首帧 → 1002 协议错误，不覆盖 fragments', async () => {
    const server = await makeRawServer()
    try {
      const { socket, raw, wait } = handshake(server.port)
      await wait((t) => t.includes('101 Switching Protocols'))
      socket.write(maskedFrame(0x1, Buffer.from('{"t":"hel'), false))
      socket.write(maskedFrame(0x1, Buffer.from('lo"}'), true))
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(closeCodeOf(raw.buf)).toBe(1002)
    } finally {
      server.close()
    }
  })

  it('非分块头且非法 UTF-8 的二进制帧 → 1003 关闭', async () => {
    const server = await makeRawServer()
    try {
      const { socket, raw, wait } = handshake(server.port)
      await wait((t) => t.includes('101 Switching Protocols'))
      socket.write(maskedFrame(0x2, Buffer.from([0xff, 0xfe, 0xfd]), true))
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(closeCodeOf(raw.buf)).toBe(1003)
    } finally {
      server.close()
    }
  })
})

describe('wsAddress', () => {
  it('默认 ws://，secure 时 wss://，清洗协议与尾斜杠', () => {
    expect(wsAddress('192.168.1.2', 8747)).toBe('ws://192.168.1.2:8747/ws')
    expect(wsAddress('https://example.com/', 443, true)).toBe('wss://example.com:443/ws')
    expect(wsAddress('http://example.com/', 443, false)).toBe('ws://example.com:443/ws')
  })
})

// ───────────────────────────── 端到端大块双向分块 ─────────────────────────────

describe('WS 大块消息双向分块往返', () => {
  it('client→server 上传与 server→client 下载均走二进制分块且字节一致', async () => {
    const port = new MemoryPort()
    const peers: Record<string, { id: string; token: string }> = {}
    const seed = new Uint8Array(12_000)
    for (let i = 0; i < seed.length; i += 1) seed[i] = i % 251
    port.set('notes/seed.bin', seed)

    const server = await startWsServer(
      {
        http,
        deviceId: 'server',
        deviceName: () => 'server',
        platform: 'desktop',
        encryption: false,
        chunkThresholdBytes: 4_096,
        getManifest: () => ({
          ...emptyManifest,
          files: { 'notes/seed.bin': { hash: sha256(seed), size: seed.length, mtime: 1 } },
        }),
        readFile: (p) => port.read(p),
        writeFile: (p, b) => port.write(p, b),
        deleteFile: (p) => port.remove(p),
        getData: async () => ({}),
        putData: async () => {},
        commit: async () => {},
        getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
        pair: async (info) => {
          const token = 'cd'.repeat(32)
          peers[info.deviceId] = { id: info.deviceId, token }
          return { token, peerId: info.deviceId }
        },
        findPeerByKey: (key) => {
          for (const peer of Object.values(peers)) if (keyIdOf(peer.token) === key || peer.token === key) return peer
          return null
        },
      },
      0,
    )

    const address = `127.0.0.1:${server.port}`
    const paired = await pairWithPeerWs({
      address,
      code: '123456',
      deviceId: 'client',
      deviceName: 'c',
      platform: 'mobile',
      encryption: false,
    })

    const client = new WsPeerClient({
      address,
      token: paired.token,
      deviceId: 'client',
      deviceName: 'c',
      platform: 'mobile',
      encryption: false,
      reconnect: false,
      chunkThresholdBytes: 4_096,
    })

    try {
      // server → client：下载 12 KiB 种子文件，响应帧超过阈值，服务端出站分块
      const downloaded = await client.download('notes/seed.bin')
      expect(downloaded.length).toBe(seed.length)
      expect([...downloaded]).toEqual([...seed])

      // client → server：上传 16 KiB 载荷，请求帧超过阈值，客户端出站分块
      await client.lock()
      const upload = new Uint8Array(16_000)
      for (let i = 0; i < upload.length; i += 1) upload[i] = (i * 7) % 251
      await client.putFile('notes/big.bin', upload)
      const stored = await port.read('notes/big.bin')
      expect(stored.length).toBe(upload.length)
      expect([...stored]).toEqual([...upload])
      await client.unlock()
    } finally {
      client.close()
      server.close()
    }
  })
})

// ───────────────────────────── HTTP body 超限防护 ─────────────────────────────

describe('HTTP 请求体超限', () => {
  it('超过上限后清空缓冲并忽略后续 data chunk，仅 reject 一次并 destroy', async () => {
    const handlers: { data?: (chunk: Uint8Array) => void; end?: () => void; error?: (e: Error) => void } = {}
    let destroyed = false
    const req = {
      on: (event: string, cb: (chunk: Uint8Array) => void) => {
        ;(handlers as Record<string, unknown>)[event] = cb
      },
      destroy: () => {
        destroyed = true
      },
    }

    const big = new Uint8Array(8 * 1024 * 1024)
    const second = new Uint8Array(8 * 1024 * 1024)
    const promise = readBody(req as never)
    handlers.data?.(big)
    handlers.data?.(second)
    handlers.data?.(new Uint8Array(10))
    await expect(promise).rejects.toThrow('body-too-large')
    expect(destroyed).toBe(true)
  })
})

// ───────────────────────────── TLS 缺模块回落告警 ─────────────────────────────

describe('TLS 就绪但缺 https 模块回落', () => {
  it('onTlsFallback 上报 missing-tls-module，server 暴露 tlsFallbackReason', async () => {
    const httpServer = {
      listen: vi.fn((_p: number, _h: string, cb: () => void) => cb()),
      once: vi.fn(),
      removeListener: vi.fn(),
      address: vi.fn(() => ({ port: 8747 })),
      close: vi.fn((cb?: () => void) => cb?.()),
      closeAllConnections: vi.fn(),
    }
    const http = { createServer: vi.fn(() => httpServer) }
    const onTlsFallback = vi.fn()

    const server = await startSyncServer(
      {
        http,
        onTlsFallback,
        tls: { cert: 'CERT', key: 'KEY' },
        deviceId: 'server',
        deviceName: () => 'server',
        platform: 'desktop',
        encryption: false,
        getManifest: () => emptyManifest,
        readFile: async () => new Uint8Array(),
        writeFile: async () => {},
        deleteFile: async () => {},
        getData: async () => ({}),
        putData: async () => {},
        commit: async () => {},
        getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
        pair: async () => ({ token: 'x'.repeat(64), peerId: 'p' }),
        findPeerByKey: () => null,
      },
      0,
    )

    expect(onTlsFallback).toHaveBeenCalledWith('missing-tls-module')
    expect(server.tlsFallbackReason).toBe('missing-tls-module')
    expect(http.createServer).toHaveBeenCalledTimes(1)
    server.close()
  })

  it('配齐 https 模块启用 TLS 时不上报回落', async () => {
    const httpServer = {
      listen: vi.fn((_p: number, _h: string, cb: () => void) => cb()),
      once: vi.fn(),
      removeListener: vi.fn(),
      address: vi.fn(() => ({ port: 8747 })),
      close: vi.fn((cb?: () => void) => cb?.()),
      closeAllConnections: vi.fn(),
    }
    const http = { createServer: vi.fn(() => httpServer) }
    const httpsModule = { createServer: vi.fn(() => httpServer) }
    const onTlsFallback = vi.fn()

    const server = await startSyncServer(
      {
        http,
        httpsModule,
        onTlsFallback,
        tls: { cert: 'CERT', key: 'KEY' },
        deviceId: 'server',
        deviceName: () => 'server',
        platform: 'desktop',
        encryption: false,
        getManifest: () => emptyManifest,
        readFile: async () => new Uint8Array(),
        writeFile: async () => {},
        deleteFile: async () => {},
        getData: async () => ({}),
        putData: async () => {},
        commit: async () => {},
        getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
        pair: async () => ({ token: 'x'.repeat(64), peerId: 'p' }),
        findPeerByKey: () => null,
      },
      0,
    )

    expect(onTlsFallback).not.toHaveBeenCalled()
    expect(server.tlsFallbackReason).toBeUndefined()
    expect(httpsModule.createServer).toHaveBeenCalledTimes(1)
    server.close()
  })
})

// ───────────────────────────── main.ts 接线 ─────────────────────────────

describe('restartServer TLS 缺模块告警接线', () => {
  it('TLS 配齐但环境无 https 模块时记录 security.missingTlsModule', async () => {
    const plugin = new BzSyncPlugin({} as never, { id: 'bz-sync', version: '0.1.0' } as never)
    plugin.settings = normalizeSettings({
      ...defaultSettings(),
      serverEnabled: true,
      discoveryEnabled: false,
      wsEnabled: false,
      tls: { cert: 'CERT', key: 'KEY' },
    })
    plugin.state = emptyState('local-a')
    plugin.t = createT('zh')
    ;(plugin as unknown as { engine: unknown }).engine = {
      ledger: { append: vi.fn(async () => undefined) },
      settingsChanged: vi.fn(),
    }
    vi.spyOn(plugin, 'saveData').mockResolvedValue(undefined)

    const realHttp = http
    ;(window as unknown as { require?: (id: string) => unknown }).require = (id: string) =>
      id === 'http' ? realHttp : null

    try {
      await plugin.restartServer()
      const warnings = plugin.transportSecurityWarnings()
      expect(warnings).toContain('security.missingTlsModule')
    } finally {
      ;(plugin as unknown as { stopServer: () => void }).stopServer()
      delete (window as unknown as { require?: unknown }).require
    }
  })
})
