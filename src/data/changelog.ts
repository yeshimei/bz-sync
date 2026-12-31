/* ============================================================
 * 更新日志数据层（src/data/changelog.ts，纯核心）
 *
 * 更新日志远程拉取（bz 主仓 docs/bzr-data.json 的 syncChangelog 字段），
 * 三源 + 24h 缓存；拉不到时回退包内内置兜底。结构支持中英双语字段：
 * 文案块与公告标题 / 正文都带 { zh, en }。
 *
 * 远程结构（parse 容错：缺字段 / 坏类型不炸，落回空块）：
 *   syncChangelog: [{ version, date, blocks: [{ type:'text'|'link', text, href? }] }]
 *   announcement?: { id, title, body, blocks?, actionLabel?, actionUrl?, severity?, dismissible?, once?, priority? }
 *   qqGroup?: string
 *
 * 网络通道由平台层注入，本模块不 import obsidian。
 * ============================================================ */

import { fetchFirstValid, proxyUrl, withBust } from '../license/remote-source'

/** 远程数据三源（bz 主仓 bzr-data.json） */
const CHANGELOG_GITHUB_URL = 'https://raw.githubusercontent.com/yeshimei/bz/master/docs/bzr-data.json'
const CHANGELOG_GITEE_URL = 'https://gitee.com/ntbl/bz/raw/master/docs/bzr-data.json'

/** 缓存节奏：24h */
export const CHANGELOG_CACHE_TTL_MS = 24 * 60 * 60 * 1000

export interface L10nText {
  zh: string
  en: string
}

export type AnnouncementBlock =
  | { type: 'text'; text: L10nText }
  | { type: 'link'; text: L10nText; href: string }

export interface Announcement {
  id: string
  title: L10nText
  blocks: AnnouncementBlock[]
  severity: 'info' | 'warning' | 'error'
  dismissible: boolean
  once: boolean
  priority: number
}

export interface ChangelogRelease {
  version: string
  date: string
  blocks: AnnouncementBlock[]
}

export interface RemoteExtras {
  qqGroup: string
  announcement: Announcement | null
}

export type ChangelogStatus = 'idle' | 'loading' | 'ready' | 'failed'

export type ChangelogHttp = (url: string, timeoutMs: number) => Promise<string | null>

export interface ChangelogBackend {
  read(): unknown
  write(patch: Record<string, unknown>): void
}

/** 内置兜底：远程全挂时至少给一条当前版本说明 */
export const BUILTIN_CHANGELOG: readonly ChangelogRelease[] = [
  {
    version: '0.1.0',
    date: '',
    blocks: [
      {
        type: 'text',
        text: { zh: '首个公开版本：局域网 / 设备互联同步基础能力', en: 'First public release: LAN and device-to-device sync basics' },
      },
    ],
  },
]

let http: ChangelogHttp | null = null
let backend: ChangelogBackend | null = null
let status: ChangelogStatus = 'idle'
let fetchedAt = 0
let memory: ChangelogRelease[] = []
let extras: RemoteExtras = { qqGroup: '', announcement: null }
let loaded = false

type Listener = () => void
const listeners = new Set<Listener>()

export function setChangelogHttp(fn: ChangelogHttp | null): void {
  http = fn
}

export function setChangelogBackend(b: ChangelogBackend | null): void {
  backend = b
}

