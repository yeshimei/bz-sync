/* ============================================================
 * 授权状态机（src/license/entitlement.ts，纯核心）
 *
 * 唯一的授权档位判断收口在这里：free / grace / pro / patron / expired /
 * revoked / invalid。验签、名单、在线核对分别在 verify / revoked /
 * license-api，本模块只汇总证据后出档位，不做网络请求。
 *
 * 离线口径（策略可由服务端下发，缺省值如下）：
 *   在线核对间隔 24h；离线宽限 14 天。
 *   到点没核上 → grace（功能照常用，提示复核）；超过宽限仍没核上 →
 *   退回 free 并置 offlineBlocked，联网核对成功后再解锁。
 *
 * 落盘字段（data.json 顶层，名字与 bz-home 硬约定，不能变）：
 *   licenseKey / licenseRevoked / licenseRevokedAt / licenseCheckedAt /
 *   licenseInfo / licenseOfflineSince / licenseApiBase / licenseConfigAt
 *
 * 旧字段迁移：老版本可能把码存在 licenseCode / code / license / key，
 * 读盘时回填到 licenseKey，只迁移一次。
 * ============================================================ */

import { verifyLicense, maskLicenseCode, type LicensePayload, type LicenseFail } from './verify'
import { checkRevoked, markRevoked, setRevokedBackend } from './revoked'
import { trustedNow } from './trusted-clock'
import type { LicenseApiResult, LicensePolicy } from './license-api'

/** 档位枚举：状态机唯一出口 */
export type EntitlementTier = 'free' | 'grace' | 'pro' | 'patron' | 'expired' | 'revoked' | 'invalid'

/** 失败原因枚举：错误文案映射表是唯一源，UI / 工作台只取这里的短语 */
export type FailReason =
  | 'empty'
  | 'format'
  | 'invalid'
  | 'offline'
  | 'revoked'
  | 'expired'
  | 'limit'
  | 'env'
  | 'busy'

export const FAIL_REASONS: readonly FailReason[] = [
  'empty',
  'format',
  'invalid',
  'offline',
  'revoked',
  'expired',
  'limit',
  'env',
  'busy',
]

/** 错误文案映射：中英短句，占位符用 {field} 替换 */
export const FAIL_TEXT: Record<FailReason, { zh: string; en: string }> = {
  empty: { zh: '请输入激活码', en: 'Enter your license key' },
  format: { zh: '激活码格式不对', en: 'Invalid license format' },
  invalid: { zh: '激活码无效', en: 'License invalid' },
  offline: { zh: '网络不可达，稍后再试', en: 'Network unavailable, try again later' },
  revoked: { zh: '这枚激活码已停用', en: 'This license has been revoked' },
  expired: { zh: '激活码已过期', en: 'License expired' },
  limit: { zh: '设备数已达上限', en: 'Device limit reached' },
  env: { zh: '授权校验暂时不可用', en: 'License check unavailable' },
  busy: { zh: '正在激活，请稍候', en: 'Activating, please wait' },
}

/** 取某条失败原因的短句；lang 缺省中文，vars 替换 {field} 占位符 */
export function failText(
  reason: FailReason,
  lang: 'zh' | 'en' = 'zh',
  vars: Record<string, string | number> = {},
): string {
  const base = FAIL_TEXT[reason][lang]
  return base.replace(/\{(\w+)\}/g, (_, key: string) =>
    vars[key] !== undefined ? String(vars[key]) : `{${key}}`,
  )
}

/** 落盘记录（data.json 顶层字段） */
export interface LicenseInfo {
  plan: string
  patron: boolean
  exp: number
  name?: string
  id?: string
}

export interface LicenseRecord {
  licenseKey: string
  licenseRevoked: boolean
  licenseRevokedAt: number
  licenseCheckedAt: number
  licenseInfo: LicenseInfo | null
  licenseOfflineSince: number
  licenseApiBase: string
  licenseConfigAt: number
}

export const DEFAULT_POLICY: LicensePolicy = {
  version: 1,
  requireOnlineActivation: true,
  offlineGraceDays: 14,
  enforceRevocation: true,
  announcementsEnabled: true,
  backfillEnabled: true,
  checkIntervalHours: 24,
  minPluginVersion: '',
}

