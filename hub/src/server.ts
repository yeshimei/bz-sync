/**
 * Hub H1 HTTP 服务：`bz-hub/1` 的 healthz + 管理/入网接口（§6.2）。
 * 纯 Node 内置（node:http），零 npm 运行时依赖；TLS 由反代终结（H1 不做 TLS）。
 *
 * 响应统一 UTF-8 JSON：`{ok:true,...}` 或 `{ok:false,error:{code,message?,retryAfterSec?}}`。
 * 无 CORS 通配；`X-Content-Type-Options: nosniff`；错误不回显 token/secret/proof/路径/堆栈。
 * 日志只输出结构化字段（路由模板/状态/耗时/remote/vaultId 前 8/deviceId 前 8），不记 body/query/header。
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { hubEnrollProof } from '../../src/core/hub-crypto'
import {
  HUB_MAX_ENVELOPE_BYTES,
  HUB_PROTOCOL,
  isHubBlobId,
  isHubInviteId,
  isHubVaultId,
  type HubErrorCode,
} from '../../src/core/hub-protocol'
import type { Platform } from '../../src/core/types'
import {
  FixedWindowRateLimiter,
  generateToken,
  hashToken,
  isPlatform,
  isReservedKey,
  isValidDeviceId,
  sha256Hex,
  timingSafeUtf8Equal,
} from './auth'
import { HubCommitError, applyHubCommit } from './commit'
import {
  DEFAULT_INVITE_TTL_SEC,
  HUB_CHUNK_BYTES,
  HubStore,
  HubStoreError,
  INVITE_SWEEP_INTERVAL_MS,
  MAX_INVITE_TTL_SEC,
  blobFilePath,
  isHubUploadId,
  purgeInviteSecrets,
  type DeviceRecord,
  type HubStoreOptions,
  type StorageSweepSummary,
  type VaultRecord,
} from './store'
import { HUB_MIN_CLIENT, HUB_SERVER_VERSION } from './version'

export interface HubLoggerEntry {
  at: number
  level: 'info' | 'error'
  method: string
  /** 路由模板（不含真实 id/query）或 '<unmatched>' */
  route: string
  status: number
  ms: number
  remote?: string
  /** 仅前 8 位 */
  vaultId?: string
  /** 仅前 8 位 */
  deviceId?: string
}

export type HubLogger = (entry: HubLoggerEntry) => void

export interface HubServerOptions {
  dataDir: string
  host?: string
  port?: number
  adminToken?: string
  defaultQuotaBytes?: number
  trustProxy?: boolean
  /** JSON 请求体上限，默认 256 KiB */
  maxBodyBytes?: number
  now?: () => number
  logger?: HubLogger
  inviteRateLimit?: { limit: number; windowMs: number }
  enrollRateLimit?: { limit: number; windowMs: number }
  /** H2：每设备上传字节限速（默认 100 MiB / 60s，固定窗口） */
  uploadRateLimit?: { bytes: number; windowMs: number }
  /** H3：POST /bz/v1/commit 的请求体上限（默认 8 MiB；其他 JSON 路由仍为 maxBodyBytes=256 KiB） */
  maxCommitBodyBytes?: number
  sweepIntervalMs?: number
}

export interface HubServer {
  readonly baseUrl: string
  readonly host: string
  readonly port: number
  readonly store: HubStore
  readonly server: Server
  sweepExpiredSecrets(): Promise<number>
  /** H2：清理过期上传会话 + GC 可删 blob；返回计数（不含路径/内容） */
  sweepStorage(): Promise<StorageSweepSummary>
  close(): Promise<void>
}

export const DEFAULT_MAX_BODY_BYTES = 256 * 1024
/** H3：commit（最多 10000 ops、每 metaC ≤16KiB）单独的 body 上限；不放开 H1 的 256KiB 通用限制。 */
export const DEFAULT_MAX_COMMIT_BODY_BYTES = 8 * 1024 * 1024
export const DEFAULT_INVITE_RATE_LIMIT = { limit: 5, windowMs: 60_000 }
export const DEFAULT_ENROLL_RATE_LIMIT = { limit: 10, windowMs: 60_000 }
export const DEFAULT_UPLOAD_RATE_LIMIT = { bytes: 100 * 1024 * 1024, windowMs: 60_000 }

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: HubErrorCode,
    message?: string,
    readonly retryAfterSec?: number,
    /** 额外结构化字段，合并进 error 对象（如 offset-mismatch 的 `offset`） */
    readonly details?: Record<string, unknown>,
    /** 额外顶层字段（如 stale 的 `conflicts`，H0 HubErrorBody 顶层） */
    readonly topDetails?: Record<string, unknown>,
  ) {
    super(message ?? code)
    this.name = 'HttpError'
  }
}

interface HandlerResult {
  status: number
  body?: unknown
  vaultId?: string
  deviceId?: string
  /** H2：原始二进制/自定义响应（GET/HEAD blob、HEAD upload 等）；给出时不经 sendJson。 */
  binary?: Uint8Array
  headers?: Record<string, string | undefined>
}

type Handler = (ctx: {
  req: IncomingMessage
  params: Record<string, string>
}) => Promise<HandlerResult>

interface RouteDef {
  method: string
  template: string
  pattern: RegExp
  keys: string[]
  handler: Handler
}

function pathPattern(parts: string[]): { pattern: RegExp; keys: string[] } {
  const keys: string[] = []
  let source = ''
  for (const part of parts) {
    source += '/'
    if (part.startsWith(':')) {
      keys.push(part.slice(1))
      source += '([^/]+)'
    } else {
      source += part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return { pattern: new RegExp(`^${source || '/'}$`), keys }
}

function route(method: string, template: string, parts: string[], handler: Handler): RouteDef {
  return { method, template, ...pathPattern(parts), handler }
}

/** 从 Authorization: Bearer <token> 取 token（不记 header）。 */
function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(header.trim())
  return match?.[1]
}

function errorBody(err: HttpError): unknown {
  const error: Record<string, unknown> & { code: HubErrorCode; message?: string; retryAfterSec?: number } = {
    code: err.code,
  }
  // 只有固定静态文案才会出现在这里（绝不回显请求体/令牌/路径值）。
  if (err.message && err.message !== err.code) error.message = err.message
  if (err.retryAfterSec !== undefined) error.retryAfterSec = err.retryAfterSec
  if (err.details) Object.assign(error, err.details)
  const body: Record<string, unknown> = { ok: false, error }
  if (err.topDetails) Object.assign(body, err.topDetails)
  return body
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  if (extraHeaders) for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value)
  res.end(JSON.stringify(body))
}

