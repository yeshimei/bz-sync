/* ============================================================
 * 授权状态机（src/license/entitlement.ts，纯核心）
 *
 * 口径与 bz Reader 的授权引擎逐条对齐：
 *   · 档位：free / pro / patron / expired / revoked / invalid（不再有 grace）；
 *   · 在线授权服务是唯一权威；离线宽限按服务端策略 offlineGraceDays：
 *       0 = 不限制（缺省） / -1 = 每次启动必须联网 / >0 = 从上次核对成功起算的天数；
 *     超期 → offlineBlocked（降 free，联网核对成功后解除）；
 *   · 服务端策略 minPluginVersion：当前插件版本低于门槛 → minVersionBlocked；
 *   · 试用码（plan === 'trial'）必须是最新版：拿不到最新版 unknown、落后 outdated；
 *   · 只有签名是假的才清码；过期 / 停用保留码、只降级，续费 / 解封后自动恢复。
 *
 * 落盘字段（data.json 顶层，licenseKey / licenseRevoked 与 bz-home 硬约定）：
 *   licenseKey / licenseRevoked / licenseRevokedAt / licenseCheckedAt /
 *   licenseInfo / licenseOfflineSince（兼容保留）/ licenseApiBase /
 *   licenseConfigAt / licensePolicy / licensePolicyAt
 *
 * 旧字段迁移：老版本可能把码存在 licenseCode / code / license / key，
 * 读盘时回填到 licenseKey，只迁移一次。
 * ============================================================ */

import {
  verifyLicense,
  maskLicenseCode,
  isTrialCode,
  type LicensePayload,
  type LicenseFail,
} from './verify'
import {
  checkRevoked,
  clearRevoked,
  markRevoked,
  markRevokedChecked,
  revokedCode,
  revokedLastFailure,
  setRevokedBackend,
} from './revoked'
import { trustedNow } from './trusted-clock'
import { compareVersions, ensureLatestVersion, updateState as updateCheckState } from './plugin-update'
import { normalizePolicy, type LicensePolicy } from './license-api'

/** 档位枚举：状态机唯一出口 */
export type EntitlementTier = 'free' | 'pro' | 'patron' | 'expired' | 'revoked' | 'invalid'

/** 试用码版本检查：none 正常 / outdated 落后于最新版 / unknown 拿不到最新版 */
export type TrialBlock = 'none' | 'outdated' | 'unknown'

/** 失败原因枚举：错误文案映射表是唯一源，UI / 工作台只取这里的短语 */
export type FailReason =
  | 'empty'
  | 'format'
  | 'invalid'
  | 'offline'
  | 'revoked'
  | 'expired'
  | 'limit'
  | 'deviceLimit'
  | 'codeNotFound'
  | 'needOnline'
  | 'source'
  | 'offlineGrace'
  | 'minVersion'
  | 'outdated'
  | 'needLatest'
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
  'deviceLimit',
  'codeNotFound',
  'needOnline',
  'source',
  'offlineGrace',
  'minVersion',
  'outdated',
  'needLatest',
  'env',
  'busy',
]

