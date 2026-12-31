/**
 * Hub 客户端控制面纯函数助手（建库 / 邀请 / 入网 / 健康检查 / 配额状态）。
 *
 * 不直接引用 Obsidian 或 Node 模块：HTTP 一律走注入的 HubBlobHttpFn（插件侧由 requestUrl 适配），
 * 因此可直接用 vitest 对真实 hub server 或内存桩测试。
 * 密钥、设备 token、邀请 secret 绝不写入日志或抛错 message。
 */
import { hubEnrollProof } from '../core/hub-crypto'
import {
  HUB_API_PREFIX,
  buildHubInviteLink,
  isHubVaultId,
  normalizeHubUrl,
  parseHubInviteLink,
} from '../core/hub-protocol'
import type { HubBlobHttpFn } from './hub-blob-client'

export class HubApiError extends Error {
  readonly code: string
  readonly status: number
  readonly retryAfterSec?: number
  override readonly cause?: unknown

  constructor(code: string, status = 0, retryAfterSec?: number, cause?: unknown) {
    super(`hub-api-${code}`)
    this.name = 'HubApiError'
    this.code = code
    this.status = status
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec
    if (cause !== undefined) this.cause = cause
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function hubJsonRequest(
  http: HubBlobHttpFn,
  method: HubBlobHttpRequestMethod,
  url: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  let body: Uint8Array | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = new TextEncoder().encode(JSON.stringify(opts.body))
  }
  let res
  try {
    res = await http({ method, url, headers, ...(body ? { body } : {}) })
  } catch (err) {
    throw new HubApiError('network', 0, undefined, err)
  }
  const retryHeader = Number(res.headers['retry-after'])
  const retryFromHeader = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : undefined
  let parsed: unknown
  try {
    const text = new TextDecoder().decode(res.body)
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = undefined
  }
  if (res.status >= 200 && res.status < 300 && isRecord(parsed) && parsed.ok !== false) {
    return parsed
  }
  const errObj = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined
  const code = errObj && typeof errObj.code === 'string' ? errObj.code : `http-${res.status}`
  const retryAfter =
    errObj && typeof errObj.retryAfterSec === 'number' && Number.isFinite(errObj.retryAfterSec)
      ? errObj.retryAfterSec
      : retryFromHeader
  throw new HubApiError(code, res.status, retryAfter)
}

export type HubBlobHttpRequestMethod = 'GET' | 'POST'

export async function hubHealth(
  http: HubBlobHttpFn,
  hubUrl: string,
): Promise<{ ok: true; hubUrl: string; version: string; protocol?: number }> {
  const base = normalizeHubUrl(hubUrl)
  if (!base) throw new HubApiError('hub-url', 400)
  const res = await hubJsonRequest(http, 'GET', `${base}${HUB_API_PREFIX}/healthz`)
  return {
    ok: true,
    hubUrl: base,
    version: typeof res.version === 'string' ? res.version : '',
    ...(typeof res.protocol === 'number' ? { protocol: res.protocol } : {}),
  }
}

export async function hubAdminCreateVault(
  http: HubBlobHttpFn,
  opts: {
    hubUrl: string
    adminToken: string
    vaultId: string
    deviceId: string
    platform: 'desktop' | 'mobile'
  },
): Promise<{ deviceToken: string }> {
  const base = normalizeHubUrl(opts.hubUrl)
  if (!base) throw new HubApiError('hub-url', 400)
  const res = await hubJsonRequest(http, 'POST', `${base}${HUB_API_PREFIX}/admin/vaults`, {
    token: opts.adminToken,
    body: { vaultId: opts.vaultId, device: { deviceId: opts.deviceId, platform: opts.platform } },
  })
  if (typeof res.deviceToken !== 'string' || res.deviceToken.length === 0) throw new HubApiError('bad-response')
  return { deviceToken: res.deviceToken }
}

export interface HubVaultStatusSummary {
  seq: number
  bytes: number
  quota: number
  devices: Array<{ deviceId: string; cursor: number; lastSeenAt: number; revoked: boolean }>
}

export async function hubAdminVaultStatus(
  http: HubBlobHttpFn,
  opts: { hubUrl: string; adminToken: string; vaultId: string },
): Promise<HubVaultStatusSummary> {
  const base = normalizeHubUrl(opts.hubUrl)
  if (!base || !isHubVaultId(opts.vaultId)) throw new HubApiError('vault-id', 400)
  const res = await hubJsonRequest(http, 'GET', `${base}${HUB_API_PREFIX}/admin/vaults/${opts.vaultId}/status`, {
    token: opts.adminToken,
  })
  const devices = Array.isArray(res.devices)
    ? res.devices.filter(isRecord).map((d) => ({
        deviceId: typeof d.deviceId === 'string' ? d.deviceId : '',
        cursor: typeof d.cursor === 'number' && Number.isFinite(d.cursor) ? d.cursor : 0,
        lastSeenAt: typeof d.lastSeenAt === 'number' && Number.isFinite(d.lastSeenAt) ? d.lastSeenAt : 0,
        revoked: d.revoked === true,
      }))
    : []
  return {
    seq: Number(res.seq ?? 0),
    bytes: Number(res.bytes ?? 0),
    quota: Number(res.quota ?? 0),
    devices,
  }
}

/** 纯拼装邀请链接（便于校验与测试） */
export function assembleHubInviteLink(input: {
  hubUrl: string
  vaultId: string
  vk: string
  inviteId: string
  secret: string
  expiresAt: number
}): string {
  const base = normalizeHubUrl(input.hubUrl)
  if (!base) throw new HubApiError('hub-url', 400)
  return buildHubInviteLink({
    v: 1,
    hubUrl: base,
    vaultId: input.vaultId,
    inviteId: input.inviteId,
    inviteSecret: input.secret,
    vk: input.vk,
    expiresAt: input.expiresAt,
  })
}

/** 设备发邀请并用本地 Vault Key 组装 obsidian:// 邀请链接（含 Vault Key，必须安全分享） */
export async function hubRequestInviteLink(
  http: HubBlobHttpFn,
  opts: { hubUrl: string; deviceToken: string; vaultId: string; vk: string; ttlSec?: number },
): Promise<{ link: string; inviteId: string; expiresAt: number }> {
  const base = normalizeHubUrl(opts.hubUrl)
  if (!base) throw new HubApiError('hub-url', 400)
  const res = await hubJsonRequest(http, 'POST', `${base}${HUB_API_PREFIX}/invites`, {
    token: opts.deviceToken,
    body: { ttlSec: opts.ttlSec ?? 600, maxUses: 1 },
  })
  if (
    typeof res.inviteId !== 'string' ||
    typeof res.secret !== 'string' ||
    typeof res.expiresAt !== 'number'
  ) {
    throw new HubApiError('bad-response')
  }
  const link = assembleHubInviteLink({
    hubUrl: base,
    vaultId: opts.vaultId,
    vk: opts.vk,
    inviteId: res.inviteId,
    secret: res.secret,
    expiresAt: res.expiresAt,
  })
  return { link, inviteId: res.inviteId, expiresAt: res.expiresAt }
}

export async function hubEnrollFromLink(
  http: HubBlobHttpFn,
  opts: {
    link: string
    deviceId: string
    platform: 'desktop' | 'mobile'
    now?: number
  },
): Promise<{ ok: true; config: { hubUrl: string; vaultId: string; token: string; vk: string; deviceId: string }; expiresAt: number } | { ok: false; code: string }> {
  const parsed = parseHubInviteLink(opts.link, { ...(opts.now !== undefined ? { now: opts.now } : {}) })
  if (!parsed.ok) return { ok: false, code: parsed.reason === 'expired' ? 'invite-expired' : 'invite-invalid' }
  const inv = parsed.invite
  const base = normalizeHubUrl(inv.hubUrl)
  if (!base) return { ok: false, code: 'hub-url' }
  try {
    const proof = await hubEnrollProof(inv.inviteSecret, inv.vaultId, inv.inviteId, opts.deviceId)
    const res = await hubJsonRequest(http, 'POST', `${base}${HUB_API_PREFIX}/enroll`, {
      body: {
        vaultId: inv.vaultId,
        inviteId: inv.inviteId,
        deviceId: opts.deviceId,
        platform: opts.platform,
        proof,
      },
    })
    if (typeof res.token !== 'string' || res.token.length === 0) return { ok: false, code: 'bad-response' }
    return {
      ok: true,
      config: {
        hubUrl: base,
        vaultId: inv.vaultId,
        token: res.token,
        vk: inv.vk,
        deviceId: opts.deviceId,
      },
      expiresAt: inv.expiresAt,
    }
  } catch (error) {
    if (error instanceof HubApiError) return { ok: false, code: error.code }
    return { ok: false, code: 'invite-invalid' }
  }
}

/** 从任意抛错/报告 code 中提取服务端错误码（不含凭据或正文） */
export function extractHubErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code) return code
  }
  if (typeof error === 'string' && error) {
    const trimmed = error.trim()
    return trimmed.length <= 64 ? trimmed : 'network'
  }
  return 'network'
}