function sendBinary(
  res: ServerResponse,
  status: number,
  bytes: Uint8Array,
  headers: Record<string, string | undefined> = {},
): void {
  if (res.headersSent) return
  res.statusCode = status
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) res.setHeader(name, value)
  }
  res.end(bytes)
}

/** 读取 JSON 对象体：content-type 必须 application/json；体积上限；空/畸形/非对象 → 400；超限 → 413。 */
async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const contentType = req.headers['content-type']
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType.trim())) {
    throw new HttpError(400, 'bad-request', 'content-type must be application/json')
  }
  const chunks: Buffer[] = []
  let total = 0
  let tooLarge = false
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.length
    if (total > maxBytes) {
      tooLarge = true
      chunks.length = 0
    } else if (!tooLarge) {
      chunks.push(buf)
    }
  }
  if (tooLarge) throw new HttpError(413, 'too-large', 'request body is too large')
  if (total === 0) throw new HttpError(400, 'bad-request', 'request body is required')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'bad-request', 'invalid JSON body')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'bad-request', 'JSON body must be an object')
  }
  return parsed as Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** PATCH upload 用的原始字节体：不做 JSON 解析；超过 maxBytes 读完丢弃后抛 413。 */
async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  let total = 0
  let tooLarge = false
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.length
    if (total > maxBytes) {
      tooLarge = true
      chunks.length = 0
    } else if (!tooLarge) {
      chunks.push(buf)
    }
  }
  if (tooLarge) throw new HttpError(413, 'too-large', 'request body is too large')
  return new Uint8Array(Buffer.concat(chunks))
}

/** 固定窗口字节限速（上传字节）：used + bytes > limit 时拒绝，不消耗。 */
class FixedWindowByteLimiter {
  private readonly buckets = new Map<string, { windowStart: number; used: number }>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  consume(key: string, now: number, bytes: number): { allowed: boolean; retryAfterSec: number } {
    const bucket = this.buckets.get(key)
    if (!bucket || now < bucket.windowStart || now >= bucket.windowStart + this.windowMs) {
      if (bytes > this.limit) {
        this.buckets.set(key, { windowStart: now, used: 0 })
        return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(this.windowMs / 1000)) }
      }
      this.buckets.set(key, { windowStart: now, used: bytes })
      return { allowed: true, retryAfterSec: 0 }
    }
    if (bucket.used + bytes > this.limit) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((bucket.windowStart + this.windowMs - now) / 1000),
      )
      return { allowed: false, retryAfterSec }
    }
    bucket.used += bytes
    return { allowed: true, retryAfterSec: 0 }
  }

  /** 周期清理已过窗口的上传字节桶（与 invite/enroll 限速器同 timer）。 */
  prune(now: number): number {
    let removed = 0
    for (const [key, bucket] of this.buckets) {
      if (now >= bucket.windowStart + this.windowMs) {
        this.buckets.delete(key)
        removed += 1
      }
    }
    return removed
  }
}

function assertVaultId(vaultId: unknown): asserts vaultId is string {
  if (typeof vaultId !== 'string' || !isHubVaultId(vaultId)) {
    throw new HttpError(400, 'bad-request', 'invalid vaultId')
  }
}

function assertBlobIdParam(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !isHubBlobId(value)) {
    throw new HttpError(400, 'bad-request', 'invalid blobId')
  }
}

function assertUploadIdParam(value: unknown): asserts value is string {
  if (!isHubUploadId(value)) throw new HttpError(400, 'bad-request', 'invalid uploadId')
}

/** 解析并校验单段 Range（`bytes=a-b` / `bytes=a-` / `bytes=-n`）；越界/不可解析/多段返回 null。
 * 返回的 end 已保证 < size；`bytes=a-b` 中 b>=size 之类按任务口径算越界（416）。 */
function parseSingleRange(
  header: string,
  size: number,
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, startRaw, endRaw] = match
  if (startRaw === '' && endRaw === '') return null
  if (size === 0) return null
  if (startRaw === '') {
    const suffix = Number(endRaw)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    const start = Math.max(0, size - suffix)
    return { start, end: size - 1 }
  }
  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return null
  if (endRaw === '') return { start, end: size - 1 }
  const end = Number(endRaw)
  if (!Number.isSafeInteger(end) || end < start || end >= size) return null
  return { start, end }
}

function assertDeviceInput(body: Record<string, unknown>): { deviceId: string; platform: Platform } {
  const { deviceId, platform } = body
  if (!isValidDeviceId(deviceId) || !isPlatform(platform)) {
    throw new HttpError(400, 'bad-request', 'invalid deviceId or platform')
  }
  return { deviceId, platform }
}

function newDeviceRecord(
  deviceId: string,
  platform: Platform,
  tokenHash: string,
  now: number,
): DeviceRecord {
  return { deviceId, tokenHash, platform, createdAt: now, lastSeenAt: now, cursor: 0 }
}