/** 错误文案映射：中英短句，占位符用 {field} 替换（与 bz Reader license.* 文案同源） */
export const FAIL_TEXT: Record<FailReason, { zh: string; en: string }> = {
  empty: { zh: '还没有填激活码。', en: 'Enter your license key.' },
  format: { zh: '激活码格式不对：应为 BZS1 / BZS2 开头的三段式。', en: 'Invalid license format: expected a three-part BZS1 / BZS2 key.' },
  invalid: { zh: '激活码验签失败：内容或签名被改过。', en: 'License verification failed: the key or its signature was altered.' },
  offline: { zh: '网络不通，请检查网络后重试。', en: 'Network unavailable. Check your connection and try again.' },
  revoked: { zh: '这枚激活码已被停用，不能再激活。', en: 'This license key has been revoked and cannot be activated.' },
  expired: { zh: '激活码已于 {date} 过期。', en: 'This license key expired on {date}.' },
  limit: { zh: '设备数已达上限。', en: 'Device limit reached.' },
  deviceLimit: {
    zh: '这台设备的激活名额已满（上限 {max} 台）。请先在旧设备上清除授权，或联系作者。',
    en: 'This device has reached the activation limit ({max} devices). Deactivate another device first or contact the author.',
  },
  codeNotFound: {
    zh: '服务端没有这枚码的销售记录。请确认码没有抄错，或联系作者。',
    en: 'No sale record for this key was found on the server. Double-check the key or contact the author.',
  },
  needOnline: {
    zh: '首次激活需要联网核对一次；网络没通，请检查网络后重试。',
    en: 'The first activation needs an online check; the network is unreachable. Check your connection and try again.',
  },
  source: {
    zh: '首次激活需要联网核对一次；下载源暂时不可达，请稍后重试。',
    en: 'The first activation needs an online check; the download source is unavailable. Try again later.',
  },
  offlineGrace: {
    zh: '离线时间已超过宽限，请联网核对一次后再使用高级功能。',
    en: 'Offline time exceeds the grace period. Connect to the internet and recheck to use Pro features.',
  },
  minVersion: {
    zh: '当前插件版本过低，请先更新插件后再使用高级功能。',
    en: 'This plugin version is too old. Update the plugin before using Pro features.',
  },
  outdated: {
    zh: '这枚试用码要求最新版（v{latest}），当前是 v{now}。请先在 Obsidian 设置里更新插件。',
    en: 'This trial key requires the latest version (v{latest}); you are on v{now}. Update the plugin in Obsidian settings first.',
  },
  needLatest: {
    zh: '这枚试用码需要联网确认最新版；网络没通，请连网后重试。',
    en: 'This trial key needs an online check for the latest version; the network is unreachable. Connect and try again.',
  },
  env: { zh: '授权校验暂时不可用，请稍后重试。', en: 'License check is temporarily unavailable.' },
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
  /** 兼容保留：旧版离线计时起点；新版宽限从 licenseCheckedAt 起算 */
  licenseOfflineSince: number
  licenseApiBase: string
  licenseConfigAt: number
  /** 服务端下发的策略缓存（离线也能读）；未拿到过为 null */
  licensePolicy: LicensePolicy | null
  licensePolicyAt: number
}

