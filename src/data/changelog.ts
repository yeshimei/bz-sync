/* ============================================================
 * 更新日志数据层（src/data/changelog.ts，纯核心）
 *
 * 更新日志远程拉取（bz 主仓 docs/bzr-data.json 的 syncChangelog 字段），
 * 三源 + 24h 缓存；拉不到时回退包内内置兜底。结构支持中英双语字段：
 * 文案块与公告标题 / 正文都带 { zh, en }。
 *
 * 远程结构（parse 容错：缺字段 / 坏类型不炸，落回空块）：
 *   syncChangelog: [{ version, date, blocks: [{ type:'text'|'link', text, href? }] }]
 *   announcement?: { id, from?, until?, plugins?, tiers?, langs?, title?, summary?, blocks?,
 *                     body?, actionLabel?, actionUrl?, severity?, dismissible?, once?, priority? }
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

/** 公告档位（与规格 §3 对齐） */
export type AnnouncementTier = 'basic' | 'pro' | 'sponsor'

/** 公告语言白名单 */
export type AnnouncementLang = 'zh' | 'non-zh'

/** 更新日志条目块（仅 text / link） */
export type AnnouncementBlock =
  | { type: 'text'; text: L10nText }
  | { type: 'link'; text: L10nText; href: string }

/** 公告归一化文案（缺的一侧归一为空串） */
export type AnnouncementL10n = L10nText

/** 公告归一化块（解析层产物，已过滤非法块） */
export type NormalizedBlock =
  | { type: 'text'; text: AnnouncementL10n }
  | { type: 'image'; src: string }
  | { type: 'link'; text: AnnouncementL10n; href: string }
  | { type: 'video'; href: string }
  | { type: 'action'; action: 'settings' | 'changelog'; text: AnnouncementL10n }

/** 解析后的公告（规格 §1 / §8.2 归一化产物） */
export interface Announcement {
  id: string
  /** 北京时间起，YYYY-MM-DD；缺省 null（该侧不设限） */
  from: string | null
  until: string | null
  /** 白名单内插件 id；空数组 = 所有插件都显示 */
  plugins: string[]
  /** 白名单内档位；空数组 = 所有档位都显示 */
  tiers: AnnouncementTier[]
  /** 白名单内语言；空数组 = 所有语言都显示 */
  langs: AnnouncementLang[]
  /** 标题 / 摘要；两侧都空 → null */
  title: AnnouncementL10n | null
  summary: AnnouncementL10n | null
  blocks: NormalizedBlock[]
  severity: 'info' | 'warning' | 'error'
  dismissible: boolean
  once: boolean
  priority: number
}

/** 已过滤 + 已选文的扁平公告块（UI 渲染 / 用例契约形状） */
export type ResolvedBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; src: string }
  | { type: 'link'; text: string; href: string }
  | { type: 'video'; href: string }
  | { type: 'action'; action: 'settings' | 'changelog'; text: string }

/** 已解析并通过展示过滤的公告（resolveAnnouncement 产物） */
export interface ResolvedAnnouncement {
  id: string
  lang: 'zh' | 'en'
  title: string | null
  summary: string | null
  blocks: ResolvedBlock[]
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

// ────────────────────────── 公告规格常量（§1 / §8.2） ──────────────────────────

const ANNOUNCEMENT_PLUGINS = ['bz', 'bz-reader', 'bz-review', 'bz-bill', 'bz-home', 'bz-sync'] as const
const ANNOUNCEMENT_TIERS = ['basic', 'pro', 'sponsor'] as const
const ANNOUNCEMENT_LANGS = ['zh', 'non-zh'] as const
const MAX_BLOCKS = 8
const MAX_TEXT_LEN = 2000
const MAX_URL_LEN = 2048
const ID_RE = /^[a-z0-9._-]{1,60}$/
const QQ_GROUP_RE = /^qq-group:\d{5,12}$/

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

// ────────────────────────── 公告解析（规格 §1 / §8.2） ──────────────────────────

/** 控制字符换空格、连续空白压成一个、首尾 trim；公告文案截 2000 字。 */
function cleanText(v: unknown, limit: number): string {
  if (typeof v !== 'string') return ''
  let stripped = ''
  for (const char of v) {
    const code = char.codePointAt(0) ?? 0
    stripped += code < 32 || code === 127 ? ' ' : char
  }
  const s = stripped.replace(/\s+/g, ' ').trim()
  return s.length > limit ? s.slice(0, limit) : s
}

/** 标题 / 摘要 L10n：zh、en 至少一个有内容；两侧都空 → null。 */
function cleanTitleL10n(v: unknown): AnnouncementL10n | null {
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    const zh = cleanText(o.zh, MAX_TEXT_LEN)
    const en = cleanText(o.en, MAX_TEXT_LEN)
    if (!zh && !en) return null
    return { zh, en }
  }
  const s = cleanText(v, MAX_TEXT_LEN)
  return s ? { zh: s, en: s } : null
}

