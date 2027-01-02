/* ============================================================
 * 停用名单核对（src/license/revoked.ts，纯核心）
 *
 * 名单是公开文件，但必须验签：否则代理 / 机场塞一份假名单就能把付费用户
 * 全打回基础版，那是比盗版更糟的事故。在线名单三源拉取 + 验签，
 * 验不过整条丢弃；三条源都失败时回退到包内内置快照（revoked-builtin）。
 *
 * 匹配口径（双轨，兼容新老码）：
 *   新码 —— payload.id 大写，名单 ids 里命中；
 *   旧码 —— 完整激活码 sha256 前 16 位，名单 hashes 里命中。
 *
 * 缓存：最近一次在线名单落进 data.json 的 revokedCache；重启先用本地缓存
 * 快判，后台再按节奏拉新。名单拿不到时，本地缓存仍可用来拦已停用的码；
 * 缓存也没有才回退内置快照。
 * ============================================================ */

import { b64urlToBytes, verifySignedBytes, parseLicense } from './verify'
import { BUILTIN_REVOKED_HASHES, BUILTIN_REVOKED_IDS, BUILTIN_REVOKED_UPDATED_AT } from './revoked-builtin'
import { fetchFirstValid, proxyUrl, withBust } from './remote-source'

/** 在线名单三源（GitHub 优先，反代之，码云最后） */
const REVOKED_GITHUB_URL =
  'https://raw.githubusercontent.com/yeshimei/bz-sync/main/docs/revoked.json'
const REVOKED_GITEE_URL = 'https://gitee.com/ntbl/bz-sync/raw/main/docs/revoked.json'

/** 名单拉取通道：返回文本，拿不到返回 null */
export type RevokedHttp = (url: string, timeoutMs: number) => Promise<string | null>

export interface RevokedCache {
  fetchedAt: number
  updatedAt: number
  ids: string[]
  hashes: string[]
  /** 验签原始签名（base64url），留档便于排查 */
  sig: string
}

/** 落盘后端：read 读 data.json，write 合并补丁；测试用内存替身 */
export interface RevokedBackend {
  read(): unknown
  write(patch: Record<string, unknown>): void
}

export type RevokedVerdict = 'clear' | 'hit' | 'unknown' | 'skipped'

/** 名单新鲜度：24h 内不强制重拉；force 可跳过节奏直接复核 */
export const REVOKED_CACHE_TTL_MS = 24 * 60 * 60 * 1000

let http: RevokedHttp | null = null
let backend: RevokedBackend | null = null
let cache: RevokedCache | null = null
let loaded = false
let hitCode = ''
let checkedAt = 0
/** 上次核对失败的原因（内存态，设置页「核对失败」分文案用）；核对成功即清零 */
let lastFailure: 'offline' | 'source' | null = null

function offlineNow(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false
  } catch {
    return false
  }
}

/** 上次核对失败的原因：offline = 本机没网；source = 源回了但不可用 / 超时；null = 没失败 */
export function revokedLastFailure(): 'offline' | 'source' | null {
  return lastFailure
}

const EMPTY_CACHE: RevokedCache = { fetchedAt: 0, updatedAt: 0, ids: [], hashes: [], sig: '' }

export function setRevokedHttp(fn: RevokedHttp | null): void {
  http = fn
}

export function setRevokedBackend(b: RevokedBackend | null): void {
  backend = b
}

function loadCache(): RevokedCache {
  if (loaded) return cache ?? EMPTY_CACHE
  loaded = true
  try {
    const raw = backend?.read() as { revokedCache?: Partial<RevokedCache> } | null
    const c = raw?.revokedCache
    if (c && typeof c === 'object') {
      cache = {
        fetchedAt: Number(c.fetchedAt) || 0,
        updatedAt: Number(c.updatedAt) || 0,
        ids: Array.isArray(c.ids) ? c.ids.map(String) : [],
        hashes: Array.isArray(c.hashes) ? c.hashes.map(String) : [],
        sig: typeof c.sig === 'string' ? c.sig : '',
      }
    }
  } catch {
    cache = null
  }
  return cache ?? EMPTY_CACHE
}

function persistCache(): void {
  if (!cache) return
  try {
    backend?.write({ revokedCache: cache })
  } catch {
    /* 落盘失败不影响本次判定，下次启动再补 */
  }
}

async function sha256Prefix16(code: string): Promise<string> {
  const data = new TextEncoder().encode(code)
  const digest = await crypto.subtle.digest('SHA-256', data)
  const bytes = new Uint8Array(digest)
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return hex.slice(0, 16)
}

/** 内置快照命中：只在快照更新时间有效时参与；空快照不拦任何码 */
export async function builtinRevokedHit(code: string): Promise<boolean> {
  if (!code.trim()) return false
  if (!BUILTIN_REVOKED_IDS.length && !BUILTIN_REVOKED_HASHES.length) return false
  const parsed = parseLicense(code)
  if (parsed?.payload.id) {
    const id = String(parsed.payload.id).toUpperCase()
    if (BUILTIN_REVOKED_IDS.includes(id)) return true
  }
  const hash = await sha256Prefix16(code)
  return BUILTIN_REVOKED_HASHES.includes(hash)
}