/** 落盘后端：read 读 data.json 对象，write 合并补丁；测试用内存替身 */
export interface EntitlementBackend {
  read(): unknown
  write(patch: Record<string, unknown>): void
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
  licensePolicy: null,
  licensePolicyAt: 0,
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
    licensePolicy: raw && typeof v.licensePolicy === 'object' ? normalizePolicy(v.licensePolicy) ?? null : null,
    licensePolicyAt: num(v.licensePolicyAt),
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
let activating = false
let verifyState: 'ok' | 'failed' = 'ok'
let pluginVersion = ''
let offlineBlocked = false
let minVersionBlocked = false

let memory: LicenseRecord = { ...RECORD_DEFAULTS }
let payload: LicensePayload | null = null
let loaded = false

export function setEntitlementBackend(b: EntitlementBackend | null): void {
  backend = b
  if (b) setRevokedBackend(b)
}

/** 插件当前版本（试用码「必须最新版」判定用；由 main 在 onload 里注入） */
export function setPluginVersion(v: string): void {
  pluginVersion = String(v ?? '').trim()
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
  /** 离线宽限剩余（毫秒；0 = 不限制或已超期） */
  graceRemainingMs: number
  /** 服务端策略要求的最低版本高于当前版本 → 临时关闭高级功能 */
  minVersionBlocked?: boolean
  /** 试用码版本检查状态 */
  trialBlock?: TrialBlock
  /** 这枚码是试用码（plan === 'trial'） */
  trial?: boolean
  /** 当前插件版本（试用码版本提示用） */
  pluginVersion?: string
  /** 已知的最新版本号（没拿到为空） */
  latestVersion?: string
}

/** 当前缓存的服务端策略（归一后）；从没拿到过返回 undefined */
export function currentLicensePolicy(): LicensePolicy | undefined {
  const raw = load().licensePolicy
  if (!raw) return undefined
  return normalizePolicy(raw)
}

/**
 * 按缓存策略算离线宽限；0=不限制，-1=每次启动必须联网，>0=天数。返回是否改变了锁定态。
 *
 * startup=true（启动首屏）：-1 先不锁，沿用上次状态，等在线核对的结果——
 * 在线成功保持解锁，不可达时才锁（否则每次启动都先闪一下基础版）。
 * 正数宽限超期仍立即锁，不受 startup 影响。
 */
export function applyOfflinePolicy(now: number = Date.now(), opts: { startup?: boolean } = {}): boolean {
  const before = offlineBlocked
  const p = currentLicensePolicy()
  const record = load()
  let blocked = false
  if (record.licenseKey && p && p.offlineGraceDays !== 0) {
    const last = record.licenseCheckedAt || 0
    if (p.offlineGraceDays < 0) {
      blocked = !opts.startup
    } else {
      blocked = !last || now - last > p.offlineGraceDays * 24 * 60 * 60 * 1000
    }
  }
  offlineBlocked = blocked
  return blocked !== before
}

/** 直接设离线锁定态（在线核对确认有效后清掉） */
export function setOfflinePolicyBlock(blocked: boolean): void {
  offlineBlocked = blocked === true
}

/** 服务端策略要求的最低版本：当前版本低于门槛时临时关闭高级功能。返回是否改变了锁定态。 */
export function applyMinVersionPolicy(policy?: LicensePolicy | null): boolean {
  const before = minVersionBlocked
  const min = String(policy?.minPluginVersion ?? '').trim()
  const cur = pluginVersion.trim()
  minVersionBlocked = Boolean(min && cur && compareVersions(cur, min) < 0)
  return minVersionBlocked !== before
}

/** 缓存服务端策略；值变了才落盘。返回 { changed: 策略变了（调用方重排定时器）, minChanged: 最低版本锁变了 } */
export function rememberLicensePolicy(policy?: LicensePolicy | null): { changed: boolean; minChanged: boolean } {
  const minChanged = applyMinVersionPolicy(policy)
  if (!policy) return { changed: false, minChanged }
  const prev = JSON.stringify(load().licensePolicy ?? null)
  const next = JSON.stringify(policy)
  if (prev === next) return { changed: false, minChanged }
  persist({ licensePolicy: policy, licensePolicyAt: Date.now() })
  return { changed: true, minChanged }
}

function evaluate(now: number = trustedNow()): EntitlementSnapshot {
  const record = load()
  const hasCode = Boolean(record.licenseKey)
  const info = record.licenseInfo
  const verified = verifyState === 'ok'
  const p = payload
  const exp = p?.exp ?? info?.exp ?? 0
  const plan = info?.plan ?? p?.plan ?? ''
  const trial = isTrialCode(p) || (verified && plan === 'trial')
  const latest = updateCheckState().latest
  const outdated =
    verified && trial && Boolean(pluginVersion) && Boolean(latest) && compareVersions(pluginVersion, latest) < 0
  const trialBlock: TrialBlock = !trial ? 'none' : outdated ? 'outdated' : !latest ? 'unknown' : 'none'
  const revoked = hasCode && (record.licenseRevoked || (Boolean(revokedCode()) && revokedCode() === record.licenseKey))
  const paid =
    hasCode &&
    verified &&
    Boolean(p) &&
    record.licenseCheckedAt > 0 &&
    (exp === 0 || exp > now) &&
    !revoked &&
    !offlineBlocked &&
    !minVersionBlocked &&
    trialBlock === 'none'

  let tier: EntitlementTier = 'free'
  if (!hasCode) tier = 'free'
  else if (!verified) tier = 'invalid'
  else if (revoked) tier = 'revoked'
  else if (offlineBlocked) tier = 'free'
  else if (minVersionBlocked) tier = 'free'
  else if (exp > 0 && now > exp) tier = 'expired'
  else if (paid) tier = p?.patron === true || info?.patron === true ? 'patron' : 'pro'

  const policy = currentLicensePolicy()
  const graceDays = policy?.offlineGraceDays ?? 0
  let graceRemainingMs = 0
  if (graceDays > 0 && hasCode && record.licenseCheckedAt > 0) {
    graceRemainingMs = Math.max(0, record.licenseCheckedAt + graceDays * 24 * 60 * 60 * 1000 - now)
  }

  return {
    tier,
    codePresent: hasCode,
    masked: maskLicenseCode(record.licenseKey),
    plan,
    patron: tier === 'patron',
    exp,
    name: info?.name ?? p?.name,
    id: info?.id ?? p?.id,
    checkedAt: record.licenseCheckedAt,
    offlineSince: record.licenseOfflineSince,
    offlineBlocked: hasCode && offlineBlocked,
    graceRemainingMs,
    minVersionBlocked,
    trialBlock,
    trial,
    pluginVersion,
    latestVersion: latest,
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

function dayOf(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function infoOf(p: LicensePayload): LicenseInfo {
  return {
    plan: p.plan ?? '',
    patron: p.patron === true,
    exp: p.exp ?? 0,
    name: p.name,
    id: p.id,
  }
}

export interface ActivateResult {
  ok: boolean
  fail?: FailReason
  /** 文案占位符（{max} / {date} / {now} / {latest}） */
  vars?: Record<string, string | number>
  /** 调用方按 fail + vars 翻译后的整句（main 填） */
  message?: string
  snapshot: EntitlementSnapshot
}

function failResult(
  fail: FailReason,
  now: number,
  vars?: Record<string, string | number>,
): ActivateResult {
  return vars ? { ok: false, fail, vars, snapshot: evaluate(now) } : { ok: false, fail, snapshot: evaluate(now) }
}

/** 验签通过后落盘：写码、核对时刻，清掉离线 / 最低版本锁 */
function setLicense(clean: string, p: LicensePayload, now: number): void {
  payload = p
  persist({
    licenseKey: clean,
    licenseRevoked: false,
    licenseRevokedAt: 0,
    licenseCheckedAt: now,
    licenseOfflineSince: 0,
    licenseInfo: infoOf(p),
  })
  verifyState = 'ok'
  offlineBlocked = false
  minVersionBlocked = false
}

/**
 * 在线激活通过后的本地落盘：只做签名复核 + 试用码版本检查。
 *
 * 在线授权服务已经是激活 / 停用 / 设备上限的唯一权威；这里不查本地停用
 * 名单 / 内置快照。成功后由调用方 confirmLicenseActiveByServer() 清历史标记。
 */
export async function applyOnlineActivation(
  code: string,
  now: number = trustedNow(),
): Promise<ActivateResult> {
  const clean = code.trim()
  const res = await verifyLicense(clean, now)
  if (!res.ok || !res.payload) {
    const fail = mapVerifyFail(res.reason)
    const vars = fail === 'expired' && res.payload?.exp ? { date: dayOf(res.payload.exp) } : undefined
    return failResult(fail, now, vars)
  }
  if (isTrialCode(res.payload)) {
    const latest = await ensureLatestVersion(pluginVersion)
    if (!latest) return failResult('needLatest', now)
    if (pluginVersion && compareVersions(pluginVersion, latest) < 0) {
      return failResult('outdated', now, { now: pluginVersion, latest })
    }
  }
  setLicense(clean, res.payload, now)
  return { ok: true, snapshot: evaluate(now) }
}

/**
 * 备用本地激活（只有在缓存策略 requireOnlineActivation === false 时才会走到）：
 * 本地已判死快判 → 验签 → 拉停用名单核对 → 试用码查最新版 → 落盘。
 *
 * 2026-12-24 起与 bz Reader 一致：先联网服务端（main），只有在线接口确实
 * 连不上、且策略明确允许时才退回这里。
 */
export async function activateLicenseLegacy(
  code: string,
  now: number = trustedNow(),
): Promise<ActivateResult> {
  if (activating) return failResult('busy', now)
  activating = true
  try {
    const clean = code.trim()
    if (!clean) return failResult('empty', now)
    if (revokedCode() === clean) return failResult('revoked', now)

    const res = await verifyLicense(clean, now)
    if (!res.ok || !res.payload) {
      const fail = mapVerifyFail(res.reason)
      const vars = fail === 'expired' && res.payload?.exp ? { date: dayOf(res.payload.exp) } : undefined
      return failResult(fail, now, vars)
    }

    const verdict = await checkRevoked(clean, { now })
    if (verdict === 'hit') {
      markRevoked(clean, now)
      return failResult('revoked', now)
    }
    if (verdict === 'unknown') {
      return failResult(revokedLastFailure() === 'offline' ? 'needOnline' : 'source', now)
    }

    if (isTrialCode(res.payload)) {
      const latest = await ensureLatestVersion(pluginVersion)
      if (!latest) return failResult('needLatest', now)
      if (pluginVersion && compareVersions(pluginVersion, latest) < 0) {
        return failResult('outdated', now, { now: pluginVersion, latest })
      }
    }

    setLicense(clean, res.payload, now)
    return { ok: true, snapshot: evaluate(now) }
  } finally {
    activating = false
  }
}

/**
 * 服务端 / 停用名单明确判停用：记停用标记（码保留，解封可恢复）。
 * 只有命中的码就是当前激活码时才改落盘档位。
 */
export function markServerRevoked(code: string, now: number = Date.now()): void {
  const clean = code.trim()
  if (!clean) return
  markRevoked(clean, now)
  markRevokedChecked(now)
  const record = load()
  if (record.licenseKey === clean) {
    persist({ licenseRevoked: true, licenseRevokedAt: record.licenseRevokedAt || now })
  }
}

/** 旧停用名单命中（备用核对）：当前码在名单里 → 落盘停用标记 */
export function applyRevokedListHit(now: number = Date.now()): void {
  const record = load()
  if (!record.licenseKey || revokedCode() !== record.licenseKey) return
  persist({ licenseRevoked: true, licenseRevokedAt: record.licenseRevokedAt || now })
}

/** 清掉停用标记（停用名单确认解封走这里；服务端确认由 confirmLicenseActiveByServer 做） */
export function clearRevokedMark(): void {
  const record = load()
  if (!record.licenseRevoked && !record.licenseRevokedAt) return
  persist({ licenseRevoked: false, licenseRevokedAt: 0 })
}

/**
 * 服务端确认这枚码有效：清掉本地停用标记、记核对时刻、解除离线锁。
 * 只有服务端给出的肯定结论能走这里。
 */
export function confirmLicenseActiveByServer(now: number = Date.now()): void {
  clearRevoked()
  markRevokedChecked(now)
  offlineBlocked = false
  const record = load()
  if (!record.licenseKey) return
  persist({
    licenseRevoked: false,
    licenseRevokedAt: 0,
    licenseCheckedAt: now,
    licenseOfflineSince: 0,
  })
}

/**
 * 启动时重验一遍已存的码。
 *
 * 失败不能一律清码：invalid / format / no-pubkey → 码是假的，清掉；
 * expired → 签名是真的只是到期，保留码只降级；
 * env-error → 验签环境抖了，码不动但也不放行（verifyState = failed）。
 */
export async function revalidateLicense(
  now: number = trustedNow(),
): Promise<{ changed: boolean; reason?: LicenseFail }> {
  const record = load()
  if (!record.licenseKey) {
    verifyState = 'ok'
    return { changed: false }
  }
  const res = await verifyLicense(record.licenseKey, now)
  if (res.ok && res.payload) {
    payload = res.payload
    if (isTrialCode(res.payload)) {
      await ensureLatestVersion(pluginVersion)
    }
    verifyState = 'ok'
    return { changed: false }
  }
  if (res.reason === 'expired') {
    payload = res.payload ?? null
    verifyState = 'ok'
    return { changed: false, reason: res.reason }
  }
  if (res.reason === 'invalid' || res.reason === 'format' || res.reason === 'no-pubkey' || res.reason === 'scope') {
    verifyState = 'failed'
    clearLicense()
    return { changed: true, reason: res.reason }
  }
  verifyState = 'failed'
  return { changed: false, reason: res.reason }
}

/**
 * 清掉激活码（退回免费判定），返回清之前有没有码。
 * 注销后立刻回到基础版；码本身仍可重新贴回。
 */
export function clearLicense(): boolean {
  const record = load()
  const had = Boolean(record.licenseKey)
  payload = null
  persist({
    licenseKey: '',
    licenseRevoked: false,
    licenseRevokedAt: 0,
    licenseCheckedAt: 0,
    licenseInfo: null,
    licenseOfflineSince: 0,
  })
  offlineBlocked = false
  minVersionBlocked = false
  clearRevoked()
  return had
}

/** 清空内存态（测试隔离用） */
export function _resetEntitlementForTests(): void {
  backend = null
  activating = false
  verifyState = 'ok'
  pluginVersion = ''
  offlineBlocked = false
  minVersionBlocked = false
  memory = { ...RECORD_DEFAULTS }
  payload = null
  loaded = false
}