/** 落盘后端：read 读 data.json 对象，write 合并补丁；测试用内存替身 */
export interface EntitlementBackend {
  read(): unknown
  write(patch: Record<string, unknown>): void
}

/** 状态机输入（纯函数，便于逐路径测试） */
export interface MachineInput {
  hasCode: boolean
  verifyOk: boolean
  revoked: boolean
  exp: number
  patron: boolean
  now: number
  checkedAt: number
  offlineSince: number
  graceDays: number
  checkIntervalMs: number
}

export interface MachineOutcome {
  tier: EntitlementTier
  offlineBlocked: boolean
  graceRemainingMs: number
}

/** 纯函数状态机：给定证据算出档位；不碰存储、不碰时间源 */
export function computeTier(input: MachineInput): MachineOutcome {
  const { hasCode, verifyOk, revoked, exp, patron, now, checkedAt, offlineSince, graceDays, checkIntervalMs } = input
  if (!hasCode) return { tier: 'free', offlineBlocked: false, graceRemainingMs: 0 }
  if (!verifyOk) return { tier: 'invalid', offlineBlocked: false, graceRemainingMs: 0 }
  if (revoked) return { tier: 'revoked', offlineBlocked: false, graceRemainingMs: 0 }
  if (exp > 0 && now > exp) return { tier: 'expired', offlineBlocked: false, graceRemainingMs: 0 }

  const stale = checkedAt <= 0 || now - checkedAt > checkIntervalMs
  const anchor = offlineSince || checkedAt
  const graceMs = Math.max(0, graceDays) * 24 * 60 * 60 * 1000
  if (stale && anchor > 0) {
    const offlineMs = now - anchor
    if (offlineMs > graceMs) return { tier: 'free', offlineBlocked: true, graceRemainingMs: 0 }
    if (stale) {
      return { tier: 'grace', offlineBlocked: false, graceRemainingMs: Math.max(0, graceMs - offlineMs) }
    }
  }
  return { tier: patron ? 'patron' : 'pro', offlineBlocked: false, graceRemainingMs: 0 }
}

/** 旧字段候选键：读盘时按顺序回填到 licenseKey */
const LEGACY_KEYS = ['licenseCode', 'code', 'license', 'key']

const RECORD_DEFAULTS: LicenseRecord = {
  licenseKey: '',
  licenseRevoked: false,
  licenseRevokedAt: 0,
  licenseCheckedAt: 0,
  licenseInfo: null,
  licenseOfflineSince: 0,
  licenseApiBase: '',
  licenseConfigAt: 0,
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0
}

function normalizeInfo(raw: unknown): LicenseInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Partial<LicenseInfo>
  if (typeof v.plan !== 'string') return null
  return {
    plan: v.plan,
    patron: v.patron === true,
    exp: num(v.exp),
    name: typeof v.name === 'string' && v.name.trim() ? v.name.trim() : undefined,
    id: typeof v.id === 'string' && v.id.trim() ? v.id.trim() : undefined,
  }
}

function readRecordFrom(raw: unknown): { record: LicenseRecord; migratedFrom: string } {
  const base = { ...RECORD_DEFAULTS }
  if (!raw || typeof raw !== 'object') return { record: base, migratedFrom: '' }
  const v = raw as Record<string, unknown>
  let record: LicenseRecord = {
    ...base,
    licenseKey: typeof v.licenseKey === 'string' ? v.licenseKey.trim() : '',
    licenseRevoked: v.licenseRevoked === true,
    licenseRevokedAt: num(v.licenseRevokedAt),
    licenseCheckedAt: num(v.licenseCheckedAt),
    licenseInfo: normalizeInfo(v.licenseInfo),
    licenseOfflineSince: num(v.licenseOfflineSince),
    licenseApiBase: typeof v.licenseApiBase === 'string' ? v.licenseApiBase.trim() : '',
    licenseConfigAt: num(v.licenseConfigAt),
  }
  let migratedFrom = ''
  if (!record.licenseKey) {
    for (const legacy of LEGACY_KEYS) {
      const candidate = v[legacy]
      if (typeof candidate === 'string' && candidate.trim()) {
        record = { ...record, licenseKey: candidate.trim() }
        migratedFrom = legacy
        break
      }
    }
  }
  return { record, migratedFrom }
}

