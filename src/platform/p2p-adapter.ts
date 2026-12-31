/**
 * P2P 入站薄适配：把 DataChannel 上的 { headers, body } 请求接到 main 的处理层。
 *
 * 这里不复制第二份 op 实现：鉴权后的业务 op 全部走 `handleApiRequest`，
 * 配对 v2 全部走 `beginPair` / `finishPair`；与 HTTP 服务端共用同一份
 * PairSessionStore / PairRateLimiter / ReplayCache / SyncLock。
 */
import { keyFromToken, openValue, sealValue } from '../core/crypto'
import type { ApiRequest, HelloResponse } from '../core/protocol'
import {
  handleApiRequest,
  type ApiContext,
  type ApiDeps,
  type PendingUpload,
} from './api'
import { beginPair, finishPair } from './pair-server'
import type { PairRateLimiter } from './pair-rate-limit'
import type { PairSessionStore } from './pair-session'
import type { ReplayCache } from './replay-cache'
import type { BridgeRequest, BridgeResponse } from './p2p-link'

export interface P2pAdapterStores {
  pairSessions: PairSessionStore
  pairRateLimit: PairRateLimiter
  replayCache: ReplayCache
}

export type P2pInboundHandler = (
  req: BridgeRequest,
  context: { peerId: string },
) => Promise<BridgeResponse>

const PLAIN = (status: number, value: unknown): BridgeResponse => ({
  status,
  text: JSON.stringify(value),
})

/**
 * 创建 P2P 入站处理器。`deps` 与 HTTP 服务端是同一组引擎依赖；`stores` 也是同一批共享实例。
 */
export function createP2pInboundHandler(
  deps: ApiDeps,
  stores: P2pAdapterStores,
): P2pInboundHandler {
  const pending = new Map<string, PendingUpload>()
  const locks = new Map<string, number>()

  const json = (status: number, error: string): BridgeResponse => PLAIN(status, { ok: false, error })

  return async (req, context) => {
    const remote = context.peerId || 'p2p'
    let parsed: ApiRequest
    try {
      parsed = JSON.parse(req.body) as ApiRequest
    } catch {
      return json(400, 'bad-json')
    }

    if (parsed.op === 'hello') {
      const hello: HelloResponse = {
        ok: true,
        protocol: 1,
        deviceId: deps.deviceId,
        deviceName: deps.deviceName(),
        platform: deps.platform,
        hasServer: true,
      }
      return PLAIN(200, hello)
    }

    if (parsed.op === 'pair-hello') {
      if (!stores.pairRateLimit.begin(remote)) return json(429, 'too-many-attempts')
      const hello = await beginPair(deps, stores.pairSessions)
      if (!hello.ok) return json(403, hello.error)
      stores.pairRateLimit.rollback(remote)
      return PLAIN(200, hello.value)
    }

    if (parsed.op === 'pair') {
      if (!stores.pairRateLimit.begin(remote)) return json(429, 'too-many-attempts')
      const paired = await finishPair(deps, stores.pairSessions, parsed)
      if (!paired.ok) return json(403, paired.error)
      stores.pairRateLimit.success(remote)
      const sealed = await sealValue(paired.payload, paired.key)
      return { status: 200, text: sealed }
    }

    // 发现一键配对走 LAN 广播通道，不在 P2P 近场直连上提供。
    if (
      parsed.op === 'pair-lan-request' ||
      parsed.op === 'pair-lan-status' ||
      parsed.op === 'pair-lan-cancel' ||
      parsed.op === 'pair-lan-complete'
    ) {
      return json(403, 'pair-lan-unavailable-over-p2p')
    }

    const keyHeader = String(req.headers['x-bz-key'] || req.headers['X-BZ-Key'] || '')
    const peer = deps.findPeerByKey(keyHeader, deps.encryption)
    if (!peer) {
      const mismatched = keyHeader !== '' && Boolean(deps.findPeerByKey(keyHeader, !deps.encryption))
      return json(401, mismatched ? 'encryption-mismatch' : 'unauthorized')
    }
    const key = deps.encryption ? keyFromToken(peer.token) : null
    const nonce = String(req.headers['x-bz-nonce'] || req.headers['X-BZ-Nonce'] || '')
    const timestamp = Number(req.headers['x-bz-timestamp'] || req.headers['X-BZ-Timestamp'] || 0)
    const replayOk = deps.checkReplay
      ? deps.checkReplay(peer.id, nonce, timestamp)
      : stores.replayCache.accept(peer.id, nonce, timestamp)
    if (!replayOk) return json(409, 'replay')

    let body: ApiRequest
    try {
      body = await openValue<ApiRequest>(req.body, key)
    } catch {
      return json(401, 'bad-envelope')
    }

    const ctx: ApiContext = { peerId: peer.id, pending, locks }
    const reply = await handleApiRequest(deps, ctx, body)
    const sealed = await sealValue(reply, key)
    return { status: 200, text: sealed }
  }
}

/**
 * P2P 发起连接判定（移植并固化 feat/webrtc d0a9cea 的「角色过期主动发起」语义到现有 P2P 栈）：
 * - P2P peer 是本机 p2pRole 为 'client' 时主动发起，不依赖远端过期的 hasServer 标志；
 *   远端角色翻转（旧 peer 记录 hasServer=true/false 过期）不会卡住或误发 client 连接。
 * - 非 P2P peer 保持原有 hasServer 判定。
 */
export function shouldInitiateForPeer(
  peer: { transport?: string; address: string; hasServer: boolean },
  p2pRole: 'host' | 'client' | null,
): boolean {
  if (peer.transport === 'p2p' || peer.address.startsWith('p2p:')) {
    return p2pRole === 'client'
  }
  return peer.hasServer
}
