/* ============================================================
 * 在线授权服务地址配置（src/license/license-config.ts，纯核心）
 *
 * 授权服务不写死在包里：先拉三条源上的 `docs/license.json` 取当前 apiBase，
 * 拉不到再退回内置默认地址。这样服务换域名 / 改端口时，老用户不用发版
 * 也能跟着切。
 *
 * 规整口径：只收 https，去掉末尾斜杠；http、坏地址、超长地址一律丢弃。
 * 配置 24 小时有效，60 秒内不重复拉；并发同一次拉取共享同一个 Promise。
 *
 * 网络通道由平台层注入，本模块不 import obsidian。
 * ============================================================ */

import { fetchFirstValid, proxyUrl, withBust } from './remote-source'

/** 内置兜底地址：三条源都拉不到时用它 */
export const DEFAULT_LICENSE_API_BASE = 'https://baizai.xyz/lic'

/** 配置清单三条源（GitHub 优先，反代之，码云最后） */
export const LICENSE_CONFIG_GITHUB_URL =
  'https://raw.githubusercontent.com/yeshimei/bz-sync/main/docs/license.json'
export const LICENSE_CONFIG_GITEE_URL =
  'https://gitee.com/ntbl/bz-sync/raw/main/docs/license.json'

const CONFIG_RECHECK_GAP_MS = 60 * 1000

/** 配置拉取通道：返回响应文本（JSON），拿不到返回 null */
export type LicenseConfigHttp = (url: string, timeoutMs: number) => Promise<string | null>

let http: LicenseConfigHttp | null = null
let current = normalizeApiBase(DEFAULT_LICENSE_API_BASE)
let fetchedAt = 0
let inflight: Promise<{ ok: boolean; apiBase: string }> | null = null

/** 规整一个候选地址：只收 https，去掉末尾斜杠；不合法返回空串 */
export function normalizeApiBase(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed.length > 200) return ''
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:' || !url.hostname) return ''
    if (url.search || url.hash) return ''
  } catch {
    return ''
  }
  return trimmed
}

/** 当前生效的 apiBase（已经过规整；默认兜底） */
export function currentLicenseApiBase(): string {
  return current
}

/** 测试 / 重连兜底用：直接切到某条已规整的地址，返回是否生效 */
export function setLicenseApiBase(base: string): string {
  const next = normalizeApiBase(base)
  if (next) current = next
  return current
}

/** 从一段配置文本里取出 apiBase；解析失败 / 不合法返回空串 */
export function parseLicenseConfig(text: string): string {
  if (typeof text !== 'string' || !text.trim()) return ''
  try {
    const data = JSON.parse(text) as { apiBase?: unknown }
    return normalizeApiBase(data?.apiBase)
  } catch {
    return ''
  }
}

/** 注入拉取通道（平台层在启动时接） */
export function setLicenseConfigHttp(fn: LicenseConfigHttp | null): void {
  http = fn
}

function configUrls(source: 'github' | 'proxy' | 'gitee'): string {
  switch (source) {
    case 'github':
      return withBust(LICENSE_CONFIG_GITHUB_URL)
    case 'proxy':
      return withBust(proxyUrl(LICENSE_CONFIG_GITHUB_URL))
    case 'gitee':
      return withBust(LICENSE_CONFIG_GITEE_URL)
  }
}

/**
 * 拉取并切换生效地址。
 *
 * 24h TTL：T+1 直接返回当前；60s 内并发共享同一次在飞请求。
 * 拉不到保留上一条（或默认）——授权不可达走离线宽限，不该因为配置拉不到
 * 就把地址清空。
 */
export async function refreshLicenseApiConfig(opts: { gapMs?: number; now?: number } = {}): Promise<{
  ok: boolean
  apiBase: string
}> {
  const now = opts.now ?? Date.now()
  const gapMs = opts.gapMs ?? CONFIG_RECHECK_GAP_MS
  if (http && fetchedAt && now - fetchedAt < gapMs) {
    return { ok: true, apiBase: current }
  }
  if (inflight) return inflight
  if (!http) return { ok: false, apiBase: current }

  inflight = (async () => {
    const picked = await fetchFirstValid(
      async (source, timeoutMs) => http!(configUrls(source), timeoutMs),
      (text) => Boolean(parseLicenseConfig(text)),
    )
    if (picked) {
      const base = parseLicenseConfig(picked.text)
      if (base) {
        current = base
        fetchedAt = now
        return { ok: true, apiBase: current }
      }
    }
    return { ok: false, apiBase: current }
  })()

  try {
    return await inflight
  } finally {
    inflight = null
  }
}

/** 配置拉取时间（毫秒，0 = 还没拉过） */
export function licenseConfigFetchedAt(): number {
  return fetchedAt
}

/** 清空内存态（测试隔离用） */
export function _resetLicenseConfigForTests(): void {
  current = normalizeApiBase(DEFAULT_LICENSE_API_BASE)
  fetchedAt = 0
  inflight = null
  http = null
}
