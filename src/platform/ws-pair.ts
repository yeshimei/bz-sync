/** WebSocket 配对帧：把 pair-hello / pair 的协议细节从传输循环里拆出来。 */
import { encodeWsFrame, type WsPair } from '../core/ws-protocol'
import type { ApiDeps } from './api'
import { beginPair, finishPair } from './pair-server'
import type { PairRateLimiter } from './pair-rate-limit'
import type { PairSessionStore } from './pair-session'
import { sealValue } from '../core/crypto'

export interface WsPairReply {
  frame: string
  close?: { code: number; reason: string }
}

export async function answerPairHello(
  deps: ApiDeps,
  sessions: PairSessionStore,
  rateLimit: PairRateLimiter,
  remote: string,
  id: string,
): Promise<WsPairReply> {
  if (!rateLimit.allowed(remote)) {
    return {
      frame: encodeWsFrame({ t: 'pair-hello', id, ok: false, error: 'too-many-attempts' }),
      close: { code: 4009, reason: 'too-many-attempts' },
    }
  }
  const hello = await beginPair(deps, sessions)
  if (!hello.ok) {
    return { frame: encodeWsFrame({ t: 'pair-hello', id, ok: false, error: hello.error }) }
  }
  return {
    frame: encodeWsFrame({
      t: 'pair-hello',
      id,
      ok: true,
      protocol: 2,
      pairId: hello.value.pairId,
      publicKey: hello.value.publicKey,
      salt: hello.value.salt,
      expiresAt: hello.value.expiresAt,
      deviceId: hello.value.deviceId,
      deviceName: hello.value.deviceName,
      platform: hello.value.platform,
    }),
  }
}

export async function answerPair(
  deps: ApiDeps,
  sessions: PairSessionStore,
  rateLimit: PairRateLimiter,
  remote: string,
  pair: WsPair,
): Promise<WsPairReply> {
  const id = String(pair.id || '').slice(0, 64)
  if (!rateLimit.allowed(remote)) {
    return {
      frame: encodeWsFrame({ t: 'pair', id, ok: false, error: 'too-many-attempts' }),
      close: { code: 4009, reason: 'too-many-attempts' },
    }
  }
  const paired = await finishPair(deps, sessions, pair)
  if (!paired.ok) {
    rateLimit.fail(remote)
    return { frame: encodeWsFrame({ t: 'pair', id, ok: false, error: paired.error }) }
  }
  rateLimit.success(remote)
  return {
    frame: encodeWsFrame({ t: 'pair', id, ok: true, body: await sealValue(paired.payload, paired.key) }),
  }
}