/** 块文案 L10n：zh 必须非空；en 可缺 / 可空白（归一为 ""）；缺 zh → 整块丢弃。 */
function cleanBlockL10n(v: unknown): AnnouncementL10n | null {
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    const zh = cleanText(o.zh, MAX_TEXT_LEN)
    if (!zh) return null
    const en = cleanText(o.en, MAX_TEXT_LEN)
    return { zh, en }
  }
  const s = cleanText(v, MAX_TEXT_LEN)
  return s ? { zh: s, en: s } : null
}

/** https 校验：protocol === 'https:'，返回归一后的 URL；不合法返回 ''。 */
function httpsUrl(v: unknown): string {
  const s = cleanText(v, MAX_URL_LEN)
  if (!s) return ''
  try {
    const u = new URL(s)
    return u.protocol === 'https:' ? u.toString() : ''
  } catch {
    return ''
  }
}

/** qq-group:<5~12 位数字> 原样保留（trim 后）；不合法返回 ''。 */
function qqGroupRef(v: unknown): string {
  const s = cleanText(v, MAX_URL_LEN)
  return QQ_GROUP_RE.test(s) ? s : ''
}

/** YYYY-MM-DD 且是真实日历日；不合法返回 null（不当错误，忽略该字段）。 */
function validDay(v: unknown): string | null {
  const s = cleanText(v, 32)
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const t = Date.UTC(y, mo - 1, d)
  const dt = new Date(t)
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null
  return s
}

/** 枚举白名单 + 去重；过滤后为空 → 调用方当没写（不限）。 */
function enumList<T extends string>(v: unknown, allowed: readonly T[]): T[] {
  if (!Array.isArray(v)) return []
  const out: T[] = []
  for (const item of v) {
    if (typeof item !== 'string') continue
    const s = item.trim()
    const hit = allowed.find((x) => x === s)
    if (hit && !out.includes(hit)) out.push(hit)
  }
  return out
}

function normalizeAnnouncementBlock(raw: unknown): NormalizedBlock | null {
  if (!raw || typeof raw !== 'object') return null
  const b = raw as Record<string, unknown>
  switch (b.type) {
    case 'text': {
      const text = cleanBlockL10n(b.text)
      return text ? { type: 'text', text } : null
    }
    case 'image': {
      const src = httpsUrl(b.src)
      return src ? { type: 'image', src } : null
    }
    case 'link': {
      const text = cleanBlockL10n(b.text)
      if (!text) return null
      const href = httpsUrl(b.href) || qqGroupRef(b.href)
      return href ? { type: 'link', text, href } : null
    }
    case 'video': {
      const href = httpsUrl(b.href)
      return href ? { type: 'video', href } : null
    }
    case 'action': {
      const action: 'settings' | 'changelog' | '' =
        b.action === 'settings' || b.action === 'changelog' ? b.action : ''
      if (!action) return null
      const text = cleanBlockL10n(b.text)
      return text ? { type: 'action', action, text } : null
    }
    default:
      return null
  }
}

function legacyFields(a: Record<string, unknown>): Pick<Announcement, 'severity' | 'dismissible' | 'once' | 'priority'> {
  const severity = a.severity === 'warning' || a.severity === 'error' ? a.severity : 'info'
  const priority = Number(a.priority)
  return {
    severity,
    dismissible: a.dismissible !== false,
    once: a.once !== false,
    priority: Number.isFinite(priority) ? priority : 0,
  }
}

/**
 * 解析远程公告（规格 §1 / §8.2）。id 不合法、无合法块等整条作废 → null。
 */