export async function startHubServer(options: HubServerOptions): Promise<HubServer> {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const now = options.now ?? (() => Date.now())
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const maxCommitBodyBytes = options.maxCommitBodyBytes ?? DEFAULT_MAX_COMMIT_BODY_BYTES
  const logger = options.logger ?? (() => undefined)
  const trustProxy = options.trustProxy === true
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new Error('bad-max-body-bytes')
  }
  if (!Number.isSafeInteger(maxCommitBodyBytes) || maxCommitBodyBytes < 1) {
    // NaN/Infinity/负数/0/小数都会让 body 上限比较失效或误拒；与 maxBodyBytes 同一口径 fail-fast。
    throw new Error('bad-max-commit-body-bytes')
  }

  const storeOptions: HubStoreOptions = {
    dataDir: options.dataDir,
    adminToken: options.adminToken,
    defaultQuotaBytes: options.defaultQuotaBytes,
    now,
  }
  const store = await HubStore.open(storeOptions)
  const inviteLimiter = new FixedWindowRateLimiter(
    options.inviteRateLimit?.limit ?? DEFAULT_INVITE_RATE_LIMIT.limit,
    options.inviteRateLimit?.windowMs ?? DEFAULT_INVITE_RATE_LIMIT.windowMs,
  )
  const enrollLimiter = new FixedWindowRateLimiter(
    options.enrollRateLimit?.limit ?? DEFAULT_ENROLL_RATE_LIMIT.limit,
    options.enrollRateLimit?.windowMs ?? DEFAULT_ENROLL_RATE_LIMIT.windowMs,
  )
  const uploadLimiter = new FixedWindowByteLimiter(
    options.uploadRateLimit?.bytes ?? DEFAULT_UPLOAD_RATE_LIMIT.bytes,
    options.uploadRateLimit?.windowMs ?? DEFAULT_UPLOAD_RATE_LIMIT.windowMs,
  )

  // 仅当 trustProxy=true 且前面的可信反代**覆盖/清洗** X-Forwarded-For（不是追加）并只让回环/受信内网访问 hub 时才可用；
  // 取最左跳用于 remote 日志与 enroll IP 限速；绝不用于鉴权（鉴权只用 Bearer token）。
  const remoteOf = (req: IncomingMessage): string | undefined => {
    if (trustProxy) {
      const forwarded = req.headers['x-forwarded-for']
      const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim()
      if (first) return first
    }
    return req.socket.remoteAddress ?? undefined
  }

  // ----- handlers ---------------------------------------------------------
  const healthz: Handler = async () => ({
    status: 200,
    body: {
      ok: true,
      version: HUB_SERVER_VERSION,
      protocol: HUB_PROTOCOL,
      minClient: HUB_MIN_CLIENT,
    },
  })

  const createVaultHandler: Handler = async ({ req }) => {
    const token = bearerToken(req)
    if (!token || !store.verifyAdminToken(token)) throw new HttpError(401, 'unauthorized')
    const body = await readJsonBody(req, maxBodyBytes)
    assertVaultId(body.vaultId)
    if (!isRecord(body.device)) throw new HttpError(400, 'bad-request', 'invalid device')
    const { deviceId, platform } = assertDeviceInput(body.device)
    const deviceToken = generateToken()
    const created = now()
    const vault: VaultRecord = {
      vaultId: body.vaultId,
      createdAt: created,
      seq: 0,
      tombstoneFloor: 0,
      quotaBytes: store.defaultQuotaBytes,
      status: 'active',
      devices: {
        [deviceId]: newDeviceRecord(deviceId, platform, hashToken(deviceToken), created),
      },
      invites: {},
    }
    try {
      await store.createVault(vault)
    } catch (err) {
      if (err instanceof HubStoreError && err.code === 'vault-exists') {
        throw new HttpError(409, 'vault-exists')
      }
      throw err
    }
    return {
      status: 201,
      body: { ok: true, vaultId: vault.vaultId, seq: 0, deviceToken },
      vaultId: vault.vaultId,
      deviceId,
    }
  }

  const requireAdmin = (req: IncomingMessage): void => {
    const token = bearerToken(req)
    if (!token || !store.verifyAdminToken(token)) throw new HttpError(401, 'unauthorized')
  }

  const registerDeviceHandler: Handler = async ({ req, params }) => {
    requireAdmin(req)
    const vaultId = params.vaultId ?? ''
    assertVaultId(vaultId)
    const body = await readJsonBody(req, maxBodyBytes)
    const { deviceId, platform } = assertDeviceInput(body)
    const deviceToken = generateToken()
    const tokenHash = hashToken(deviceToken)
    const at = now()
    await store.mutateVault(vaultId, (draft) => {
      purgeInviteSecrets(draft, at)
      // own-property 防御（不只靠 isValidDeviceId 拒绝保留键）：继承属性不能当设备记录。
      const existing = Object.hasOwn(draft.devices, deviceId) ? draft.devices[deviceId] : undefined
      if (existing) {
        // 管理员强制再入网/恢复：旧 token 立即作废，清吊销，cursor 归零（保守的 GC 语义）。
        existing.tokenHash = tokenHash
        existing.platform = platform
        delete existing.revokedAt
        existing.cursor = 0
        existing.lastSeenAt = at
      } else {
        draft.devices[deviceId] = newDeviceRecord(deviceId, platform, tokenHash, at)
      }
    })
    return { status: 200, body: { ok: true, deviceToken }, vaultId, deviceId }
  }

  const revokeDeviceHandler: Handler = async ({ req, params }) => {
    requireAdmin(req)
    const vaultId = params.vaultId ?? ''
    const deviceId = params.deviceId ?? ''
    assertVaultId(vaultId)
    if (!isValidDeviceId(deviceId)) {
      // 保留键名按「设备不存在」处理（404），不写入任何对象、不触发 200；其余非法格式仍 400。
      if (isReservedKey(deviceId) || deviceId === '.' || deviceId === '..') {
        throw new HttpError(404, 'not-found', 'device not found')
      }
      throw new HttpError(400, 'bad-request', 'invalid deviceId')
    }
    const at = now()
    await store.mutateVault(vaultId, (draft) => {
      purgeInviteSecrets(draft, at)
      const device = Object.hasOwn(draft.devices, deviceId) ? draft.devices[deviceId] : undefined
      if (!device) throw new HttpError(404, 'not-found', 'device not found')
      // 幂等：已吊销保留原 revokedAt。
      if (device.revokedAt === undefined) device.revokedAt = at
    })
    return { status: 200, body: { ok: true }, vaultId, deviceId }
  }

  const vaultStatusHandler: Handler = async ({ req, params }) => {
    requireAdmin(req)
    const vaultId = params.vaultId ?? ''
    assertVaultId(vaultId)
    const at = now()
    const snapshot = await store.mutateVault(vaultId, (draft) => {
      purgeInviteSecrets(draft, at)
      return structuredClone(draft)
    })
    const devices = Object.values(snapshot.devices)
      .sort((a, b) => a.createdAt - b.createdAt || a.deviceId.localeCompare(b.deviceId))
      .map((d) => ({
        deviceId: d.deviceId,
        cursor: d.cursor,
        lastSeenAt: d.lastSeenAt,
        revoked: d.revokedAt !== undefined,
      }))
    return {
      status: 200,
      body: {
        ok: true,
        seq: snapshot.seq,
        devices,
        // H2：已完成 blob 的实际字节数（不含进行中上传的声明预留；预留只在配额准入时计入）。
        bytes: Object.values(snapshot.blobs ?? {}).reduce((sum, blob) => sum + blob.ctSize, 0),
        quota: snapshot.quotaBytes,
      },
      vaultId,
    }
  }

  /**
   * 设备鉴权 + 邀请创建尝试计数（认证成功后每次尝试都计数，含后续 400 的坏 body）。
   * 调用后 lastSeenAt 已更新；真正创建 invite 时仍会在锁内再次确认设备未被吊销。
   */
  const consumeInviteAttempt = async (
    req: IncomingMessage,
  ): Promise<{ vaultId: string; deviceId: string; tokenHash: string }> => {
    const token = bearerToken(req)
    if (!token) throw new HttpError(401, 'unauthorized')
    const tokenHash = hashToken(token)
    const vaultIdHint = store.findVaultIdByTokenHash(tokenHash)
    if (!vaultIdHint) throw new HttpError(401, 'unauthorized')
    const at = now()
    try {
      return await store.mutateVault(vaultIdHint, (draft) => {
        purgeInviteSecrets(draft, at)
        let device: DeviceRecord | undefined
        for (const d of Object.values(draft.devices)) {
          if (d.tokenHash === tokenHash) {
            device = d
            break
          }
        }
        if (!device) throw new HttpError(401, 'unauthorized')
        if (device.revokedAt !== undefined) throw new HttpError(401, 'device-revoked')
        const allowed = inviteLimiter.consume(`${vaultIdHint}:${device.deviceId}`, at)
        if (!allowed.allowed) {
          throw new HttpError(429, 'rate-limited', 'too many invite requests', allowed.retryAfterSec)
        }
        device.lastSeenAt = at
        return { vaultId: vaultIdHint, deviceId: device.deviceId, tokenHash }
      })
    } catch (err) {
      if (err instanceof HubStoreError && err.code === 'vault-not-found') {
        throw new HttpError(401, 'unauthorized')
      }
      throw err
    }
  }

  const createInviteHandler: Handler = async ({ req }) => {
    // 先认证+计数，再读 body：坏 body 的 400 也计入每设备 5 次/分的创建尝试。
    const attempt = await consumeInviteAttempt(req)
    const body = await readJsonBody(req, maxBodyBytes)
    let ttlSec = DEFAULT_INVITE_TTL_SEC
    if (body.ttlSec !== undefined) {
      if (
        typeof body.ttlSec !== 'number' ||
        !Number.isSafeInteger(body.ttlSec) ||
        body.ttlSec < 1 ||
        body.ttlSec > MAX_INVITE_TTL_SEC
      ) {
        throw new HttpError(400, 'bad-request', 'ttlSec must be an integer between 1 and 3600')
      }
      ttlSec = body.ttlSec
    }
    if (body.maxUses !== undefined && body.maxUses !== 1) {
      throw new HttpError(400, 'bad-request', 'maxUses must be 1')
    }
    let inviteId = randomBytes(16).toString('base64url')
    const secret = generateToken()
    const at = now()
    const expiresAt = at + ttlSec * 1000
    await store.mutateVault(attempt.vaultId, (draft) => {
      purgeInviteSecrets(draft, at)
      const device = Object.values(draft.devices).find((d) => d.tokenHash === attempt.tokenHash)
      if (!device) throw new HttpError(401, 'unauthorized')
      if (device.revokedAt !== undefined) throw new HttpError(401, 'device-revoked')
      while (Object.hasOwn(draft.invites, inviteId)) inviteId = randomBytes(16).toString('base64url')
      draft.invites[inviteId] = {
        inviteId,
        secret,
        secretHash: sha256Hex(secret),
        createdBy: device.deviceId,
        createdAt: at,
        expiresAt,
        maxUses: 1,
      }
      device.lastSeenAt = at
    })
    return {
      status: 201,
      body: { ok: true, inviteId, secret, expiresAt },
      vaultId: attempt.vaultId,
      deviceId: attempt.deviceId,
    }
  }

  const enrollHandler: Handler = async ({ req }) => {
    // IP 限速最先做：所有入网尝试（含畸形 body / 错 proof）都计数。
    const ip = remoteOf(req) ?? 'unknown'
    const limited = enrollLimiter.consume(ip, now())
    if (!limited.allowed) {
      throw new HttpError(429, 'rate-limited', 'too many enrollment attempts', limited.retryAfterSec)
    }
    const body = await readJsonBody(req, maxBodyBytes)
    const { vaultId, inviteId, deviceId, platform, proof } = body
    if (typeof vaultId !== 'string' || !isHubVaultId(vaultId)) {
      throw new HttpError(400, 'bad-request', 'invalid vaultId')
    }
    if (typeof inviteId !== 'string' || !isHubInviteId(inviteId) || isReservedKey(inviteId)) {
      throw new HttpError(400, 'bad-request', 'invalid inviteId')
    }
    if (!isValidDeviceId(deviceId) || !isPlatform(platform)) {
      throw new HttpError(400, 'bad-request', 'invalid deviceId or platform')
    }
    if (typeof proof !== 'string') {
      throw new HttpError(400, 'bad-request', 'invalid proof')
    }
    const at = now()
    type EnrollOutcome =
      | { kind: 'ok'; token: string }
      | { kind: 'error'; status: number; code: HubErrorCode }
    let outcome: EnrollOutcome
    try {
      outcome = await store.mutateVault(vaultId, async (draft): Promise<EnrollOutcome> => {
        purgeInviteSecrets(draft, at)
        // own-property：绝不把 Object.prototype 的继承属性当成邀请记录。
        const invite = Object.hasOwn(draft.invites, inviteId) ? draft.invites[inviteId] : undefined
        // 不存在 invite / 错 vault → 统一 invite-invalid，避免 vault/invite 枚举 oracle。
        if (!invite) return { kind: 'error', status: 403, code: 'invite-invalid' }
        if (invite.usedAt !== undefined) return { kind: 'error', status: 403, code: 'invite-used' }
        if (at >= invite.expiresAt) return { kind: 'error', status: 403, code: 'invite-expired' }
        if (invite.secret === undefined) return { kind: 'error', status: 403, code: 'invite-invalid' }
        if (!/^[A-Za-z0-9_-]{43}$/.test(proof)) {
          return { kind: 'error', status: 403, code: 'invite-invalid' }
        }
        // 期望值用 H0 hubEnrollProof（HMAC key = 存储的原始 inviteSecret 32B）重新计算，并恒定时间比较。
        const expected = await hubEnrollProof(invite.secret, vaultId, inviteId, deviceId)
        if (!timingSafeUtf8Equal(expected, proof)) {
          return { kind: 'error', status: 403, code: 'invite-invalid' }
        }
        // 只有出示正确证明后才透露 device 已存在（避免无证明枚举设备 id）。
        if (Object.hasOwn(draft.devices, deviceId)) return { kind: 'error', status: 409, code: 'device-exists' }
        const deviceToken = generateToken()
        invite.usedAt = at
        invite.usedBy = deviceId
        delete invite.secret
        draft.devices[deviceId] = newDeviceRecord(
          deviceId,
          platform,
          hashToken(deviceToken),
          at,
        )
        return { kind: 'ok', token: deviceToken }
      })
    } catch (err) {
      if (err instanceof HubStoreError && err.code === 'vault-not-found') {
        throw new HttpError(403, 'invite-invalid')
      }
      throw err
    }
    if (outcome.kind === 'error') throw new HttpError(outcome.status, outcome.code)
    return {
      status: 201,
      body: { ok: true, deviceId, token: outcome.token },
      vaultId,
      deviceId,
    }
  }

  /** 设备 Bearer 鉴权（blob 路由）：token 只作用于其所属 vault；吊销/错 token 与 H1 一致。 */
  const authenticateBlobDevice = (
    req: IncomingMessage,
  ): { vaultId: string; deviceId: string; tokenHash: string } => {
    const token = bearerToken(req)
    if (!token) throw new HttpError(401, 'unauthorized')
    const tokenHash = hashToken(token)
    const vaultId = store.findVaultIdByTokenHash(tokenHash)
    if (!vaultId) throw new HttpError(401, 'unauthorized')
    const vault = store.getVault(vaultId)
    let device: DeviceRecord | undefined
    if (vault) {
      for (const d of Object.values(vault.devices)) {
        if (d.tokenHash === tokenHash) {
          device = d
          break
        }
      }
    }
    if (!device) throw new HttpError(401, 'unauthorized')
    if (device.revokedAt !== undefined) throw new HttpError(401, 'device-revoked')
    return { vaultId, deviceId: device.deviceId, tokenHash }
  }

  const blobHeadHandler: Handler = async ({ req, params }) => {
    const auth = authenticateBlobDevice(req)
    const blobId = params.blobId ?? ''
    assertBlobIdParam(blobId)
    const stat = await store.statBlob(auth.vaultId, blobId)
    if (!stat) {
      return {
        status: 404,
        binary: new Uint8Array(0),
        headers: { 'content-type': 'application/json; charset=utf-8' },
        vaultId: auth.vaultId,
        deviceId: auth.deviceId,
      }
    }
    return {
      status: 200,
      binary: new Uint8Array(0),
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(stat.size),
        'accept-ranges': 'bytes',
      },
      vaultId: auth.vaultId,
      deviceId: auth.deviceId,
    }
  }

  const blobGetHandler: Handler = async ({ req, params }) => {
    const auth = authenticateBlobDevice(req)
    const blobId = params.blobId ?? ''
    assertBlobIdParam(blobId)
    const stat = await store.statBlob(auth.vaultId, blobId)
    if (!stat) {
      // GET 用 JSON 404 blob-missing（HEAD 无可读 body，只回 404）。
      const body = JSON.stringify({
        ok: false,
        error: { code: 'blob-missing', message: 'blob not found' },
      })
      return {
        status: 404,
        binary: new TextEncoder().encode(body),
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(new TextEncoder().encode(body).length),
        },
        vaultId: auth.vaultId,
        deviceId: auth.deviceId,
      }
    }
    const file = blobFilePath(store.dataDir, auth.vaultId, blobId)
    const bytes = await readFile(file)
    if (bytes.length !== stat.size) throw new HttpError(500, 'internal-error')
    const base = { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' }
    const rangeHeader = req.headers.range
    if (rangeHeader === undefined) {
      return {
        status: 200,
        binary: bytes,
        headers: { ...base, 'content-length': String(bytes.length) },
        vaultId: auth.vaultId,
        deviceId: auth.deviceId,
      }
    }
    const rangeText = Array.isArray(rangeHeader) ? rangeHeader.join(',') : rangeHeader
    const parsed = parseSingleRange(rangeText, stat.size)
    if (!parsed) {
      const body = new TextEncoder().encode(
        JSON.stringify({ ok: false, error: { code: 'bad-request', message: 'range not satisfiable' } }),
      )
      return {
        status: 416,
        binary: body,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(body.length),
          'content-range': `bytes */${stat.size}`,
          'accept-ranges': 'bytes',
        },
        vaultId: auth.vaultId,
        deviceId: auth.deviceId,
      }
    }
    const slice = bytes.subarray(parsed.start, parsed.end + 1)
    return {
      status: 206,
      binary: slice,
      headers: {
        ...base,
        'content-length': String(slice.length),
        'content-range': `bytes ${parsed.start}-${parsed.end}/${stat.size}`,
      },
      vaultId: auth.vaultId,
      deviceId: auth.deviceId,
    }
  }

  const uploadBeginHandler: Handler = async ({ req, params }) => {
    const auth = authenticateBlobDevice(req)
    const blobId = params.blobId ?? ''
    assertBlobIdParam(blobId)
    const body = await readJsonBody(req, maxBodyBytes)
    const size = body.size
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new HttpError(400, 'bad-request', 'size must be a non-negative integer')
    }
    if (size > HUB_MAX_ENVELOPE_BYTES) {
      throw new HttpError(413, 'too-large', 'blob is too large')
    }
    const result = await store.beginUpload(auth.vaultId, auth.deviceId, blobId, size, now())
    if (result.kind === 'exists') {
      return {
        status: 200,
        body: { ok: true, exists: true, blobId },
        vaultId: auth.vaultId,
        deviceId: auth.deviceId,
      }
    }
    if (result.kind === 'size-mismatch') {
      throw new HttpError(409, 'size-mismatch', 'an active upload exists with a different size')
    }
    if (result.kind === 'quota-exceeded') {
      throw new HttpError(413, 'quota-exceeded', 'vault quota exceeded')
    }
    return {
      status: 201,
      body: {
        ok: true,
        uploadId: result.session.uploadId,
        offset: result.offset,
        chunkSize: result.session.chunkSize,
      },
      vaultId: auth.vaultId,
      deviceId: auth.deviceId,
    }
  }

  const uploadHeadHandler: Handler = async ({ req, params }) => {
    const auth = authenticateBlobDevice(req)
    const blobId = params.blobId ?? ''
    assertBlobIdParam(blobId)
    const uploadId = params.uploadId ?? ''
    assertUploadIdParam(uploadId)
    const info = await store.inspectUpload(auth.vaultId, auth.deviceId, uploadId, blobId, now())
    if (!info) {
      return {
        status: 404,
        binary: new Uint8Array(0),
        headers: { 'content-type': 'application/json; charset=utf-8' },
        vaultId: auth.vaultId,
        deviceId: auth.deviceId,
      }
    }
    // HEAD 没有 body：offset/size 通过响应头返回（客户端消费 Upload-Offset / Upload-Size）。
    return {
      status: 200,
      binary: new Uint8Array(0),
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'upload-offset': String(info.offset),
        'upload-size': String(info.size),
      },
      vaultId: auth.vaultId,
      deviceId: auth.deviceId,
    }
  }

  const uploadPatchHandler: Handler = async ({ req, params }) => {
    const auth = authenticateBlobDevice(req)
    const blobId = params.blobId ?? ''
    assertBlobIdParam(blobId)
    const uploadId = params.uploadId ?? ''
    assertUploadIdParam(uploadId)
    const offsetHeader = req.headers['upload-offset']
    if (typeof offsetHeader !== 'string' || !/^\d+$/.test(offsetHeader.trim())) {
      throw new HttpError(400, 'bad-request', 'invalid Upload-Offset header')
    }
    const offset = Number(offsetHeader.trim())
    if (!Number.isSafeInteger(offset)) {
      throw new HttpError(400, 'bad-request', 'invalid Upload-Offset header')
    }
    let complete = false
    const completeHeader = req.headers['upload-complete']
    if (completeHeader !== undefined) {
      const value = Array.isArray(completeHeader) ? completeHeader[0] : completeHeader
      if (value === '1') complete = true
      else if (value === '0') complete = false
      else throw new HttpError(400, 'bad-request', 'invalid Upload-Complete header')
    }
    const contentType = req.headers['content-type']
    if (
      typeof contentType !== 'string' ||
      !/^application\/octet-stream(?:\s*;|$)/i.test(contentType.trim())
    ) {
      throw new HttpError(400, 'bad-request', 'content-type must be application/octet-stream')
    }
    const data = await readRawBody(req, HUB_CHUNK_BYTES)
    const rate = uploadLimiter.consume(`${auth.vaultId}:${auth.deviceId}`, now(), data.length)
    if (!rate.allowed) {
      throw new HttpError(429, 'rate-limited', 'upload rate limit exceeded', rate.retryAfterSec)
    }
    const result = await store.appendUploadChunk({
      vaultId: auth.vaultId,
      deviceId: auth.deviceId,
      uploadId,
      blobId,
      offset,
      data,
      complete,
      now: now(),
    })
    switch (result.kind) {
      case 'ok':
        return {
          status: 200,
          body: { ok: true, offset: result.offset },
          vaultId: auth.vaultId,
          deviceId: auth.deviceId,
        }
      case 'complete':
        return {
          status: 200,
          body: { ok: true, complete: true, blobId },
          vaultId: auth.vaultId,
          deviceId: auth.deviceId,
        }
      case 'offset-mismatch':
        throw new HttpError(409, 'offset-mismatch', 'upload offset mismatch', undefined, {
          offset: result.offset,
        })
      case 'not-found':
        throw new HttpError(404, 'not-found', 'upload session not found')
      case 'too-large':
        throw new HttpError(413, 'too-large', 'chunk is too large')
      case 'bad-request':
        throw new HttpError(400, 'bad-request', 'chunk exceeds the declared upload size')
      case 'blob-mismatch':
        throw new HttpError(400, 'blob-mismatch', 'uploaded bytes do not match blobId')
    }
  }

  // ----- H3: head / commit ------------------------------------------------
  const parseHeadQueryInt = (
    raw: string | null,
    fallback: number,
    min: number,
    max: number,
  ): number => {
    if (raw === null) return fallback
    if (!/^\d+$/.test(raw)) throw new HttpError(400, 'bad-request', 'invalid query parameter')
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new HttpError(400, 'bad-request', 'invalid query parameter')
    }
    return value
  }

  const headHandler: Handler = async ({ req }) => {
    const auth = authenticateBlobDevice(req)
    const url = new URL(req.url ?? '/', 'http://hub.invalid')
    // 重复 query 参数有歧义（HTTP 层/代理可能拼接）：明确 400，而不是静默取第一个。
    const sinceValues = url.searchParams.getAll('since')
    const limitValues = url.searchParams.getAll('limit')
    if (sinceValues.length > 1 || limitValues.length > 1) {
      throw new HttpError(400, 'bad-request', 'duplicate query parameter')
    }
    const since = parseHeadQueryInt(sinceValues[0] ?? null, 0, 0, Number.MAX_SAFE_INTEGER)
    const limit = parseHeadQueryInt(limitValues[0] ?? null, 500, 1, 500)
    const snapshot = store.getVault(auth.vaultId)
    if (!snapshot) throw new HttpError(401, 'unauthorized')
    const all = Object.values(snapshot.entries ?? {}).sort(
      (a, b) => a.rev - b.rev || a.key.localeCompare(b.key),
    )
    const filtered = all.filter((entry) => entry.rev > since)
    const page = filtered.slice(0, limit)
    // 一个 commit 的所有 op 共享同一个 rev；分页绝不切开同一 rev 组（否则 since=rev 会漏掉组内后续条目）。
    // 因此 limit 是软下界：页尾若与下一条同 rev，会补全该 rev 组（单组最多 10000 条）。
    if (page.length === limit && filtered.length > limit) {
      const lastRev = page[page.length - 1]!.rev
      let index = limit
      while (index < filtered.length && filtered[index]!.rev === lastRev) {
        page.push(filtered[index]!)
        index += 1
      }
    }
    const hasMore = filtered.length > page.length
    const nextSince = page.length > 0 ? page[page.length - 1]!.rev : since
    return {
      status: 200,
      body: {
        ok: true,
        seq: snapshot.seq,
        entries: page.map((entry) => ({
          key: entry.key,
          rev: entry.rev,
          v: entry.v,
          deleted: entry.deleted,
          blobId: entry.blobId,
          ctSize: entry.ctSize,
          metaC: entry.metaC,
        })),
        hasMore,
        nextSince,
        tombstoneFloor: snapshot.tombstoneFloor,
      },
      vaultId: auth.vaultId,
      deviceId: auth.deviceId,
    }
  }

  // H4：只读同步成功后的显式设备游标确认（单调 max；不 bump seq / 不改 head/refs/commits）。
  const cursorHandler: Handler = async ({ req }) => {
    const auth = authenticateBlobDevice(req)
    const body = await readJsonBody(req, maxBodyBytes)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new HttpError(400, 'bad-request', 'cursor body must be an object')
    }
    const keys = Object.keys(body)
    if (keys.length !== 1 || keys[0] !== 'seq') {
      throw new HttpError(400, 'bad-request', 'cursor body must contain only seq')
    }
    const seq = (body as { seq?: unknown }).seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      throw new HttpError(400, 'bad-request', 'invalid cursor seq')
    }
    const at = now()
    const result = await store.mutateVault(auth.vaultId, (draft) => {
      let device: DeviceRecord | undefined
      for (const d of Object.values(draft.devices)) {
        if (d.tokenHash === auth.tokenHash) {
          device = d
          break
        }
      }
      if (!device) throw new HttpError(401, 'unauthorized')
      if (device.revokedAt !== undefined) throw new HttpError(401, 'device-revoked')
      if (seq > draft.seq) throw new HttpError(400, 'bad-request', 'cursor seq is ahead of vault')
      device.cursor = Math.max(device.cursor, seq)
      device.lastSeenAt = at
      return { cursor: device.cursor }
    })
    return {
      status: 200,
      body: { ok: true, cursor: result.cursor },
      vaultId: auth.vaultId,
      deviceId: auth.deviceId,
    }
  }

  const commitHandler: Handler = async ({ req }) => {
    const auth = authenticateBlobDevice(req)
    const body = await readJsonBody(req, maxCommitBodyBytes)
    const at = now()
    let result: { seq: number; applied: number }
    try {
      result = await store.mutateVault(auth.vaultId, async (draft) => {
        purgeInviteSecrets(draft, at)
        return applyHubCommit(
          draft,
          { commitId: body.commitId, ops: body.ops },
          {
            now: at,
            tokenHash: auth.tokenHash,
            statBlob: (blobId) => store.statBlob(auth.vaultId, blobId),
          },
        )
      })
    } catch (err) {
      if (err instanceof HubCommitError) {
        if (err.conflicts !== undefined) {
          throw new HttpError(err.status, err.code, err.message, undefined, undefined, {
            conflicts: err.conflicts,
          })
        }
        throw new HttpError(err.status, err.code, err.message)
      }
      throw err
    }
    return {
      status: 200,
      body: { ok: true, seq: result.seq, applied: result.applied },
      vaultId: auth.vaultId,
      deviceId: auth.deviceId,
    }
  }

  const routes: RouteDef[] = [
    route('GET', 'GET /bz/v1/healthz', ['bz', 'v1', 'healthz'], healthz),
    route('GET', 'GET /bz/v1/head', ['bz', 'v1', 'head'], headHandler),
    route('POST', 'POST /bz/v1/commit', ['bz', 'v1', 'commit'], commitHandler),
    route('POST', 'POST /bz/v1/cursor', ['bz', 'v1', 'cursor'], cursorHandler),
    route('HEAD', 'HEAD /bz/v1/blobs/:blobId', ['bz', 'v1', 'blobs', ':blobId'], blobHeadHandler),
    route('GET', 'GET /bz/v1/blobs/:blobId', ['bz', 'v1', 'blobs', ':blobId'], blobGetHandler),
    route(
      'POST',
      'POST /bz/v1/blobs/:blobId/uploads',
      ['bz', 'v1', 'blobs', ':blobId', 'uploads'],
      uploadBeginHandler,
    ),
    route(
      'HEAD',
      'HEAD /bz/v1/blobs/:blobId/uploads/:uploadId',
      ['bz', 'v1', 'blobs', ':blobId', 'uploads', ':uploadId'],
      uploadHeadHandler,
    ),
    route(
      'PATCH',
      'PATCH /bz/v1/blobs/:blobId/uploads/:uploadId',
      ['bz', 'v1', 'blobs', ':blobId', 'uploads', ':uploadId'],
      uploadPatchHandler,
    ),
    route('POST', 'POST /bz/v1/admin/vaults', ['bz', 'v1', 'admin', 'vaults'], createVaultHandler),
    route(
      'POST',
      'POST /bz/v1/admin/vaults/:id/devices',
      ['bz', 'v1', 'admin', 'vaults', ':vaultId', 'devices'],
      registerDeviceHandler,
    ),
    route(
      'POST',
      'POST /bz/v1/admin/vaults/:id/devices/:deviceId/revoke',
      ['bz', 'v1', 'admin', 'vaults', ':vaultId', 'devices', ':deviceId', 'revoke'],
      revokeDeviceHandler,
    ),
    route(
      'GET',
      'GET /bz/v1/admin/vaults/:id/status',
      ['bz', 'v1', 'admin', 'vaults', ':vaultId', 'status'],
      vaultStatusHandler,
    ),
    route('POST', 'POST /bz/v1/invites', ['bz', 'v1', 'invites'], createInviteHandler),
    route('POST', 'POST /bz/v1/enroll', ['bz', 'v1', 'enroll'], enrollHandler),
  ]

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = process.hrtime.bigint()
    const method = (req.method ?? 'GET').toUpperCase().slice(0, 16)
    const remote = remoteOf(req)
    let routeTemplate = '<unmatched>'
    let vaultLog: string | undefined
    let deviceLog: string | undefined
    let status = 500
    try {
      let pathname = '/'
      try {
        pathname = new URL(req.url ?? '/', 'http://hub.local').pathname
      } catch {
        pathname = '/'
      }
      let matched: { route: RouteDef; params: Record<string, string> } | undefined
      let methodMismatch: RouteDef | undefined
      for (const candidate of routes) {
        const m = candidate.pattern.exec(pathname)
        if (!m) continue
        if (candidate.method !== method) {
          methodMismatch ??= candidate
          continue
        }
        const params: Record<string, string> = {}
        for (let i = 0; i < candidate.keys.length; i += 1) {
          try {
            params[candidate.keys[i]!] = decodeURIComponent(m[i + 1] ?? '')
          } catch {
            throw new HttpError(400, 'bad-request', 'invalid path encoding')
          }
        }
        matched = { route: candidate, params }
        break
      }
      if (!matched) {
        if (methodMismatch) {
          routeTemplate = methodMismatch.template
          throw new HttpError(405, 'method-not-allowed', 'method not allowed for this route')
        }
        throw new HttpError(404, 'not-found', 'route not found')
      }
      routeTemplate = matched.route.template
      const result = await matched.route.handler({ req, params: matched.params })
      status = result.status
      vaultLog = result.vaultId
      deviceLog = result.deviceId
      if (result.binary !== undefined) {
        sendBinary(res, result.status, result.binary, result.headers)
      } else {
        sendJson(res, result.status, result.body)
      }
    } catch (err) {
      req.resume()
      let httpErr: HttpError
      if (err instanceof HttpError) {
        httpErr = err
      } else if (err instanceof HubStoreError && err.code === 'vault-not-found') {
        httpErr = new HttpError(404, 'not-found', 'not found')
      } else if (err instanceof HubStoreError && err.code === 'bad-vault-id') {
        httpErr = new HttpError(400, 'bad-request', 'invalid vaultId')
      } else if (err instanceof HubStoreError && err.code === 'bad-upload') {
        httpErr = new HttpError(400, 'bad-request', 'invalid upload request')
      } else {
        httpErr = new HttpError(500, 'internal-error')
      }
      status = httpErr.status
      if (httpErr.code === 'method-not-allowed') {
        // 404 的未匹配路径 routeTemplate 保持 '<unmatched>'；已知路径错方法保留模板。
      }
      sendJson(
        res,
        httpErr.status,
        errorBody(httpErr),
        httpErr.retryAfterSec !== undefined
          ? { 'retry-after': String(httpErr.retryAfterSec) }
          : undefined,
      )
    } finally {
      const ms = Math.round(Number(process.hrtime.bigint() - started) / 1e4) / 100
      const entry: HubLoggerEntry = {
        at: now(),
        level: status >= 500 ? 'error' : 'info',
        method,
        route: routeTemplate,
        status,
        ms,
        ...(remote ? { remote } : {}),
        ...(vaultLog ? { vaultId: vaultLog.slice(0, 8) } : {}),
        ...(deviceLog ? { deviceId: deviceLog.slice(0, 8) } : {}),
      }
      try {
        logger(entry)
      } catch {
        // 日志钩子自身抛错不影响响应。
      }
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: { code: 'internal-error' } })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const baseUrl = `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}`

  let sweepTimer: NodeJS.Timeout | undefined
  const sweepIntervalMs = options.sweepIntervalMs ?? INVITE_SWEEP_INTERVAL_MS
  if (sweepIntervalMs > 0) {
    sweepTimer = setInterval(() => {
      const at = now()
      // M-3：限速桶有界——周期清掉已过窗口的桶（不误删活跃桶；容量上限见 FixedWindowRateLimiter）。
      inviteLimiter.prune(at)
      enrollLimiter.prune(at)
      uploadLimiter.prune(at)
      void Promise.all([store.sweepExpiredSecrets(), store.sweepStorage()]).catch(() => undefined)
    }, sweepIntervalMs)
    sweepTimer.unref?.()
  }

  return {
    baseUrl,
    host,
    port: actualPort,
    store,
    server,
    sweepExpiredSecrets: () => store.sweepExpiredSecrets(),
    sweepStorage: () => store.sweepStorage(),
    close: async () => {
      if (sweepTimer) clearInterval(sweepTimer)
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
        server.closeIdleConnections?.()
        server.closeAllConnections?.()
      })
    },
  }
}