/** 解析在线名单；验签不过返回 null（整条丢弃，不混入缓存） */
async function parseRevokedDoc(text: string): Promise<RevokedCache | null> {
  if (typeof text !== 'string' || !text.trim()) return null
  let doc: { v?: unknown; updatedAt?: unknown; ids?: unknown; hashes?: unknown; sig?: unknown }
  try {
    doc = JSON.parse(text) as typeof doc
  } catch {
    return null
  }
  if (!doc || doc.v !== 1) return null
  const ids = Array.isArray(doc.ids) ? doc.ids.map((x) => String(x).toUpperCase()) : []
  const hashes = Array.isArray(doc.hashes) ? doc.hashes.map((x) => String(x).toLowerCase()) : []
  const sig = typeof doc.sig === 'string' ? doc.sig : ''
  const updatedAt = Number(doc.updatedAt) || 0
  if (!sig || (!ids.length && !hashes.length)) return null

  /* 签名文本口径与作者侧签名脚本对齐：数组先归一化大小写再排序，
     作者手改名单时条目顺序无关；bzs-revoked\n<v>\n<updatedAt>\n<ids>\n<hashes> */
  const sortedIds = [...ids].sort()
  const sortedHashes = [...hashes].sort()
  const signText = ['bzs-revoked', String(doc.v), String(updatedAt), sortedIds.join(','), sortedHashes.join(',')].join('\n')
  const bytes = new TextEncoder().encode(signText)
  let sigBytes: Uint8Array
  try {
    sigBytes = b64urlToBytes(sig)
  } catch {
    return null
  }
  const valid = await verifySignedBytes(bytes, sigBytes)
  if (!valid) return null
  return { fetchedAt: Date.now(), updatedAt, ids, hashes, sig }
}

function revokedUrls(source: 'github' | 'proxy' | 'gitee'): string {
  switch (source) {
    case 'github':
      return withBust(REVOKED_GITHUB_URL)
    case 'proxy':
      return withBust(proxyUrl(REVOKED_GITHUB_URL))
    case 'gitee':
      return withBust(REVOKED_GITEE_URL)
  }
}

/** 拉一份新名单（三源 + 验签）；成功写缓存，失败保留旧缓存 */
export async function refreshRevokedList(opts: { force?: boolean; now?: number } = {}): Promise<boolean> {
  const now = opts.now ?? Date.now()
  const current = loadCache()
  const stale = now - current.fetchedAt >= REVOKED_CACHE_TTL_MS
  if (!opts.force && !stale && current.fetchedAt > 0) return true
  if (!http) {
    lastFailure = offlineNow() ? 'offline' : 'source'
    return false
  }
  const picked = await fetchFirstValid(
    async (source, timeoutMs) => http!(revokedUrls(source), timeoutMs),
    (text) => text.includes('"sig"'),
  )
  if (!picked) {
    lastFailure = offlineNow() ? 'offline' : 'source'
    return false
  }
  const next = await parseRevokedDoc(picked.text)
  if (!next) {
    /* 拿到了正文但验签 / 解析不过：按源不可用处理，不拿旧缓存结果当「这次成功」 */
    lastFailure = 'source'
    return false
  }
  lastFailure = null
  cache = next
  persistCache()
  return true
}

/** 本地名单（缓存或内置快照）里是否命中；返回 unknown 表示本地没有任何可判的依据 */
async function localHit(code: string, cacheData: RevokedCache): Promise<RevokedVerdict> {
  if (cacheData.ids.length || cacheData.hashes.length) {
    const parsed = parseLicense(code)
    if (parsed?.payload.id) {
      if (cacheData.ids.includes(String(parsed.payload.id).toUpperCase())) return 'hit'
    }
    const hash = await sha256Prefix16(code)
    if (cacheData.hashes.includes(hash)) return 'hit'
    return 'clear'
  }
  if (await builtinRevokedHit(code)) return 'hit'
  return 'unknown'
}

/**
 * 核对一枚码是否停用。
 *
 * 先走本地缓存快判；缓存过期 / 为空时后台刷新名单。`force` 强制复核。
 * 网络不可达时不把 clear 当结论：本地有缓存就按缓存，本地没有才 unknown。
 */
export async function checkRevoked(
  code: string,
  opts: { force?: boolean; now?: number } = {},
): Promise<RevokedVerdict> {
  const now = opts.now ?? Date.now()
  if (!code.trim()) return 'skipped'
  const cacheData = loadCache()

  await refreshRevokedList({ force: opts.force, now })

  const verdict = await localHit(code, cache ?? cacheData)
  checkedAt = now
  if (verdict === 'hit') hitCode = code
  return verdict
}

/**
 * 判停用：记下这枚码已停用（来源：服务端在线结论 / 旧停用名单）。
 *
 * 只动内存标记，**不往名单缓存里塞 id**——服务端封禁是可逆的（解封后
 * 在线核对确认即恢复），塞进缓存会变成永远清不掉的本地黑名单。
 * 落盘的停用标记由 entitlement（licenseRevoked）负责。
 */
export function markRevoked(code: string, now: number = Date.now()): void {
  if (!code.trim()) return
  hitCode = code.trim()
  checkedAt = now
}

/** 在线 / 名单核对成功：记核对时刻，清上次失败原因 */
export function markRevokedChecked(now: number = Date.now()): void {
  checkedAt = Number.isFinite(now) && now > 0 ? now : Date.now()
  lastFailure = null
}

/** 清除停用标记（换码 / 解除绑定走测试路径） */
export function clearRevoked(): void {
  hitCode = ''
  checkedAt = 0
}

/** 最近一次判定命中的码（脱敏由调用方处理） */
export function revokedCode(): string {
  return hitCode
}

/** 最近一次名单核对时间（毫秒，0 = 没核过） */
export function revokedCheckedAt(): number {
  return checkedAt
}

/** 内置快照版本号（排查用） */
export function builtinRevokedUpdatedAt(): number {
  return BUILTIN_REVOKED_UPDATED_AT
}

/** 清空内存态（测试隔离用） */
export function _resetRevokedForTests(): void {
  http = null
  backend = null
  cache = null
  loaded = false
  hitCode = ''
  checkedAt = 0
  lastFailure = null
}