export function parseAnnouncement(raw: unknown): Announcement | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const a = raw as Record<string, unknown>
  const id = typeof a.id === 'string' ? a.id.trim() : ''
  if (!ID_RE.test(id)) return null

  const blocks: NormalizedBlock[] = []
  if (Array.isArray(a.blocks)) {
    for (const item of a.blocks) {
      if (blocks.length >= MAX_BLOCKS) break
      const block = normalizeAnnouncementBlock(item)
      if (block) blocks.push(block)
    }
  }
  if (!blocks.length) return null

  return {
    id,
    from: validDay(a.from),
    until: validDay(a.until),
    plugins: enumList(a.plugins, ANNOUNCEMENT_PLUGINS),
    tiers: enumList(a.tiers, ANNOUNCEMENT_TIERS),
    langs: enumList(a.langs, ANNOUNCEMENT_LANGS),
    title: cleanTitleL10n(a.title),
    summary: cleanTitleL10n(a.summary),
    blocks,
    ...legacyFields(a),
  }
}

/** 旧版服务端通知兼容：body 纯文本兜底；无 id / 无正文 → null。 */
function normalizeAnnouncement(raw: unknown): Announcement | null {
  const parsed = parseAnnouncement(raw)
  if (parsed) return parsed
  if (!raw || typeof raw !== 'object') return null
  const a = raw as Record<string, unknown>
  const id = typeof a.id === 'string' ? a.id.trim() : ''
  if (!ID_RE.test(id)) return null
  const body = cleanText(a.body, MAX_TEXT_LEN)
  if (!body) return null
  const blocks: NormalizedBlock[] = [{ type: 'text', text: { zh: body, en: body } }]
  return {
    id,
    from: null,
    until: null,
    plugins: [],
    tiers: [],
    langs: [],
    title: cleanTitleL10n(a.title),
    summary: null,
    blocks,
    ...legacyFields(a),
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

// ────────────────────────── 公告解析后过滤 / 选文（规格 §8.1） ──────────────────────────

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

function beijingStart(day: string): number {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  return Date.UTC(y, m - 1, d, 0, 0, 0, 0) - BEIJING_OFFSET_MS
}

function beijingEnd(day: string): number {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  return Date.UTC(y, m - 1, d, 23, 59, 59, 999) - BEIJING_OFFSET_MS
}

/** 界面语言判定：仅简中白名单算 zh；zh-TW / zh-HK / en / ja / 空串等一律 non-zh。 */
export function isZhLocale(locale: string): boolean {
  const norm = locale.trim().toLowerCase().replace(/_/g, '-')
  return (
    norm === 'zh' ||
    norm === 'zh-cn' ||
    norm === 'zh-hans' ||
    norm === 'zh-hans-cn' ||
    norm === 'zh-sg' ||
    norm === 'zh-hans-sg'
  )
}

export interface ResolveAnnouncementOptions {
  now: Date
  /** 当前插件 id（plugins 白名单命中判定） */
  plugin: string
  /** 当前档位（tiers 白名单命中判定） */
  tier: AnnouncementTier
  /** 界面语言（langs 白名单 + 选文） */
  locale: string
}

/**
 * 按规格 §8.1 做展示过滤（时间窗 → plugins → tiers → langs）与选文；
 * 任一条件不满足返回 null。已读判定由调用方在弹窗前完成。
 */
export function resolveAnnouncement(
  parsed: Announcement,
  opts: ResolveAnnouncementOptions,
): ResolvedAnnouncement | null {
  const now = opts.now.getTime()
  if (parsed.from && now < beijingStart(parsed.from)) return null
  if (parsed.until && now > beijingEnd(parsed.until)) return null
  if (parsed.plugins.length > 0 && !parsed.plugins.includes(opts.plugin)) return null
  if (parsed.tiers.length > 0 && !parsed.tiers.includes(opts.tier)) return null

  const zhUI = isZhLocale(opts.locale)
  const bucket: AnnouncementLang = zhUI ? 'zh' : 'non-zh'
  if (parsed.langs.length > 0 && !parsed.langs.includes(bucket)) return null

  const pick = (l: AnnouncementL10n): string => (zhUI ? l.zh || l.en : l.en || l.zh)
  const blocks: ResolvedBlock[] = []
  for (const block of parsed.blocks) {
    switch (block.type) {
      case 'text':
        blocks.push({ type: 'text', text: pick(block.text) })
        break
      case 'image':
        blocks.push({ type: 'image', src: block.src })
        break
      case 'link':
        blocks.push({ type: 'link', text: pick(block.text), href: block.href })
        break
      case 'video':
        blocks.push({ type: 'video', href: block.href })
        break
      case 'action':
        blocks.push({ type: 'action', action: block.action, text: pick(block.text) })
        break
    }
  }

  return {
    id: parsed.id,
    lang: zhUI ? 'zh' : 'en',
    title: parsed.title ? pick(parsed.title) : null,
    summary: parsed.summary ? pick(parsed.summary) : null,
    blocks,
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
