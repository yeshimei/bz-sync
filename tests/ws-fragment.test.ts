import http from 'node:http'
import net from 'node:net'
import { describe, expect, it } from 'vitest'

import { startWsServer } from '../src/platform/ws-server'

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

describe('websocket fragmentation', () => {
  it('joins a text message split across continuation frames', async () => {
    const server = await startWsServer(
      {
        http,
        deviceId: 'server',
        deviceName: () => '我的电脑',
        platform: 'desktop',
        encryption: false,
        getManifest: () => ({
          protocol: 1,
          deviceId: 'server',
          deviceName: 'server',
          platform: 'desktop',
          hasServer: true,
          rev: 1,
          files: {},
          data: {},
          dataDeleted: {},
        }),
        readFile: async () => new Uint8Array(0),
        writeFile: async () => {},
        deleteFile: async () => {},
        getData: async () => ({}),
        putData: async () => {},
        commit: async () => {},
        getPairCode: () => ({ code: '', expiresAt: 0 }),
        pair: async () => ({ token: '', peerId: '' }),
        findPeerByKey: () => null,
      },
      0,
    )

    const socket = net.connect(server.port, '127.0.0.1')
    let received = ''
    let sent = false
    const ready = new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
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
      socket.on('data', (chunk) => {
        received += chunk.toString('utf8')
        if (!sent && received.includes('\r\n\r\n')) {
          sent = true
          const payload = Buffer.from('{"t":"hello"}', 'utf8')
          socket.write(maskedFrame(0x1, payload.subarray(0, 6), false))
          socket.write(maskedFrame(0x0, payload.subarray(6), true))
        }
        if (received.includes('"t":"hello"')) resolve()
      })
    })

    try {
      await ready
      expect(received).toContain('101 Switching Protocols')
      expect(received).toContain('"t":"hello"')
      expect(received).toContain('"deviceId":"server"')
    } finally {
      socket.destroy()
      server.close()
    }
  })
})
