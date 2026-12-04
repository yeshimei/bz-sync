/**
 * 配对协议 v2：先拿服务端临时 ECDH 公钥，再证明自己持有配对码/二维码秘密。
 * 服务端从不把 token 用六位码直接加密；六位码只参与 HMAC 证明。
 */
import { timingSafeEqual } from '../core/crypto'
import {
  derivePairSecret,
  makePairProof,
  pairAuthKeyForCode,
  pairAuthKeyForSecret,
  pairSessionKey,
  pairTranscript,
  verifyPairProof,
} from '../core/pair-crypto'
import type { PairHelloResponse, PairRequest, PairResponse } from '../core/protocol'
import type { ApiDeps, PairInfo } from './api'
import type { PairSession, PairSessionStore } from './pair-session'

export type PairHelloResult =
  | { ok: true; value: PairHelloResponse }
  | { ok: false; error: string }

export type PairFinishResult =
  | { ok: true; payload: PairResponse; key: Uint8Array }
  | { ok: false; error: string }

export async function beginPair(deps: ApiDeps, sessions: PairSessionStore): Promise<PairHelloResult> {
  const now = Date.now()
  const current = deps.getPairCode()
  if (!current.code || now > current.expiresAt) return { ok: false, error: 'pair-code-expired' }
  try {
    const session = await sessions.create(current, now)
    return {
      ok: true,
      value: {
        ok: true,
        protocol: 2,
        pairId: session.id,
        publicKey: session.publicKey,
        salt: session.salt,
        expiresAt: session.expiresAt,
        deviceId: deps.deviceId,
        deviceName: deps.deviceName(),
        platform: deps.platform,
      },
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'pair-session-failed' }
  }
}

export async function finishPair(
  deps: ApiDeps,
  sessions: PairSessionStore,
  req: PairRequest,
): Promise<PairFinishResult> {
  const session = sessions.take(String(req.pairId || ''))
  if (!session) return { ok: false, error: 'pair-session-expired' }
  if (Date.now() > session.expiresAt) return { ok: false, error: 'pair-code-expired' }
  const authMode = req.authMode === 'qr' ? 'qr' : 'code'
  if (authMode === 'qr' && !session.secret) return { ok: false, error: 'pair-secret-missing' }
  if (!req.publicKey || !req.proof) return { ok: false, error: 'pair-proof-missing' }

  let key: Uint8Array
  try {
    key = authMode === 'qr'
      ? await pairAuthKeyForSecret(session.secret!)
      : await pairAuthKeyForCode(session.code)
  } catch {
    return { ok: false, error: 'bad-pair-secret' }
  }

  const transcript = pairTranscript({
    pairId: session.id,
    salt: session.salt,
    serverPublicKey: session.publicKey,
    clientPublicKey: req.publicKey,
    authMode,
  })
  const expected = await makePairProof(key, transcript)
  if (!verifyPairProof(expected, String(req.proof))) return { ok: false, error: 'pair-code-wrong' }

  const info: PairInfo = {
    deviceId: String(req.deviceId || '').slice(0, 128),
    deviceName: String(req.deviceName || '').slice(0, 128),
    platform: req.platform === 'mobile' ? 'mobile' : 'desktop',
  }
  if (!info.deviceId) return { ok: false, error: 'pair-device-missing' }

  const shared = await derivePairSecret(session.privateKey, req.publicKey)
  const sessionKey = await pairSessionKey(shared, transcript)
  const paired = await deps.pair(info)
  const payload: PairResponse = {
    ok: true,
    token: paired.token,
    peerId: paired.peerId,
    deviceId: deps.deviceId,
    deviceName: deps.deviceName(),
    platform: deps.platform,
  }
  return { ok: true, payload, key: sessionKey }
}

export function verifySessionCode(session: PairSession, code: string): boolean {
  return timingSafeEqual(session.code, code)
}
