/**
 * S7 发现一键配对状态机（服务端内存态，不落盘）：
 * 确认码由目标设备（本服务端）本机生成并只保存在内存，经对端桌面确认弹层展示；
 * 新协议确认码为 12 位 Crockford Base32（约 60 bit 熵），请求端用户读取目标屏幕上的码后输入，
 * 暴露的只有 HMAC proof，确认码不明文上网。
 * 未允许前不签 token、不落 peer；同一请求并发/重放只能成功兑换一次；确认码不写日志/不返回状态接口。
 */
import { randomBytes, randomHex } from '../core/crypto'
import { PAIR_LAN_CODE_ALPHABET, PAIR_LAN_CODE_LENGTH } from '../core/pair-crypto'
import {
  createPairKeyPair,
  derivePairSecret,
  makePairProof,
  makePairServerProof,
  pairLanAuthKeyForCode,
  pairSessionKey,
  pairTranscript,
  verifyPairProof,
} from '../core/pair-crypto'

export const LAN_PAIR_TTL_MS = 10 * 60_000
export const LAN_PAIR_WAIT_TIMEOUT_MS = 60_000
const TERMINAL_TTL_MS = 60 * 60_000
const MAX_RECORDS = 128
const MAX_SEEN_IDS = 512

export type LanPairStatus = 'pending' | 'allowed' | 'completing' | 'rejected' | 'expired' | 'cancelled' | 'completed' | 'missing'
export type LanPairPlatform = 'desktop' | 'mobile'

export interface LanPairRequestInput {
  requestId: string
  /** 旧客户端字段：新协议忽略请求体里的确认码，由目标本机生成 */
  code?: string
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
  /** 目标本机生成的一次性确认码，只在目标桌面确认 UI 展示 */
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
  /** R1：authKey 绑定的应答方确认证明（HMAC(authKey, pair-lan-server-proof/v1/完整 transcript)）；不含 code/authKey。 */
  serverProof: string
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

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/

function isPlatform(value: unknown): value is LanPairPlatform {
  return value === 'desktop' || value === 'mobile'
}

/**
 * 12 字符 Crockford Base32（32 符号 → 每字符 5 bit，总 60 bit 熵）。
 * 256 可被 32 整除，randomBytes 每字节 & 31 为精确无偏映射（无拒绝采样偏差）；仅低 5 bit 被使用。
 */
function targetPairLanCode(): string {
  const bytes = randomBytes(PAIR_LAN_CODE_LENGTH)
  let code = ''
  for (let index = 0; index < PAIR_LAN_CODE_LENGTH; index += 1) {
    code += PAIR_LAN_CODE_ALPHABET[(bytes[index] ?? 0) & 31]
  }
  return code
}

function isTerminal(status: LanPairStatus): boolean {
  return status === 'completed' || status === 'rejected' || status === 'cancelled' || status === 'expired'
}

export class LanPairingStore {
  private readonly records = new Map<string, LanPairRecord>()
  /** request 在第一个 await 前的同步占位（requestId 去重 + 容量） */
  private readonly creating = new Set<string>()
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

  private clearSensitive(record: LanPairRecord): void {
    record.code = ''
    record.privateKey = null
  }

  private pruneTerminal(now: number): void {
    const terminal: Array<[string, LanPairRecord]> = []
    for (const [id, record] of this.records) {
      if (!isTerminal(record.status)) continue
      if (now - record.expiresAt > TERMINAL_TTL_MS) {
        this.records.delete(id)
        continue
      }
      terminal.push([id, record])
    }
    if (this.records.size > MAX_RECORDS) {
      terminal.sort((a, b) => a[1].createdAt - b[1].createdAt)
      let index = 0
      while (this.records.size > MAX_RECORDS && index < terminal.length) {
        this.records.delete(terminal[index]![0])
        index += 1
      }
    }
    while (this.seenIds.size > MAX_SEEN_IDS) {
      let removed = false
      for (const id of [...this.seenIds]) {
        if (this.seenIds.size <= MAX_SEEN_IDS) break
        if (this.records.has(id) || this.creating.has(id)) continue
        this.seenIds.delete(id)
        removed = true
      }
      if (!removed) break
    }
  }

  private expireAll(now: number): void {
    for (const record of this.records.values()) {
      // completing 的请求已有在飞 complete；过期/取消不得抢走或清掉其校验材料，由 complete 自行收尾
      if ((record.status === 'pending' || record.status === 'allowed') && now >= record.expiresAt) {
        record.status = 'expired'
        this.clearSensitive(record)
      }
    }
    this.pruneTerminal(now)
  }

  private stateError(status: Exclude<LanPairStatus, 'missing'>): string {
    switch (status) {
      case 'pending':
        return 'pair-not-approved'
      case 'allowed':
        return 'pair-request-used'
      case 'completing':
        return 'pair-request-busy'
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
      if (record.status === 'pending' || record.status === 'allowed' || record.status === 'completing') count += 1
    }
    return count
  }

  private rememberSeen(id: string): void {
    this.seenIds.add(id)
    this.pruneTerminal(this.nowFn())
  }