/** 错误码 → hub.* 文案 key（与 strings.ts I18nKey 对应，配额/速率/吊销专门提示） */
export function hubErrorI18nKey(code: string): import('../i18n/strings').I18nKey {
  switch (code) {
    case 'quota-exceeded':
      return 'hub.err.quota'
    case 'rate-limited':
      return 'hub.err.rate'
    case 'device-revoked':
      return 'hub.err.revoked'
    case 'unauthorized':
      return 'hub.err.unauthorized'
    case 'invite-expired':
      return 'hub.err.inviteExpired'
    case 'invite-used':
      return 'hub.err.inviteUsed'
    case 'invite-invalid':
    case 'expired':
    case 'malformed':
    case 'action':
    case 'version':
    case 'missing':
    case 'action-version':
      return 'hub.err.inviteInvalid'
    case 'hub-url':
      return 'hub.err.hubUrl'
    case 'vault-id':
    case 'invite-id':
    case 'invite-secret':
    case 'vk':
    case 'expires-at':
      return 'hub.err.inviteInvalid'
    case 'vault-exists':
      return 'hub.err.vaultExists'
    case 'device-exists':
      return 'hub.err.deviceExists'
    case 'network':
    case 'network-error':
    case 'raw-http-unavailable':
      return 'hub.err.network'
    default:
      return 'hub.err.generic'
  }
}
