/* ============================================================
 * 授权服务在线接口（src/license/license-api.ts，纯核心）
 *
 * 对接服务端 app.py 的四条路由（以实际路由为准）：
 *   GET  /v1/health  探活 + 服务器时间 + 最新版本号
 *   GET  /v1/config?product=sync  策略（宽限天数、核对间隔、停用是否强制等）
 *   POST /v1/activate 激活 / 补录：记设备、回策略、回公告
 *   POST /v1/check   复核：是否停用 / 过期 / 设备超限，回公告
 * 另两条兼容路由：
 *   POST /v1/backfill   老版本旧码在线回填补录
 *   POST /v1/deactivate 解绑当前设备位

 *
 * 失败口径：网络层异常一律折算成 `{ ok:false, error:'offline' }`，
 * 不抛给调用方；HTTP 非 2xx 的业务错误码原样保留，由 entitlement 分类。
 *
 * 网络通道由平台层注入，本模块不 import obsidian。
 * ============================================================ */

import { currentLicenseApiBase } from './license-config'

/** 请求通道：平台层 license-http 接。返回 null = 通道不可达 */
export interface LicenseApiHttp {
  get(url: string, timeoutMs: number): Promise<{ status: number; json: unknown } | null>
  post(
    url: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{ status: number; json: unknown } | null>
}

let http: LicenseApiHttp | null = null

export function setLicenseApiHttp(fn: LicenseApiHttp | null): void {
  http = fn
}

export const API_TIMEOUT_MS = 15_000

export interface LicenseApiMeta {
  installId: string
  plugin: 'sync'
  vaultId?: string
  vaultLabel?: string
  platform: 'desktop' | 'mobile'
  os: string
  pluginVersion: string
  obsidianVersion: string
  locale: string
  tz: string
}

/** 组装每次请求都带的环境 meta；设备指纹由 main.ts 生成后传入 */
export function licenseApiMeta(
  installId: string,
  pluginVersion: string,
  vaultId: string,
  vaultLabel: string,
  platform: 'desktop' | 'mobile',
  os: string,
  obsidianVersion: string,
  locale: string,
  tz: string,
): LicenseApiMeta {
  return {
    installId,
    plugin: 'sync',
    vaultId: vaultId || undefined,
    vaultLabel: vaultLabel || undefined,
    platform,
    os,
    pluginVersion,
    obsidianVersion,
    locale,
    tz,
  }
}

export interface LicensePolicy {
  version: number
  requireOnlineActivation: boolean
  offlineGraceDays: number
  enforceRevocation: boolean
  announcementsEnabled: boolean
  backfillEnabled: boolean
  checkIntervalHours: number
  minPluginVersion: string
}

/**
 * 策略归一：缺字段补默认；非对象返回 undefined。
 *
 * 默认口径与 bz Reader 的 asPolicy 完全一致：offlineGraceDays 缺省 / 非法 = 0
 * （不限制离线时长），checkIntervalHours 缺省 / 非法 = 6 小时。
 */
export function normalizePolicy(raw: unknown): LicensePolicy | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const p = raw as Partial<LicensePolicy>
  return {
    version: Number(p.version) || 1,
    requireOnlineActivation: p.requireOnlineActivation !== false,
    offlineGraceDays: Number(p.offlineGraceDays) || 0,
    enforceRevocation: p.enforceRevocation !== false,
    announcementsEnabled: p.announcementsEnabled !== false,
    backfillEnabled: p.backfillEnabled !== false,
    checkIntervalHours: Number(p.checkIntervalHours) || 6,
    minPluginVersion: typeof p.minPluginVersion === 'string' ? p.minPluginVersion : '',
  }
}

export type NoticeSeverity = 'info' | 'warning' | 'error'

export interface LicenseNotice {
  id: string
  severity: NoticeSeverity
  title: string
  body: string
  actionLabel: string
  actionUrl: string
  dismissible: boolean
  once: boolean
  priority: number
}

export interface LicenseApiResult {
  ok: boolean
  error?: string
  status?: string
  known?: boolean
  activated?: boolean
  used?: number
  maxAct?: number
  codeId?: string
  revoked?: boolean
  plan?: string
  exp?: number
  legacy?: boolean
  legacyOver?: boolean
  policy?: LicensePolicy
  notices?: LicenseNotice[]
  notice?: LicenseNotice
  serverTime?: string
}

function safeStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/** 公告动作地址白名单：https 或 qq-group 唤起协议；其余一律丢弃 */
function sanitizeActionUrl(raw: unknown): string {
  const v = safeStr(raw)
  if (!v) return ''
  if (/^https:\/\//i.test(v)) return v
  if (/^qq-group:\d+$/i.test(v)) return v
  return ''
}

function normalizeNotice(raw: unknown): LicenseNotice | null {
  if (!raw || typeof raw !== 'object') return null
  const n = raw as Partial<LicenseNotice>
  const id = safeStr(n.id)
  if (!id) return null
  const severity: NoticeSeverity =
    n.severity === 'warning' || n.severity === 'error' ? n.severity : 'info'
  return {
    id,
    severity,
    title: safeStr(n.title) || 'bz sync',
    body: safeStr(n.body),
    actionLabel: safeStr(n.actionLabel),
    actionUrl: sanitizeActionUrl(n.actionUrl),
    dismissible: n.dismissible !== false,
    once: n.once !== false,
    priority: Number.isFinite(Number(n.priority)) ? Number(n.priority) : 0,
  }
}

function normalizeNotices(raw: unknown): LicenseNotice[] {
  if (!Array.isArray(raw)) return []
  return raw.map(normalizeNotice).filter((n): n is LicenseNotice => n !== null)
}

function baseUrl(path: string): string {
  return `${currentLicenseApiBase().replace(/\/+$/, '')}${path}`
}

function readJson(status: number, json: unknown): LicenseApiResult {
  const data = (json ?? {}) as Record<string, unknown>
  const policy = normalizePolicy(data.policy)
  const notices = normalizeNotices(data.notices)
  const notice = normalizeNotice(data.notice)
  const ok2xx = status >= 200 && status < 300
  /* 与 bz Reader 的 post() 同一套错误归类：
     · 业务错误码（data.error）原样保留；
     · 非 2xx 且没给错误码：5xx → server_error，其余 → http_<状态码>；
     · 2xx 但 ok !== true（坏 JSON / 反代错误页 / 无关 JSON）→ server_error，
       不能把「没有结论」当成成功。 */
  let error = safeStr(data.error)
  if (!error && !ok2xx) error = status >= 500 ? 'server_error' : `http_${status}`
  if (!error && data.ok !== true) error = 'server_error'
  const ok = ok2xx && data.ok === true && !error
  return {
    ok,
    error: error || undefined,
    status: safeStr(data.status) || undefined,
    known: typeof data.known === 'boolean' ? data.known : undefined,
    activated: typeof data.activated === 'boolean' ? data.activated : undefined,
    used: Number.isFinite(Number(data.used)) ? Number(data.used) : undefined,
    maxAct: Number.isFinite(Number(data.maxAct)) ? Number(data.maxAct) : undefined,
    codeId: safeStr(data.codeId) || undefined,
    revoked: data.revoked === true,
    plan: safeStr(data.plan) || undefined,
    exp: Number.isFinite(Number(data.exp)) ? Number(data.exp) : undefined,
    legacy: data.legacy === true,
    legacyOver: data.legacyOver === true,
    policy,
    notices: notices.length ? notices : undefined,
    notice: notice ?? undefined,
    serverTime: safeStr(data.serverTime) || undefined,
  }
}

function offlineResult(): LicenseApiResult {
  return { ok: false, error: 'offline' }
}

/** 通道抛错归类：平台层用 `new Error('timeout')` 区分超时，其余一律算离线 */
function transportError(error: unknown): LicenseApiResult {
  const msg = error instanceof Error ? error.message : ''
  return { ok: false, error: msg === 'timeout' ? 'timeout' : 'offline' }
}

async function postJson(path: string, body: Record<string, unknown>): Promise<LicenseApiResult> {
  if (!http) return offlineResult()
  let res: { status: number; json: unknown } | null
  try {
    res = await http.post(baseUrl(path), body, API_TIMEOUT_MS)
  } catch (error) {
    return transportError(error)
  }
  if (!res) return offlineResult()
  return readJson(res.status, res.json)
}

async function getJson(path: string): Promise<LicenseApiResult> {
  if (!http) return offlineResult()
  let res: { status: number; json: unknown } | null
  try {
    res = await http.get(baseUrl(path), API_TIMEOUT_MS)
  } catch (error) {
    return transportError(error)
  }
  if (!res) return offlineResult()
  return readJson(res.status, res.json)
}

/** 激活：POST /v1/activate。码本地验签通过后再调 */
export function activateOnline(code: string, meta: LicenseApiMeta): Promise<LicenseApiResult> {
  return postJson('/v1/activate', { code, ...meta })
}

/** 复核：POST /v1/check */
export function checkOnline(code: string, meta: LicenseApiMeta): Promise<LicenseApiResult> {
  return postJson('/v1/check', { code, ...meta })
}

/** 旧码回填：POST /v1/backfill（老版本补录设备位） */
export function backfillOnline(code: string, meta: LicenseApiMeta): Promise<LicenseApiResult> {
  return postJson('/v1/backfill', { code, ...meta })
}

/** 解绑：POST /v1/deactivate（释放本机设备位；本地清记录由 entitlement.deactivate 做） */
export function deactivateOnline(code: string, installId: string): Promise<LicenseApiResult> {
  return postJson('/v1/deactivate', { code, installId })
}

/** 探活：GET /v1/health */
export function healthOnline(): Promise<LicenseApiResult> {
  return getJson('/v1/health')
}

/** 拉策略：GET /v1/config?product=sync（服务端与 /v1/policy 兼容） */
export function policyOnline(): Promise<LicenseApiResult> {
  return getJson('/v1/config?product=sync')
}

/** 清空内存态（测试隔离用） */
export function _resetLicenseApiForTests(): void {
  http = null
}