  async request(input: Partial<LanPairRequestInput>): Promise<LanPairRequestCreated | LanPairRequestFailed> {
    const now = this.nowFn()
    this.expireAll(now)
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    if (!ID_RE.test(requestId)) return { ok: false, error: 'bad-pair-request' }
    if (this.seenIds.has(requestId) || this.records.has(requestId) || this.creating.has(requestId)) {
      return { ok: false, error: 'duplicate-pair-request' }
    }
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
    if (this.activeUnresolved(now) + this.creating.size >= this.maxPending) return { ok: false, error: 'pair-busy' }
    // H1：在任何 await 前同步占住 requestId 与容量名额；失败在 finally 释放
    this.creating.add(requestId)
    try {
      let pairKey: Awaited<ReturnType<typeof createPairKeyPair>>
      try {
        pairKey = await createPairKeyPair()
      } catch {
        return { ok: false, error: 'pair-failed' }
      }
      const expiresAt = this.nowFn() + this.ttlMs
      const record: LanPairRecord = {
        id: requestId,
        // H2：确认码由目标本机生成，不来自请求体，也绝不进入响应/错误/日志
        code: targetPairLanCode(),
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
      this.rememberSeen(requestId)
      return {
        ok: true,
        requestId,
        serverPublicKey: record.publicKey,
        salt: record.salt,
        expiresAt,
      }
    } finally {
      this.creating.delete(requestId)
    }
  }

  /** 待对端用户确认的请求（仅目标桌面 UI 使用，含目标本机生成的一次性确认码；不写日志/诊断/持久化）。 */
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
    this.clearSensitive(record)
    this.pruneTerminal(now)
    return { ok: true }
  }

  cancel(id: string, now = this.nowFn()): { ok: boolean; error?: string } {
    this.expireAll(now)
    const record = this.records.get(id)
    if (!record) return { ok: false, error: 'pair-request-missing' }
    if (record.status === 'cancelled') return { ok: true }
    if (record.status === 'completing') return { ok: false, error: this.stateError(record.status) }
    if (record.status !== 'pending' && record.status !== 'allowed') {
      return { ok: false, error: this.stateError(record.status) }
    }
    record.status = 'cancelled'
    this.clearSensitive(record)
    this.pruneTerminal(now)
    return { ok: true }
  }

  status(id: string, now = this.nowFn()): LanPairStatusResult {
    this.expireAll(now)
    const record = this.records.get(id)
    if (!record) return { ok: false, error: 'pair-request-missing', status: 'missing' }
    return { ok: true, status: record.status, expiresAt: record.expiresAt }
  }

  /**
   * 仅目标用户已允许后，验证确认码（目标本机生成、请求端用户输入）作为 auth key 的 ECDH transcript HMAC 证明。
   * H1：进入第一个 await 前同步把状态从 allowed 置为 completing 占位；并发后来者 pair-request-busy；
   * 验证失败恢复 allowed（过期则 expired），成功 completed 清理敏感材料；同一请求最多成功一次。
   */
  async complete(id: string, proof: string, now = this.nowFn()): Promise<LanPairCompletion | { ok: false; error: string }> {
    this.expireAll(now)
    const record = this.records.get(id)
    if (!record) return { ok: false, error: 'pair-request-missing' }
    if (record.status === 'completing') return { ok: false, error: 'pair-request-busy' }
    if (record.status !== 'allowed') return { ok: false, error: this.stateError(record.status) }
    if (typeof proof !== 'string' || !proof || !record.privateKey) return { ok: false, error: 'pair-code-wrong' }
    record.status = 'completing'
    const snapshot = {
      code: record.code,
      privateKey: record.privateKey,
      publicKey: record.publicKey,
      salt: record.salt,
      clientPublicKey: record.clientPublicKey,
    }
    try {
      const authKey = await pairLanAuthKeyForCode(snapshot.code)
      const transcript = pairTranscript({
        pairId: record.id,
        salt: snapshot.salt,
        serverPublicKey: snapshot.publicKey,
        clientPublicKey: snapshot.clientPublicKey,
        authMode: 'code',
      })
      const expected = await makePairProof(authKey, transcript)
      if (!verifyPairProof(expected, proof)) {
        const after = this.nowFn()
        if (after >= record.expiresAt) {
          record.status = 'expired'
          this.clearSensitive(record)
          return { ok: false, error: 'pair-code-expired' }
        }
        record.status = 'allowed'
        return { ok: false, error: 'pair-code-wrong' }
      }
      const shared = await derivePairSecret(snapshot.privateKey, snapshot.clientPublicKey)
      const sessionKey = await pairSessionKey(shared, transcript)
      // R1：只有验证过客户端 proof（即目标码派生 authKey 正确）才生成应答方证明，客户端据此认证应答方校验过确认码
      const serverProof = await makePairServerProof(authKey, transcript)
      record.status = 'completed'
      this.clearSensitive(record)
      this.pruneTerminal(this.nowFn())
      return {
        ok: true,
        requestId: record.id,
        info: { deviceId: record.deviceId, deviceName: record.deviceName, platform: record.platform },
        sessionKey,
        serverProof,
      }
    } catch {
      if (record.status === 'completing') {
        if (this.nowFn() >= record.expiresAt) {
          record.status = 'expired'
          this.clearSensitive(record)
        } else {
          record.status = 'allowed'
        }
      }
      return { ok: false, error: 'pair-failed' }
    }
  }
}
