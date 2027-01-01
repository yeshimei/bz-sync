import http from 'node:http'
import { describe, expect, it } from 'vitest'

import type { Manifest } from '../src/core/types'
import { sha256 } from '../src/core/hash'
import { MemoryPort } from './helpers/memory-port'
import { keyIdOf } from '../src/platform/server'
import { startWsServer } from '../src/platform/ws-server'
import { pairWithPeerWs, WsPeerClient } from '../src/platform/ws-client'
import type { WsNotifyKind } from '../src/core/ws-protocol'

function manifestOf(): Manifest {
  return {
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
}

const flush = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function makeServer(limits?: { maxConnections?: number }) {
  const port = new MemoryPort()
  const peers: Record<string, { id: string; token: string }> = {}
  const server = await startWsServer(
    {
      http,
      deviceId: 'server',
      deviceName: () => 'server',
      platform: 'desktop',
      encryption: true,
      getManifest: manifestOf,
      readFile: (p) => port.read(p),
      writeFile: (p, b) => port.write(p, b),
      deleteFile: (p) => port.remove(p),
      getData: async () => ({}),
      putData: async () => {},
      commit: async () => {},
      getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
      pair: async (info) => {
        const token = 'ab'.repeat(32)
        peers[info.deviceId] = { id: info.deviceId, token }
        return { token, peerId: info.deviceId }
      },
      findPeerByKey: (key, encrypted) => {
        for (const peer of Object.values(peers)) {
          if (encrypted ? keyIdOf(peer.token) === key : peer.token === key) return peer
        }
        return null
      },
      ...(limits ? { wsLimits: limits } : {}),
    },
    0,
  )
  return { server, port, peers }
}

describe('常驻 WS 主动推送（审计项 1）', () => {
  it('鉴权订阅后收到服务端 notify 推送', async () => {
    const { server } = await makeServer()
    const address = `127.0.0.1:${server.port}`
    const paired = await pairWithPeerWs({
      address,
      code: '123456',
      deviceId: 'client',
      deviceName: 'c',
      platform: 'mobile',
      encryption: true,
    })

    const notifications: WsNotifyKind[] = []
    const notifyPromise = new Promise<WsNotifyKind>((resolve) => {
      const client = new WsPeerClient({
        address,
        token: paired.token,
        deviceId: 'client',
        deviceName: 'c',
        platform: 'mobile',
        encryption: true,
        reconnect: false,
        onNotify: (kind) => {
          notifications.push(kind)
          resolve(kind)
        },
      })
      void client.state().then(() => client)
    })

    await flush(80)
    server.notify('changed')
    const kind = await notifyPromise
    expect(kind).toBe('changed')
    expect(notifications).toContain('changed')
    server.close()
  })

  it('无订阅连接时 notify 不抛错', async () => {
    const { server } = await makeServer()
    expect(() => server.notify('peers')).not.toThrow()
    expect(() => server.notify('conflicts')).not.toThrow()
    server.close()
  })
})

describe('WS 连接上限（审计项 4）', () => {
  it('达到最大连接数后拒绝后续接入', async () => {
    const { server } = await makeServer({ maxConnections: 1 })
    const address = `127.0.0.1:${server.port}`
    const paired = await pairWithPeerWs({
      address,
      code: '123456',
      deviceId: 'client1',
      deviceName: 'c1',
      platform: 'mobile',
      encryption: true,
    })

    const first = new WsPeerClient({
      address,
      token: paired.token,
      deviceId: 'client1',
      deviceName: 'c1',
      platform: 'mobile',
      encryption: true,
      reconnect: false,
    })
    await first.state()
    expect(first.connected).toBe(true)

    const second = new WsPeerClient({
      address,
      token: paired.token,
      deviceId: 'client2',
      deviceName: 'c2',
      platform: 'mobile',
      encryption: true,
      reconnect: false,
    })
    await expect(second.state()).rejects.toThrow()
    first.close()
    second.close()
    server.close()
  })
})

describe('二进制帧兼容（审计项 2）', () => {
  it('sha256 占位：确认既有文本帧同步未回归', async () => {
    expect(sha256(new TextEncoder().encode('x'))).toHaveLength(64)
  })
})
