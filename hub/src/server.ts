/**
 * Hub H1 HTTP 服务：`bz-hub/1` 的 healthz + 管理/入网接口（§6.2）。
 * 纯 Node 内置（node:http），零 npm 运行时依赖；TLS 由反代终结（H1 不做 TLS）。
 *
 * 响应统一 UTF-8 JSON：`{ok:true,...}` 或 `{ok:false,error:{code,message?,retryAfterSec?}}`。
 * 无 CORS 通配；`X-Content-Type-Options: nosniff`；错误不回显 token/secret/proof/路径/堆栈。
 * 日志只输出结构化字段（路由模板/状态/耗时/remote/vaultId 前 8/deviceId 前 8），不记 body/query/header。
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { hubEnrollProof } from '../../src/core/hub-crypto'
import {
  HUB_PROTOCOL,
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
  isValidDeviceId,
  sha256Hex,
  timingSafeUtf8Equal,
} from './auth'
import {
  DEFAULT_INVITE_TTL_SEC,
  HubStore,
  HubStoreError,
  MAX_INVITE_TTL_SEC,
  type DeviceRecord,
  type HubStoreOptions,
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
  sweepIntervalMs?: number
}

export interface HubServer {
  readonly baseUrl: string
  readonly host: string
  readonly port: number
  readonly store: HubStore
  readonly server: Server
  sweepExpiredSecrets(): Promise<number>
  close(): Promise<void>
}

export const DEFAULT_MAX_BODY_BYTES = 256 * 1024
export const DEFAULT_INVITE_RATE_LIMIT = { limit: 5, windowMs: 60_000 }
export const DEFAULT_ENROLL_RATE_LIMIT = { limit: 10, windowMs: 60_000 }

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: HubErrorCode,
    message?: string,
    readonly retryAfterSec?: number,
  ) {
    super(message ?? code)
    this.name = 'HttpError'
  }
}

interface HandlerResult {
  status: number
  body: unknown
  vaultId?: string
  deviceId?: string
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

const V1 = '/bz/v1'
void V1

/** 从 Authorization: Bearer <token> 取 token（不记 header）。 */
function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(header.trim())
  return match?.[1]
}

function errorBody(err: HttpError): unknown {
  const error: { code: HubErrorCode; message?: string; retryAfterSec?: number } = { code: err.code }
  // 只有固定静态文案才会出现在这里（绝不回显请求体/令牌/路径值）。
  if (err.message && err.message !== err.code) error.message = err.message
  if (err.retryAfterSec !== undefined) error.retryAfterSec = err.retryAfterSec
  return { ok: false, error }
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

function assertVaultId(vaultId: unknown): asserts vaultId is string {
  if (typeof vaultId !== 'string' || !isHubVaultId(vaultId)) {
    throw new HttpError(400, 'bad-request', 'invalid vaultId')
  }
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
  const logger = options.logger ?? (() => undefined)
  const trustProxy = options.trustProxy === true
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new Error('bad-max-body-bytes')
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
      maintainSecrets(draft, at)
      const existing = draft.devices[deviceId]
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
    if (!isValidDeviceId(deviceId)) throw new HttpError(400, 'bad-request', 'invalid deviceId')
    const at = now()
    await store.mutateVault(vaultId, (draft) => {
      maintainSecrets(draft, at)
      const device = draft.devices[deviceId]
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
      maintainSecrets(draft, at)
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
        bytes: 0,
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
        maintainSecrets(draft, at)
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
    const inviteId = randomBytes(16).toString('base64url')
    const secret = generateToken()
    const at = now()
    const expiresAt = at + ttlSec * 1000
    await store.mutateVault(attempt.vaultId, (draft) => {
      maintainSecrets(draft, at)
      const device = Object.values(draft.devices).find((d) => d.tokenHash === attempt.tokenHash)
      if (!device) throw new HttpError(401, 'unauthorized')
      if (device.revokedAt !== undefined) throw new HttpError(401, 'device-revoked')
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
    if (typeof inviteId !== 'string' || !isHubInviteId(inviteId)) {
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
        maintainSecrets(draft, at)
        const invite = draft.invites[inviteId]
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
        if (draft.devices[deviceId]) return { kind: 'error', status: 409, code: 'device-exists' }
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

  const routes: RouteDef[] = [
    route('GET', 'GET /bz/v1/healthz', ['bz', 'v1', 'healthz'], healthz),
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

  function maintainSecrets(vault: VaultRecord, at: number): void {
    for (const invite of Object.values(vault.invites)) {
      if (invite.secret !== undefined && (invite.usedAt !== undefined || invite.expiresAt <= at)) {
        delete invite.secret
      }
    }
  }
  void maintainSecrets
  void DEFAULT_INVITE_TTL_SEC
  void MAX_INVITE_TTL_SEC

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
      sendJson(res, result.status, result.body)
    } catch (err) {
      req.resume()
      let httpErr: HttpError
      if (err instanceof HttpError) {
        httpErr = err
      } else if (err instanceof HubStoreError && err.code === 'vault-not-found') {
        httpErr = new HttpError(404, 'not-found', 'not found')
      } else if (err instanceof HubStoreError && err.code === 'bad-vault-id') {
        httpErr = new HttpError(400, 'bad-request', 'invalid vaultId')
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
  const sweepIntervalMs = options.sweepIntervalMs ?? 0
  if (sweepIntervalMs > 0) {
    sweepTimer = setInterval(() => {
      void store.sweepExpiredSecrets().catch(() => undefined)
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