export function onChangelogChange(fn: Listener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function notify(): void {
  for (const fn of listeners) fn()
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function l10n(v: unknown): L10nText {
  if (v && typeof v === 'object') {
    const o = v as Partial<L10nText>
    return { zh: str(o.zh), en: str(o.en) || str(o.zh) }
  }
  const s = str(v)
  return { zh: s, en: s }
}

/** 公告动作地址白名单：https 或 qq-group */
function sanitizeHref(raw: unknown): string {
  const v = str(raw)
  if (/^https:\/\//i.test(v)) return v
  if (/^qq-group:\d+$/i.test(v)) return v
  return ''
}

function normalizeBlock(raw: unknown): AnnouncementBlock | null {
  if (!raw || typeof raw !== 'object') return null
  const b = raw as Record<string, unknown>
  const type = b.type === 'link' ? 'link' : 'text'
  const text = l10n(b.text)
  if (type === 'link') {
    const href = sanitizeHref(b.href)
    if (!href) return { type: 'text', text }
    return { type: 'link', text, href }
  }
  return { type: 'text', text }
}

/** 解析远程更新日志；结构不合法返回空数组 */
export function parseSyncChangelog(raw: unknown): ChangelogRelease[] {
  if (!raw || typeof raw !== 'object') return []
  const list = (raw as Record<string, unknown>).syncChangelog
  if (!Array.isArray(list)) return []
  const out: ChangelogRelease[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const version = str(o.version)
    if (!version) continue
    const blocks = Array.isArray(o.blocks)
      ? o.blocks.map(normalizeBlock).filter((x): x is AnnouncementBlock => x !== null)
      : []
    out.push({ version, date: str(o.date), blocks })
  }
  return out
}

function normalizeAnnouncement(raw: unknown): Announcement | null {
  if (!raw || typeof raw !== 'object') return null
  const a = raw as Record<string, unknown>
  const id = str(a.id)
  if (!id) return null
  const blocks = Array.isArray(a.blocks)
    ? a.blocks.map(normalizeBlock).filter((x): x is AnnouncementBlock => x !== null)
    : []
  const severity = a.severity === 'warning' || a.severity === 'error' ? a.severity : 'info'
  return {
    id,
    title: l10n(a.title),
    blocks: blocks.length ? blocks : [{ type: 'text', text: l10n(a.body) }],
    severity,
    dismissible: a.dismissible !== false,
    once: a.once !== false,
    priority: Number.isFinite(Number(a.priority)) ? Number(a.priority) : 0,
  }
}

/** 解析远程附加信息：QQ 群号 + 站内公告 */
export function parseRemoteExtras(raw: unknown): RemoteExtras {
  if (!raw || typeof raw !== 'object') return { qqGroup: '', announcement: null }
  const o = raw as Record<string, unknown>
  return {
    qqGroup: str(o.qqGroup),
    announcement: normalizeAnnouncement(o.announcement),
  }
}

function changelogUrls(source: 'github' | 'proxy' | 'gitee'): string {
  switch (source) {
    case 'github':
      return withBust(CHANGELOG_GITHUB_URL)
    case 'proxy':
      return withBust(proxyUrl(CHANGELOG_GITHUB_URL))
    case 'gitee':
      return withBust(CHANGELOG_GITEE_URL)
  }
}

function sortDesc(list: ChangelogRelease[]): ChangelogRelease[] {
  const seg = (v: string): number[] =>
    v.replace(/^v/i, '').split('.').map((x) => Number(x) || 0)
  return [...list].sort((a, b) => {
    const pa = seg(a.version)
    const pb = seg(b.version)
    const len = Math.max(pa.length, pb.length)
    for (let i = 0; i < len; i++) {
      const d = (pb[i] ?? 0) - (pa[i] ?? 0)
      if (d !== 0) return d
    }
    return 0
  })
}

function loadCache(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = backend?.read() as {
      syncChangelog?: ChangelogRelease[]
      changelogFetchedAt?: number
      extras?: RemoteExtras
    } | null
    if (raw?.syncChangelog) memory = parseSyncChangelog(raw)
    if (raw?.extras) extras = parseRemoteExtras(raw.extras)
    if (typeof raw?.changelogFetchedAt === 'number') fetchedAt = raw.changelogFetchedAt
  } catch {
    memory = []
  }
}

/** 当前更新日志：远程 / 缓存优先，空则内置兜底；按版本号倒序 */
export function currentChangelog(): ChangelogRelease[] {
  loadCache()
  const source = memory.length ? memory : BUILTIN_CHANGELOG
  return sortDesc(source as ChangelogRelease[])
}

/** 最近一次公告（远程下发；无则 null） */
export function currentAnnouncement(): Announcement | null {
  loadCache()
  return extras.announcement
}

/** 远程 QQ 群号（兜底走 links 常量） */
export function remoteQqGroup(): string {
  loadCache()
  return extras.qqGroup
}

export function changelogStatus(): ChangelogStatus {
  return status
}

export function changelogFetchedAt(): number {
  return fetchedAt
}

/**
 * 刷新远程日志。24h 内可传 `force` 跳过节奏；拉到就落缓存，
 * 拉不到保留上一次内存 / 内置兜底，状态置 failed。
 */
export async function refreshChangelog(opts: { force?: boolean; now?: number } = {}): Promise<boolean> {
  const now = opts.now ?? Date.now()
  loadCache()
  if (!opts.force && fetchedAt && now - fetchedAt < CHANGELOG_CACHE_TTL_MS) return true
  if (!http) {
    status = 'failed'
    return false
  }
  status = 'loading'
  const picked = await fetchFirstValid(
    async (source, timeoutMs) => http!(changelogUrls(source), timeoutMs),
    (text) => {
      try {
        const data: unknown = JSON.parse(text)
        return Array.isArray(parseSyncChangelog(data)) || Boolean(parseRemoteExtras(data).announcement)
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
    const data: unknown = JSON.parse(picked.text)
    memory = parseSyncChangelog(data)
    extras = parseRemoteExtras(data)
    fetchedAt = now
    status = 'ready'
    try {
      backend?.write({ syncChangelog: memory, changelogFetchedAt: now, extras })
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
export function _resetChangelogForTests(): void {
  http = null
  backend = null
  status = 'idle'
  fetchedAt = 0
  memory = []
  extras = { qqGroup: '', announcement: null }
  loaded = false
  listeners.clear()
}