let backend: EntitlementBackend | null = null
let policy: LicensePolicy = { ...DEFAULT_POLICY }
let activating = false

let memory: LicenseRecord = { ...RECORD_DEFAULTS }
let payload: LicensePayload | null = null
let loaded = false

export function setEntitlementBackend(b: EntitlementBackend | null): void {
  backend = b
  if (b) setRevokedBackend(b)
}

/** 服务端下发的策略（归一后覆盖缺省）；缺省参数保留默认 */
export function setEntitlementPolicy(next?: Partial<LicensePolicy> | null): void {
  policy = { ...DEFAULT_POLICY, ...(next ?? {}) }
}

function load(): LicenseRecord {
  if (loaded) return memory
  loaded = true
  const raw = backend?.read()
  const { record, migratedFrom } = readRecordFrom(raw)
  memory = record
  if (migratedFrom && backend) {
    backend.write({ licenseKey: record.licenseKey })
  }
  return memory
}

function persist(patch: Partial<LicenseRecord>): void {
  memory = { ...memory, ...patch }
  try {
    backend?.write(patch)
  } catch {
    /* 落盘失败不影响本次会话档位 */
  }
}

/** 当前落盘记录（只读副本；接线 / 排查用） */
export function licenseRecord(): LicenseRecord {
  return { ...load() }
}

export interface EntitlementSnapshot {
  tier: EntitlementTier
  codePresent: boolean
  masked: string
  plan: string
  patron: boolean
  exp: number
  name?: string
  id?: string
  checkedAt: number
  offlineSince: number
  offlineBlocked: boolean
  graceRemainingMs: number
}

function evaluate(now: number = trustedNow()): EntitlementSnapshot {
  const record = load()
  const verifyOk = Boolean(payload)
  const outcome = computeTier({
    hasCode: Boolean(record.licenseKey),
    verifyOk,
    revoked: record.licenseRevoked,
    exp: payload?.exp ?? record.licenseInfo?.exp ?? 0,
    patron: payload?.patron === true || record.licenseInfo?.patron === true,
    now,
    checkedAt: record.licenseCheckedAt,
    offlineSince: record.licenseOfflineSince,
    graceDays: policy.offlineGraceDays,
    checkIntervalMs: policy.checkIntervalHours * 3600 * 1000,
  })
  const info = record.licenseInfo
  return {
    tier: outcome.tier,
    codePresent: Boolean(record.licenseKey),
    masked: maskLicenseCode(record.licenseKey),
    plan: info?.plan ?? payload?.plan ?? '',
    patron: outcome.tier === 'patron',
    exp: payload?.exp ?? info?.exp ?? 0,
    name: info?.name ?? payload?.name,
    id: info?.id ?? payload?.id,
    checkedAt: record.licenseCheckedAt,
    offlineSince: record.licenseOfflineSince,
    offlineBlocked: outcome.offlineBlocked,
    graceRemainingMs: outcome.graceRemainingMs,
  }
}

export function getLicenseState(now?: number): EntitlementSnapshot {
  return evaluate(now)
}

/** 是否付费档（pro / patron）；其余档位一律 false */
export function isPaid(now?: number): boolean {
  const tier = evaluate(now).tier
  return tier === 'pro' || tier === 'patron'
}

function mapVerifyFail(reason: LicenseFail | undefined): FailReason {
  switch (reason) {
    case 'empty':
      return 'empty'
    case 'format':
      return 'format'
    case 'expired':
      return 'expired'
    default:
      return 'invalid'
  }
}

/** 服务端错误码 → 失败原因 */
export function mapServerError(error: string | undefined): FailReason {
  switch (error) {
    case 'revoked':
      return 'revoked'
    case 'expired':
      return 'expired'
    case 'max_activations':
    case 'device_limit':
      return 'limit'
    case 'offline':
      return 'offline'
    default:
      return error ? 'env' : 'env'
  }
}

