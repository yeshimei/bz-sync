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
let lastAttemptAt = 0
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

export interface RefreshConfigOpts {
  /** 距上次尝试不足该间隔（毫秒）就跳过；0 = 每次都拉。缺省 60 秒 */
  gapMs?: number
  /** 单源超时，缺省 15 秒 */
  timeoutMs?: number
  /** 整个功能的总预算，缺省 45 秒 */
  budgetMs?: number
  /** 当前时刻（测试注入），缺省 Date.now() */
  now?: number
}

/**
 * 拉取并切换生效地址（口径对齐 bz Reader 的 refreshLicenseApiConfig）。
 *
 * - gapMs > 0：距上次**尝试**不足间隔就跳过，返回 ok:false（没拉，不算失败）；
 * - gapMs = 0：强制刷新；若上一次还在路上，最多等 budgetMs（缺省 6 秒）就先返回，
 *   迟到的结果仍会在模块里生效（激活流程不能被配置请求卡死）；
 * - 单源超时 / 总预算按 opts 传给三源取数，激活重试用 4s / 6s 档。
 * 拉不到保留上一条（或默认）——授权不可达走离线宽限，不该因为配置拉不到
 * 就把地址清空。
 */
export async function refreshLicenseApiConfig(opts: RefreshConfigOpts = {}): Promise<{
  ok: boolean
  apiBase: string
}> {
  const now = opts.now ?? Date.now()
  const gap = opts.gapMs ?? CONFIG_RECHECK_GAP_MS
  if (gap > 0 && lastAttemptAt > 0 && now - lastAttemptAt < gap) {
    return { ok: false, apiBase: current }
  }
  if (inflight) {
    if (gap > 0) return inflight
    const currentFlight = inflight
    const wait = opts.budgetMs ?? 6000
    /* gap=0 的强制刷新撞上在飞：最多等 budgetMs 就先返回（迟到的结果仍会在模块里生效）。
       没有 window 的环境（node 单测）不等，直接放行。 */
    if (typeof window === 'undefined') return { ok: false, apiBase: current }
    return await new Promise((resolve) => {
      const timer = window.setTimeout(() => resolve({ ok: false, apiBase: current }), wait)
      currentFlight.then(
        (r) => {
          window.clearTimeout(timer)
          resolve(r)
        },
        () => {
          window.clearTimeout(timer)
          resolve({ ok: false, apiBase: current })
        },
      )
    })
  }
  if (!http) return { ok: false, apiBase: current }
  lastAttemptAt = now
  const fetchHttp = http

  inflight = (async () => {
    const picked = await fetchFirstValid(
      async (source, timeoutMs) => fetchHttp(configUrls(source), timeoutMs),
      (text) => Boolean(parseLicenseConfig(text)),
      { timeoutMs: opts.timeoutMs, budgetMs: opts.budgetMs },
    )
    if (picked) {
      const base = parseLicenseConfig(picked.text)
      if (base) {
        current = base
        fetchedAt = Date.now()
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
  lastAttemptAt = 0
  inflight = null
  http = null
}
