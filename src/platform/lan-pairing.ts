/**
 * S7 发现一键配对状态机（服务端内存态，不落盘）：
 * 请求端生成 6 位一次性确认码 + ECDH 密钥；先创建 pending，再由对端桌面用户点「允许」，
 * 请求端随后用确认码作 auth key 走现有 ECDH/HMAC 证明（pair-crypto）兑换 token。
 * 未允许前不签 token、不落 peer；确认码不写日志/不返回给非 UI 生成方以外的状态接口。
 */
import { randomHex } from '../core/crypto'
import {
  createPairKeyPair,
  derivePairSecret,
  makePairProof,
  pairAuthKeyForCode,
  pairSessionKey,
  pairTranscript,
  verifyPairProof,
} from '../core/pair-crypto'

export const LAN_PAIR_TTL_MS = 10 * 60_000
export const LAN_PAIR_WAIT_TIMEOUT_MS = 60_000

export type LanPairStatus = 'pending' | 'allowed' | 'rejected' | 'expired' | 'cancelled' | 'completed' | 'missing'
export type LanPairPlatform = 'desktop' | 'mobile'

export interface LanPairRequestInput {
  requestId: string
  code: string
  deviceId: string
  deviceName: string
  platform: LanPairPlatform
  publicKey: string
}

export interface LanPairRequestCreated {
  ok: true
  requestId: string
  serverPublicKey: string
  salt: string
  expiresAt: number
}

export interface LanPairRequestFailed {
  ok: false
  error: string
}

export interface LanPairPendingView {
  id: string
  deviceId: string
  deviceName: string
  platform: LanPairPlatform
  code: string
  createdAt: number
  expiresAt: number
}

export interface LanPairStatusResult {
  ok: boolean
  status?: LanPairStatus
  expiresAt?: number
  error?: string
}

export interface LanPairCompletion {
  ok: true
  info: { deviceId: string; deviceName: string; platform: LanPairPlatform }
  sessionKey: Uint8Array
  requestId: string
}

interface LanPairRecord {
  id: string
  code: string
  deviceId: string
  deviceName: string
  platform: LanPairPlatform
  clientPublicKey: string
  privateKey: CryptoKey | null
  publicKey: string
  salt: string
  status: Exclude<LanPairStatus, 'missing'>
  createdAt: number
  expiresAt: number
}

export interface LanPairingOptions {
  ownerDeviceId?: string | (() => string)
  hasPeer?: (deviceId: string) => boolean
  now?: () => number
  ttlMs?: number
  maxPending?: number
}

const CODE_RE = /^\d{6}$/
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/

function isPlatform(value: unknown): value is LanPairPlatform {
  return value === 'desktop' || value === 'mobile'
}

export class LanPairingStore {
  private readonly records = new Map<string, LanPairRecord>()
  private readonly seenIds = new Set<string>()
  private readonly ownerDeviceId?: string | (() => string)
  private readonly hasPeer?: (deviceId: string) => boolean
  private readonly nowFn: () => number
  private readonly ttlMs: number
  private readonly maxPending: number

  constructor(options: LanPairingOptions = {}) {
    this.ownerDeviceId = options.ownerDeviceId
    this.hasPeer = options.hasPeer
    this.nowFn = options.now ?? (() => Date.now())
    this.ttlMs = options.ttlMs ?? LAN_PAIR_TTL_MS
    this.maxPending = options.maxPending ?? 1
  }

  private owner(): string {
    const value = this.ownerDeviceId
    return typeof value === 'function' ? value() : value ?? ''
  }

  private expireAll(now: number): void {
    for (const record of this.records.values()) {
      if ((record.status === 'pending' || record.status === 'allowed') && now >= record.expiresAt) {
        record.status = 'expired'
        // 过期后清除敏感材料；确认码不可再用于允许/兑换
        record.code = ''
        record.privateKey = null
      }
    }
  }

  private stateError(status: Exclude<LanPairStatus, 'missing'>): string {
    switch (status) {
      case 'pending':
        return 'pair-not-approved'
      case 'allowed':
        return 'pair-request-used'
      case 'rejected':
        return 'pair-rejected'
      case 'cancelled':
        return 'pair-cancelled'
      case 'expired':
        return 'pair-code-expired'
      case 'completed':
        return 'pair-request-used'
    }
  }

  private activeUnresolved(now: number): number {
    this.expireAll(now)
    let count = 0
    for (const record of this.records.values()) {
      if (record.status === 'pending' || record.status === 'allowed') count += 1
    }
    return count
  }

