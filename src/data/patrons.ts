/* ============================================================
 * 支持者名单数据层（src/data/patrons.ts，纯核心）
 *
 * 远程拉取 bz 主仓 docs/patrons.json，三源 + 24h 缓存；拉不到回退包内
 * 内置快照（发版脚本生成，当前为空表安全默认）。
 *
 * 条目口径（对照 bz/docs/patrons.json）：
 *   name       昵称；customName 有值时优先展示 customName
 *   amount     档位标识（patron / sponsor / 其他金额串）
 *   date       捐赠日期 ISO（YYYY-MM-DD）
 *   message    留言（可选）
 * ============================================================ */

import { fetchFirstValid, proxyUrl, withBust } from '../license/remote-source'

const PATRONS_GITHUB_URL = 'https://raw.githubusercontent.com/yeshimei/bz/master/docs/patrons.json'
const PATRONS_GITEE_URL = 'https://gitee.com/ntbl/bz/raw/master/docs/patrons.json'

/** 缓存节奏：24h */
export const PATRONS_CACHE_TTL_MS = 24 * 60 * 60 * 1000

export interface Patron {
  name: string
  customName?: string
  amount: string
  date: string
  message?: string
}

export type PatronsStatus = 'idle' | 'loading' | 'ready' | 'failed'

export type PatronsHttp = (url: string, timeoutMs: number) => Promise<string | null>

export interface PatronsBackend {
  read(): unknown
  write(patch: Record<string, unknown>): void
}

/** 内置兜底快照（发版脚本生成；空表不拦也不列） */
export const BUILTIN_PATRONS: readonly Patron[] = []

let http: PatronsHttp | null = null
let backend: PatronsBackend | null = null
let status: PatronsStatus = 'idle'
let fetchedAt = 0
let memory: Patron[] = []
let loaded = false

type Listener = () => void
const listeners = new Set<Listener>()

export function setPatronsHttp(fn: PatronsHttp | null): void {
  http = fn
}

export function setPatronsBackend(b: PatronsBackend | null): void {
  backend = b
}

export function onPatronsChange(fn: Listener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function notify(): void {
  for (const fn of listeners) fn()
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/** 展示名：customName 优先，否则原名 */
export function patronDisplayName(patron: Patron): string {
  return str(patron.customName) || patron.name
}

function normalizePatron(raw: unknown): Patron | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const name = str(o.name)
  if (!name) return null
  const patron: Patron = {
    name,
    amount: str(o.amount) || 'patron',
    date: str(o.date),
  }
  const customName = str(o.customName)
  if (customName) patron.customName = customName
  const message = str(o.message)
  if (message) patron.message = message
  return patron
}

/** 解析远程名单；结构不合法返回空数组 */
export function parsePatrons(raw: unknown): Patron[] {
  if (!raw || typeof raw !== 'object') return []
  const list = (raw as Record<string, unknown>).patrons
  if (!Array.isArray(list)) return []
  return list.map(normalizePatron).filter((x): x is Patron => x !== null)
}

function patronsUrls(source: 'github' | 'proxy' | 'gitee'): string {
  switch (source) {
    case 'github':
      return withBust(PATRONS_GITHUB_URL)
    case 'proxy':
      return withBust(proxyUrl(PATRONS_GITHUB_URL))
    case 'gitee':
      return withBust(PATRONS_GITEE_URL)
  }
}

function sortDesc(list: Patron[]): Patron[] {
  return [...list].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
}

function loadCache(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = backend?.read() as { patrons?: Patron[]; patronsFetchedAt?: number } | null
    if (raw?.patrons) memory = parsePatrons(raw)
    if (typeof raw?.patronsFetchedAt === 'number') fetchedAt = raw.patronsFetchedAt
  } catch {
    memory = []
  }
}

/** 当前名单：远程 / 缓存优先，空则内置快照；按日期倒序 */
export function currentPatrons(): Patron[] {
  loadCache()
  return sortDesc(memory.length ? memory : [...BUILTIN_PATRONS])
}

/** 支持者人数（去重口径：按展示名） */
export function patronCount(): number {
  const names = new Set(currentPatrons().map(patronDisplayName))
  return names.size
}

export function patronsStatus(): PatronsStatus {
  return status
}

export function patronsFetchedAt(): number {
  return fetchedAt
}

/** 刷新远程名单；24h 节奏，force 跳过；拉不到保留缓存 / 内置快照 */
export async function refreshPatrons(opts: { force?: boolean; now?: number } = {}): Promise<boolean> {
  const now = opts.now ?? Date.now()
  loadCache()
  if (!opts.force && fetchedAt && now - fetchedAt < PATRONS_CACHE_TTL_MS) return true
  if (!http) {
    status = 'failed'
    return false
  }
  status = 'loading'
  const picked = await fetchFirstValid(
    async (source, timeoutMs) => http!(patronsUrls(source), timeoutMs),
    (text) => {
      try {
        return parsePatrons(JSON.parse(text)).length > 0
      } catch {
        return false
      }
    },
  )
  if (!picked) {
    status = 'failed'
    return false
  }
  try {
    memory = parsePatrons(JSON.parse(picked.text))
    fetchedAt = now
    status = 'ready'
    try {
      backend?.write({ patrons: memory, patronsFetchedAt: now })
    } catch {
      /* 落盘失败不影响本次展示 */
    }
    notify()
    return true
  } catch {
    status = 'failed'
    return false
  }
}

/** 清空内存态（测试隔离用） */
export function _resetPatronsForTests(): void {
  http = null
  backend = null
  status = 'idle'
  fetchedAt = 0
  memory = []
  loaded = false
  listeners.clear()
}
