import { describe, expect, it } from 'vitest'

import { P2pLink, type JoinRoomFn } from '../src/platform/p2p-link'
import type { BridgeRequest, BridgeResponse } from '../src/platform/p2p-link'

class FakeAction {
  handler: ((payload: BridgeRequest, context: { userId: string; peerId: string }) => BridgeResponse | Promise<BridgeResponse>) | null = null

  async request(payload: BridgeRequest): Promise<BridgeResponse> {
    return { status: 200, text: `echo:${payload.body}` }
  }

  onRequest(handler: (payload: BridgeRequest, context: { userId: string; peerId: string }) => BridgeResponse | Promise<BridgeResponse>): () => void {
    this.handler = handler
    return () => {
      this.handler = null
    }
  }
}

class FakeRoom {
  action = new FakeAction()
  peers: Record<string, unknown> = {}
  joinConfig: Record<string, unknown> | null = null
  leaveCalls = 0
  peerJoin: ((peerId: string) => void) | null = null
  onErrorHandler: ((error: { kind?: string; message?: string }) => void) | null = null

  makeAction(): FakeAction {
    return this.action
  }

  onPeerJoin(handler: (peerId: string) => void): () => void {
    this.peerJoin = handler
    return () => {
      this.peerJoin = null
    }
  }

  onPeerLeave(): () => void {
    return () => undefined
  }

  onError(handler: (error: { kind?: string; message?: string }) => void): () => void {
    this.onErrorHandler = handler
    return () => {
      this.onErrorHandler = null
    }
  }

  getPeers(): Record<string, unknown> {
    return this.peers
  }

  leave(): void {
    this.leaveCalls += 1
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function makeJoin(rooms: FakeRoom[]): JoinRoomFn {
  return (config, roomId) => {
    const room = new FakeRoom()
    room.joinConfig = config
    rooms.push(room)
    return room as never
  }
}

function relayUrlsOf(room: FakeRoom): string[] {
  return (room.joinConfig?.relayConfig as { urls?: string[] } | undefined)?.urls ?? []
}

function iceOf(room: FakeRoom): Array<{ urls: string | string[]; username?: string; credential?: string }> {
  return (room.joinConfig?.iceServers as Array<{ urls: string | string[]; username?: string; credential?: string }>) ?? []
}

describe('P2P RelayFallback 运行时驱动（审计项 6）', () => {
  it('超时未连上则销毁旧房间并切换到下一信号 broker，连上 peer 后停止回退', async () => {
    const rooms: FakeRoom[] = []
    const link = new P2pLink(
      {
        roomId: 'room',
        password: 'pw',
        relayUrls: ['wss://relay1.example/mqtt', 'wss://relay2.example/mqtt'],
        relaySwitchTimeoutMs: 30,
      },
      makeJoin(rooms),
    )

    link.start()
    expect(rooms).toHaveLength(1)
    expect(relayUrlsOf(rooms[0]!)).toEqual(['wss://relay1.example/mqtt'])

    await sleep(60)
    expect(rooms).toHaveLength(2)
    expect(rooms[0]!.leaveCalls).toBe(1)
    expect(relayUrlsOf(rooms[1]!)).toEqual(['wss://relay2.example/mqtt'])

    rooms[1]!.peerJoin?.('peer-9')
    expect(link.state().connected).toBe(true)

    await sleep(60)
    expect(rooms).toHaveLength(2) // 已连接，不再继续切换
    link.close()
    expect(rooms[0]!.leaveCalls).toBe(1)
    expect(rooms[1]!.leaveCalls).toBe(1)
  })

  it('切到 TURN 候选时把对应 ICE 凭据带入 rtcConfig/turnConfig', async () => {
    const rooms: FakeRoom[] = []
    const link = new P2pLink(
      {
        roomId: 'room',
        password: 'pw',
        relayUrls: ['wss://relay1.example/mqtt'],
        turn: { urls: ['turns://turn.example:3478'], username: 'tu', credential: 'tc' },
        relaySwitchTimeoutMs: 30,
      },
      makeJoin(rooms),
    )

    link.start()
    expect(relayUrlsOf(rooms[0]!)).toEqual(['wss://relay1.example/mqtt'])
    await sleep(60)
    expect(rooms).toHaveLength(2)

    const rtc = rooms[1]!.joinConfig?.rtcConfig as { iceServers: Array<{ urls: string; username?: string; credential?: string }> }
    const turn = rtc.iceServers[0]!
    expect(turn.urls).toBe('turns://turn.example:3478')
    expect(turn.username).toBe('tu')
    expect(turn.credential).toBe('tc')
    expect(iceOf(rooms[1]!)).toHaveLength(1)
    link.close()
  })

  it('全部候选尝试完毕后不再继续重新 join', async () => {
    const rooms: FakeRoom[] = []
    const link = new P2pLink(
      {
        roomId: 'room',
        password: 'pw',
        relayUrls: ['wss://relay1.example/mqtt', 'wss://relay2.example/mqtt'],
        turn: { urls: ['turns://turn.example:3478'] },
        relaySwitchTimeoutMs: 25,
      },
      makeJoin(rooms),
    )

    link.start()
    expect(rooms).toHaveLength(1)
    await sleep(50)
    expect(rooms).toHaveLength(2)
    await sleep(50)
    expect(rooms).toHaveLength(3)
    await sleep(60)
    expect(rooms).toHaveLength(3)
    link.close()
  })

  it('房间报错按失败分类立即切换下一候选，不等定时窗口', async () => {
    const rooms: FakeRoom[] = []
    const link = new P2pLink(
      {
        roomId: 'room',
        password: 'pw',
        relayUrls: ['wss://relay1.example/mqtt', 'wss://relay2.example/mqtt'],
        relaySwitchTimeoutMs: 5_000,
      },
      makeJoin(rooms),
    )

    link.start()
    expect(rooms).toHaveLength(1)
    rooms[0]!.onErrorHandler?.({ kind: 'unreachable', message: 'boom' })
    expect(rooms).toHaveLength(2)
    expect(relayUrlsOf(rooms[1]!)).toEqual(['wss://relay2.example/mqtt'])
    link.close()
  })
})