  async request(input: Partial<LanPairRequestInput>): Promise<LanPairRequestCreated | LanPairRequestFailed> {
    const now = this.nowFn()
    this.expireAll(now)
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    if (!ID_RE.test(requestId)) return { ok: false, error: 'bad-pair-request' }
    if (this.seenIds.has(requestId)) return { ok: false, error: 'duplicate-pair-request' }
    if (typeof input.code !== 'string' || !CODE_RE.test(input.code)) return { ok: false, error: 'bad-pair-request' }
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : ''
    const deviceName = typeof input.deviceName === 'string' ? input.deviceName.trim() : ''
    if (!deviceId || deviceId.length > 128 || !deviceName || deviceName.length > 128) {
      return { ok: false, error: 'bad-pair-request' }
    }
    if (!isPlatform(input.platform)) return { ok: false, error: 'bad-pair-request' }
    if (typeof input.publicKey !== 'string' || !input.publicKey || input.publicKey.length > 512) {
      return { ok: false, error: 'bad-pair-request' }
    }
    if (deviceId === this.owner()) return { ok: false, error: 'pair-self' }
    if (this.hasPeer?.(deviceId)) return { ok: false, error: 'already-paired' }
    if (this.activeUnresolved(now) >= this.maxPending) return { ok: false, error: 'pair-busy' }
    let pairKey: Awaited<ReturnType<typeof createPairKeyPair>>
    try {
      pairKey = await createPairKeyPair()
    } catch {
      return { ok: false, error: 'pair-failed' }
    }
    const expiresAt = now + this.ttlMs
    const record: LanPairRecord = {
      id: requestId,
      code: input.code,
      deviceId,
      deviceName,
      platform: input.platform,
      clientPublicKey: input.publicKey,
      privateKey: pairKey.privateKey,
      publicKey: pairKey.publicKey,
      salt: randomHex(16),
      status: 'pending',
      createdAt: now,
      expiresAt,
    }
    this.records.set(requestId, record)
    this.seenIds.add(requestId)
    if (this.seenIds.size > 512) {
      const first = this.seenIds.values().next()
      if (!first.done) this.seenIds.delete(first.value)
    }
    return {
      ok: true,
      requestId,
      serverPublicKey: record.publicKey,
      salt: record.salt,
      expiresAt,
    }
  }

  /** 待对端用户确认的请求（仅桌面 UI 使用，含一次性确认码；不写日志/诊断/持久化）。 */
  listPending(now = this.nowFn()): LanPairPendingView[] {
    this.expireAll(now)
    return [...this.records.values()]
      .filter((record) => record.status === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((record) => ({
        id: record.id,
        deviceId: record.deviceId,
        deviceName: record.deviceName,
        platform: record.platform,
        code: record.code,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
      }))
  }

  allow(id: string, now = this.nowFn()): { ok: boolean; error?: string } {
    this.expireAll(now)
    const record = this.records.get(id)
    if (!record) return { ok: false, error: 'pair-request-missing' }
    if (record.status !== 'pending') return { ok: false, error: this.stateError(record.status) }
    record.status = 'allowed'
    return { ok: true }
  }

  reject(id: string, now = this.nowFn()): { ok: boolean; error?: string } {
    this.expireAll(now)
    const record = this.records.get(id)
    if (!record) return { ok: false, error: 'pair-request-missing' }
    if (record.status !== 'pending') return { ok: false, error: this.stateError(record.status) }
    record.status = 'rejected'
    record.code = ''
    record.privateKey = null
    return { ok: true }
  }

  cancel(id: string, now = this.nowFn()): { ok: boolean; error?: string } {
    this.expireAll(now)
    const record = this.records.get(id)
    if (!record) return { ok: false, error: 'pair-request-missing' }
    if (record.status === 'cancelled') return { ok: true }
    if (record.status !== 'pending' && record.status !== 'allowed') {
      return { ok: false, error: this.stateError(record.status) }
    }
    record.status = 'cancelled'
    record.code = ''
    record.privateKey = null
    return { ok: true }
  }

  status(id: string, now = this.nowFn()): LanPairStatusResult {
    this.expireAll(now)
    const record = this.records.get(id)
    if (!record) return { ok: false, error: 'pair-request-missing', status: 'missing' }
    return { ok: true, status: record.status, expiresAt: record.expiresAt }
  }

  /** 仅用户已允许后，验证确认码作为 auth key 的 ECDH transcript HMAC 证明；成功即一次性消费。 */
  async complete(id: string, proof: string, now = this.nowFn()): Promise<LanPairCompletion | { ok: false; error: string }> {
    this.expireAll(now)
    const record = this.records.get(id)
    if (!record) return { ok: false, error: 'pair-request-missing' }
    if (record.status !== 'allowed') return { ok: false, error: this.stateError(record.status) }
    if (typeof proof !== 'string' || !proof || !record.privateKey) return { ok: false, error: 'pair-code-wrong' }
    try {
      const authKey = await pairAuthKeyForCode(record.code)
      const transcript = pairTranscript({
        pairId: record.id,
        salt: record.salt,
        serverPublicKey: record.publicKey,
        clientPublicKey: record.clientPublicKey,
        authMode: 'code',
      })
      const expected = await makePairProof(authKey, transcript)
      if (!verifyPairProof(expected, proof)) return { ok: false, error: 'pair-code-wrong' }
      const shared = await derivePairSecret(record.privateKey, record.clientPublicKey)
      const sessionKey = await pairSessionKey(shared, transcript)
      record.status = 'completed'
      record.code = ''
      record.privateKey = null
      return {
        ok: true,
        requestId: record.id,
        info: { deviceId: record.deviceId, deviceName: record.deviceName, platform: record.platform },
        sessionKey,
      }
    } catch {
      return { ok: false, error: 'pair-failed' }
    }
  }
}