export interface ActivateResult {
  ok: boolean
  fail?: FailReason
  snapshot: EntitlementSnapshot
}

/**
 * 本地激活：验签 → 名单快判 → 落盘。
 * 并发保护：上一次激活没返回前，再次进入直接 busy，不重复提交。
 */
export async function activateLicense(code: string, now: number = Date.now()): Promise<ActivateResult> {
  if (activating) {
    return { ok: false, fail: 'busy', snapshot: evaluate(now) }
  }
  activating = true
  try {
    const trimmed = code.trim()
    if (!trimmed) {
      return { ok: false, fail: 'empty', snapshot: evaluate(now) }
    }
    const check = await verifyLicense(trimmed, now)
    if (!check.ok || !check.payload) {
      return { ok: false, fail: mapVerifyFail(check.reason), snapshot: evaluate(now) }
    }
    const verdict = await checkRevoked(trimmed, { now })
    if (verdict === 'hit') {
      markRevoked(trimmed, now)
      payload = check.payload
      persist({
        licenseKey: trimmed,
        licenseRevoked: true,
        licenseRevokedAt: now,
        licenseInfo: {
          plan: check.payload.plan ?? '',
          patron: check.payload.patron === true,
          exp: check.payload.exp ?? 0,
          name: check.payload.name,
          id: check.payload.id,
        },
      })
      return { ok: false, fail: 'revoked', snapshot: evaluate(now) }
    }
    payload = check.payload
    persist({
      licenseKey: trimmed,
      licenseRevoked: false,
      licenseRevokedAt: 0,
      licenseCheckedAt: now,
      licenseOfflineSince: 0,
      licenseInfo: {
        plan: check.payload.plan ?? '',
        patron: check.payload.patron === true,
        exp: check.payload.exp ?? 0,
        name: check.payload.name,
        id: check.payload.id,
      },
    })
    return { ok: true, snapshot: evaluate(now) }
  } finally {
    activating = false
  }
}

/** 在线核对结果回写：停用 / 过期 / 策略 / 核对时间；公告由调用方另取 */
export function applyOnlineResult(result: LicenseApiResult, now: number = Date.now()): EntitlementSnapshot {
  const record = load()
  const revoked = result.revoked === true || result.status === 'revoked'
  const expired = result.status === 'expired'
  if (revoked) {
    markRevoked(memory.licenseKey, now)
    persist({ licenseRevoked: true, licenseRevokedAt: now, licenseCheckedAt: now })
  } else if (expired) {
    persist({ licenseRevoked: false, licenseCheckedAt: now, licenseOfflineSince: 0 })
  } else if (result.ok) {
    persist({ licenseRevoked: false, licenseCheckedAt: now, licenseOfflineSince: 0 })
  } else if (result.error === 'offline') {
    const offlineSince = record.licenseOfflineSince || record.licenseCheckedAt || now
    persist({ licenseOfflineSince: offlineSince })
  }
  if (result.policy) setEntitlementPolicy(result.policy)
  if (result.exp !== undefined && memory.licenseInfo) {
    persist({ licenseInfo: { ...memory.licenseInfo, exp: result.exp } })
  }
  return evaluate(now)
}

/** 记录一次在线核对失败（离线计时起点）；联网成功由 applyOnlineResult 清零 */
export function markOffline(now: number = Date.now()): void {
  const record = load()
  persist({ licenseOfflineSince: record.licenseOfflineSince || record.licenseCheckedAt || now })
}

/** 解除绑定：清掉落盘记录与内存态（不含名单缓存） */
export function deactivate(now: number = Date.now()): void {
  payload = null
  persist({
    licenseKey: '',
    licenseRevoked: false,
    licenseRevokedAt: 0,
    licenseCheckedAt: 0,
    licenseInfo: null,
    licenseOfflineSince: 0,
  })
  void now
}

/** 当前策略（排查 / 公告开关用） */
export function currentPolicy(): LicensePolicy {
  return { ...policy }
}

/** 清空内存态（测试隔离用） */
export function _resetEntitlementForTests(): void {
  backend = null
  policy = { ...DEFAULT_POLICY }
  activating = false
  memory = { ...RECORD_DEFAULTS }
  payload = null
  loaded = false
}
