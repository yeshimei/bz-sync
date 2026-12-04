/** 一次配对握手的服务端状态：ECDH 私钥只活两分钟，且每个会话只能用一次。 */
import { randomHex } from '../core/crypto'
import { createPairKeyPair } from '../core/pair-crypto'

export interface PairCodeView {
  code: string
  expiresAt: number
  secret?: string
}

export interface PairSession {
  id: string
  privateKey: CryptoKey
  publicKey: string
  salt: string
  code: string
  secret?: string
  expiresAt: number
}

const SESSION_TTL_MS = 2 * 60_000
const MAX_SESSIONS = 64

export class PairSessionStore {
  private sessions = new Map<string, PairSession>()

  async create(current: PairCodeView, now = Date.now()): Promise<PairSession> {
    this.prune(now)
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions.values()].sort((a, b) => a.expiresAt - b.expiresAt)[0]
      if (oldest) this.sessions.delete(oldest.id)
    }
    const pair = await createPairKeyPair()
    const session: PairSession = {
      id: randomHex(16),
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      salt: randomHex(16),
      code: current.code,
      secret: current.secret,
      expiresAt: Math.min(now + SESSION_TTL_MS, current.expiresAt),
    }
    this.sessions.set(session.id, session)
    return session
  }

  take(id: string, now = Date.now()): PairSession | null {
    this.prune(now)
    const session = this.sessions.get(id)
    if (!session) return null
    this.sessions.delete(id)
    return now <= session.expiresAt ? session : null
  }

  prune(now = Date.now()): void {
    for (const [id, session] of this.sessions) {
      if (now > session.expiresAt) this.sessions.delete(id)
    }
  }

  size(): number {
    return this.sessions.size
  }
}
