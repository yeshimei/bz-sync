/* ============================================================
 * 插件更新检查（src/license/plugin-update.ts，纯核心）
 *
 * 三路查最新版本：GitHub releases API → gh-proxy 反代 → Gitee releases API。
 * 24h 节奏：到点才拉；已通知过的版本不再重复弹（notified 记录）。
 * 不在这里做下载 / 安装，只回最新版本号与是否有更新。
 *
 * 版本号比较按数字段切分（1.44.12 > 1.44.9）；tag_name 前导 v 去掉。
 * 网络通道由平台层注入，本模块不 import obsidian。
 * ============================================================ */

import { fetchFirstValid, proxyUrl, withBust } from './remote-source'

/** 更新检查节奏：24h */
export const UPDATE_CHECK_GAP_MS = 24 * 60 * 60 * 1000

const UPDATE_GITHUB_API = 'https://api.github.com/repos/yeshimei/bz-sync/releases/latest'
const UPDATE_GITEE_API = 'https://gitee.com/api/v5/repos/ntbl/bz-sync/releases/latest'

export interface UpdateState {
  /** 最近一次检查时间（毫秒，0 = 没查过） */
  checkedAt: number
  /** 最近一次查到的最新版本号（'' = 没拿到） */
  latest: string
  /** 已经通知过的版本号（不重复弹） */
  notified: string
}

export interface UpdateBackend {
  read(): unknown
  write(patch: Record<string, unknown>): void
}

export type UpdateHttp = (url: string, timeoutMs: number) => Promise<string | null>

let http: UpdateHttp | null = null
let backend: UpdateBackend | null = null
let memory: UpdateState = { checkedAt: 0, latest: '', notified: '' }
let loaded = false

export function setUpdateHttp(fn: UpdateHttp | null): void {
  http = fn
}

export function setUpdateBackend(b: UpdateBackend | null): void {
  backend = b
  loaded = false
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0
}

function load(): UpdateState {
  if (loaded) return memory
  loaded = true
  const raw = backend?.read() as { updateState?: Partial<UpdateState> } | null
  const s = raw?.updateState
  memory = {
    checkedAt: num(s?.checkedAt),
    latest: typeof s?.latest === 'string' ? s.latest : '',
    notified: typeof s?.notified === 'string' ? s.notified : '',
  }
  return memory
}

function persist(patch: Partial<UpdateState>): void {
  memory = { ...memory, ...patch }
  try {
    backend?.write({ updateState: memory })
  } catch {
    /* 落盘失败不影响本次检查 */
  }
}

/** 版本号比较：a > b 返回 1，a < b 返回 -1，相等 0 */
export function compareVersions(a: string, b: string): 1 | 0 | -1 {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((x) => Number(x) || 0)
  const pb = String(b || '').replace(/^v/i, '').split('.').map((x) => Number(x) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0
    const y = pb[i] ?? 0
    if (x > y) return 1
    if (x < y) return -1
  }
  return 0
}

/** 从 releases 响应里取版本号；结构不认识返回 null */
export function versionFromRelease(json: unknown): string | null {
  if (!json || typeof json !== 'object') return null
  const tag = (json as Record<string, unknown>).tag_name
  if (typeof tag !== 'string') return null
  const clean = tag.trim().replace(/^v/i, '')
  return /^\d+(\.\d+)*$/.test(clean) ? clean : null
}

/** 版本号是否合法 */
export function isValidVersion(v: string): boolean {
  return /^\d+(\.\d+)*$/.test(String(v || ''))
}

/** 到没到下一次检查时间 */
export function shouldCheck(state: UpdateState, now: number, gapMs: number = UPDATE_CHECK_GAP_MS): boolean {
  return state.checkedAt <= 0 || now - state.checkedAt >= gapMs
}

/** current 落后于 latest 时返回 true */
export function hasUpdate(current: string, latest: string): boolean {
  if (!isValidVersion(current) || !isValidVersion(latest)) return false
  return compareVersions(current, latest) < 0
}

/** 该版本是否需要弹通知（有更新且没通知过） */
export function shouldNotify(state: UpdateState, current: string, latest: string): boolean {
  return Boolean(hasUpdate(current, latest)) && state.notified !== latest
}

function updateUrls(source: 'github' | 'proxy' | 'gitee'): string {
  switch (source) {
    case 'github':
      return withBust(UPDATE_GITHUB_API)
    case 'proxy':
      return withBust(proxyUrl(UPDATE_GITHUB_API))
    case 'gitee':
      return withBust(UPDATE_GITEE_API)
  }
}

/** 三路拉最新版本号；全失败返回 null（保留上一次记录） */
export async function fetchLatestVersion(timeoutMs?: number): Promise<string | null> {
  if (!http) return null
  const picked = await fetchFirstValid(
    async (source, timeout) => http!(updateUrls(source), timeout),
    (text) => {
      try {
        return versionFromRelease(JSON.parse(text)) !== null
      } catch {
        return false
      }
    },
    { timeoutMs },
  )
  if (!picked) return null
  try {
    return versionFromRelease(JSON.parse(picked.text))
  } catch {
    return null
  }
}

/**
 * 按节奏确保最新版本号是新的：到点才拉；拉到就落盘。
 * 返回当前记录的最新版本号（可能是上次缓存）。
 */
export async function ensureLatestVersion(current: string, now: number = Date.now()): Promise<string> {
  const state = load()
  if (!shouldCheck(state, now)) return state.latest
  const latest = await fetchLatestVersion()
  if (latest) {
    persist({ checkedAt: now, latest })
  } else {
    persist({ checkedAt: now })
  }
  void current
  return latest ?? state.latest
}

/** 强制立刻查一次（忽略 24h 节奏） */
export async function checkLatestVersionNow(current: string, now: number = Date.now()): Promise<string | null> {
  const latest = await fetchLatestVersion()
  if (latest) persist({ checkedAt: now, latest })
  void current
  return latest
}

/** 标记某版本已通知过（不再重复弹） */
export function dismissUpdate(latest: string): void {
  if (!latest) return
  persist({ notified: latest })
}

/** 当前检查记录（只读副本） */
export function updateState(): UpdateState {
  return { ...load() }
}

/** 清空内存态（测试隔离用） */
export function _resetUpdateForTests(): void {
  http = null
  backend = null
  memory = { checkedAt: 0, latest: '', notified: '' }
  loaded = false
}
