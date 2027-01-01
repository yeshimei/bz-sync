/**
 * bz reader 适配器：书架按「书」对齐，书里的划线 / 想法 / 书签按「条」做三方并集。
 *
 * 数据源是 `<dataDir>/bz-reader.json` 一份 JSON；不能整文件覆盖——那会把
 * 另一台设备刚写的进度、另一条想法一起盖掉。
 *
 * 审查清单口径：
 *  - §20：书记录按字段做三方合并（notes / reading 嵌套结构递归合并），同一叶子字段真
 *    冲突上报到点分+方括号子路径（与 record.ts fieldDiff 同一套段格式），不再整字段折叠；
 *  - §21：删除跨设备传播（条目在 base 存在、一侧删掉另一侧没改就跟着删；删-改
 *    冲突上报）；条目无稳定 id 时按「稳定 id → 位置锚点 → 稳定指纹」多级对齐，
 *    改批注 / 颜色 / 时间戳不漂移，两侧顺序打乱也不产生重复项或复活。
 *
 * 只读业务 JSON，不碰 `.obsidian/plugins/bz-reader/data.json` 里的激活码与 Key。
 */
import type { JsonRecord } from '../types'
import type { FilePort } from '../../platform/file-port'
import { utf8Decode, utf8Encode } from '../bytes'
import { sha256 } from '../hash'
import {
  arrayItemSegment,
  deepEqual,
  getAtPath,
  hashRecord,
  mergeRecord,
  setAtPath,
  splitFieldPath,
  type RecordLoser,
} from '../record'
import type { DataRecordSet, DataAdapter } from './bz-bill'

const DEFAULT_DATA_DIR = 'bz-reader/storage'
const MAX_DATA_FILE = 32 * 1024 * 1024

/** 参与内容指纹 / 时间比较时剔除的本地戳字段，避免同内容被当成两条 */
const STAMP_FIELDS = ['updatedAt', 'createdAt', 'start', 'end', 'notesUpdatedAt', 'lastReadTime']

/** 易改的批注 / 样式字段：对齐指纹时剔除，改颜色、改想法文案不应把同一条笔记对齐成两条 */
const VOLATILE_FIELDS = [...STAMP_FIELDS, 'color', 'comment', 'note', 'memo']

function normalizeDataDir(raw: unknown): string {
  const source = typeof raw === 'string' ? raw.trim() : ''
  if (!source) return DEFAULT_DATA_DIR
  if (source.startsWith('/') || source.startsWith('\\') || /^[A-Za-z]:/.test(source)) return DEFAULT_DATA_DIR
  const text = source.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!text) return DEFAULT_DATA_DIR
  if (text.split('/').some((part) => part === '..' || part === '.' || part === '' || part.startsWith('.'))) {
    return DEFAULT_DATA_DIR
  }
  return text
}

async function readDataDir(port: FilePort, configDir: string): Promise<string> {
  try {
    const bytes = await port.read(`${configDir}/plugins/bz-reader/data.json`)
    const parsed = JSON.parse(utf8Decode(bytes)) as { dataDir?: string }
    return normalizeDataDir(parsed.dataDir)
  } catch {
    return DEFAULT_DATA_DIR
  }
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : undefined
}

function timeOf(item: JsonRecord | undefined, fields: string[]): number {
  for (const field of fields) {
    const value = item?.[field]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return 0
}

function stripVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripVolatile)
  if (asRecord(value)) {
    const out: JsonRecord = {}
    for (const [key, v] of Object.entries(value as JsonRecord)) {
      if (VOLATILE_FIELDS.includes(key)) continue
      out[key] = stripVolatile(v)
    }
    return out
  }
  return value
}

/** 稳定身份：id / uuid；缺省返回 null 走锚点对齐。 */
function stableId(item: JsonRecord): string | null {
  const id = item.id
  if (typeof id === 'string' && id) return `id:${id}`
  const uuid = item.uuid
  if (typeof uuid === 'string' && uuid) return `id:uuid:${uuid}`
  return null
}

/** 位置锚点：filePath + start + end；start 缺失时返回 null（退指纹对齐）。 */
function anchorKey(item: JsonRecord): string | null {
  const start = item.start
  const end = item.end
  const filePath = typeof item.filePath === 'string' ? item.filePath : ''
  if (typeof start === 'number' && Number.isFinite(start)) {
    return `pos:${filePath}:${start}:${typeof end === 'number' && Number.isFinite(end) ? end : ''}`
  }
  return null
}

/** 稳定指纹：剔除易改字段后的规范内容哈希，两端同时新增同内容时只留一份。 */
function stableFingerprint(item: JsonRecord): string {
  return `fp:${hashRecord(stripVolatile(item))}`
}

export interface ReaderMerge {
  record: JsonRecord
  /** 需要用户决定的叶子子路径（点分+方括号，与 record.ts fieldDiff 口径一致） */
  conflicts: string[]
  /** 时间戳决胜落败一侧（§19，可选；供 engine 落恢复中心 / 冲突记录） */
  losers?: RecordLoser[]
}

interface Triple {
  base?: JsonRecord
  local?: JsonRecord
  remote?: JsonRecord
  /** base / local / remote 在各自数组里的下标，缺省为 -1（用于路径段退索引） */
  bi: number
  li: number
  ri: number
}

/**
 * 无稳定 id 条目的多级对齐（§21）：
 *  1. 先按 id / uuid 配对；
 *  2. 剩余 base 条目按位置锚点（filePath+start+end）配对，start 在桶内重复时退指纹；
 *  3. 指纹剔除批注 / 颜色 / 时间戳，改这些字段不换主键；
 *  4. 未对齐的 local / remote 条目按指纹去重后作为新增追加。
 * 输出顺序确定：base 顺序 → local 新增顺序 → remote 新增顺序，不依赖 Map 插入偶然顺序。
 */
function alignNotes(b: JsonRecord[], l: JsonRecord[], r: JsonRecord[]): Triple[] {
  const usedL = new Set<number>()
  const usedR = new Set<number>()
  const triples: Triple[] = []

  const stableIndex = (arr: JsonRecord[]): Map<string, number> => {
    const m = new Map<string, number>()
    arr.forEach((item, i) => {
      const key = stableId(item)
      if (key) m.set(key, i)
    })
    return m
  }
  const bK = stableIndex(b)
  const lK = stableIndex(l)
  const rK = stableIndex(r)
  for (const key of new Set([...bK.keys(), ...lK.keys(), ...rK.keys()])) {
    const bi = bK.get(key) ?? -1
    const li = lK.get(key) ?? -1
    const ri = rK.get(key) ?? -1
    if (li >= 0) usedL.add(li)
    if (ri >= 0) usedR.add(ri)
    triples.push({
      base: bi >= 0 ? b[bi] : undefined,
      local: li >= 0 ? l[li] : undefined,
      remote: ri >= 0 ? r[ri] : undefined,
      bi,
      li,
      ri,
    })
  }

  // start 在本桶（b+l+r）内出现多次时，位置锚点不可靠，退指纹对齐
  const startFreq = new Map<number, number>()
  for (const arr of [b, l, r]) {
    for (const item of arr) {
      const start = item.start
      if (typeof start === 'number' && Number.isFinite(start)) startFreq.set(start, (startFreq.get(start) ?? 0) + 1)
    }
  }
  const anchorUsable = (item: JsonRecord): boolean => {
    const start = item.start
    return typeof start === 'number' && Number.isFinite(start) && (startFreq.get(start) ?? 0) <= 1
  }

  const matchAnchor = (cand: JsonRecord, baseItem: JsonRecord): boolean => {
    const a = anchorKey(baseItem)
    if (a && anchorUsable(baseItem)) return anchorKey(cand) === a
    return stableFingerprint(cand) === stableFingerprint(baseItem)
  }

  for (let bi = 0; bi < b.length; bi += 1) {
    const baseItem = b[bi]!
    if (stableId(baseItem)) continue
    let li = -1
    let ri = -1
    for (let i = 0; i < l.length; i += 1) {
      if (usedL.has(i) || stableId(l[i]!)) continue
      if (matchAnchor(l[i]!, baseItem)) {
        li = i
        break
      }
    }
    for (let i = 0; i < r.length; i += 1) {
      if (usedR.has(i) || stableId(r[i]!)) continue
      if (matchAnchor(r[i]!, baseItem)) {
        ri = i
        break
      }
    }
    if (li >= 0) usedL.add(li)
    if (ri >= 0) usedR.add(ri)
    triples.push({ base: baseItem, local: li >= 0 ? l[li] : undefined, remote: ri >= 0 ? r[ri] : undefined, bi, li, ri })
  }

  // 剩余 local / remote 条目：新增；remote 新增指纹命中 local 新增时并入同一条，不翻倍
  const lFingerprints = new Map<string, number>()
  for (let i = 0; i < l.length; i += 1) {
    if (!usedL.has(i) && !stableId(l[i]!)) lFingerprints.set(stableFingerprint(l[i]!), i)
  }
  for (let li = 0; li < l.length; li += 1) {
    if (usedL.has(li) || stableId(l[li]!)) continue
    triples.push({ local: l[li], bi: -1, li, ri: -1 })
  }
  for (let ri = 0; ri < r.length; ri += 1) {
    if (usedR.has(ri) || stableId(r[ri]!)) continue
    if (lFingerprints.has(stableFingerprint(r[ri]!))) continue
    triples.push({ remote: r[ri], bi: -1, li: -1, ri })
  }
  return triples
}

/** 条目在路径里的段：优先 base 下标，缺侧退 local / remote 下标。 */
function tripleSegment(t: Triple): string {
  if (t.base) return arrayItemSegment(t.base, t.bi)
  if (t.local) return arrayItemSegment(t.local, t.li)
  return arrayItemSegment(t.remote, t.ri)
}

interface NoteUnionResult {
  items: JsonRecord[]
  conflicts: string[]
}

/**
 * 笔记数组三方并集（§20/§21）：
 *  - 只在一侧出现 → 保留；两侧都有 → 字段级三方合并；
 *  - base 有、一侧删掉另一侧没改 → 跟着删；一侧删另一侧改过 → 删-改冲突（定位到条目段）；
 *  - 冲突叶子路径形如 `notes.highlights[id:id:x].color`，与 fieldDiff 口径一致。
 */
function unionNotes(
  base: unknown,
  local: unknown,
  remote: unknown,
  timeFields: string[],
  pathPrefix: string,
  losers: RecordLoser[],
): NoteUnionResult {
  const b = Array.isArray(base) ? base.map(asRecord).filter(Boolean) as JsonRecord[] : []
  const l = Array.isArray(local) ? local.map(asRecord).filter(Boolean) as JsonRecord[] : []
  const r = Array.isArray(remote) ? remote.map(asRecord).filter(Boolean) as JsonRecord[] : []

  const out: JsonRecord[] = []
  const conflicts: string[] = []

  for (const triple of alignNotes(b, l, r)) {
    const bl = triple.base
    const lo = triple.local
    const re = triple.remote
    const seg = tripleSegment(triple)
    if (lo && re) {
      if (deepEqual(lo, re)) {
        out.push(lo)
        continue
      }
      if (deepEqual(lo, bl)) {
        out.push(re)
        continue
      }
      if (deepEqual(re, bl)) {
        out.push(lo)
        continue
      }
      // 字段级三方合并（§20）：同叶子真冲突才上报
      const merged = mergeRecord(bl, lo, re, 'updatedAt')
      if (merged.conflicts.length === 0) {
        out.push(merged.record)
        continue
      }
      const tsL = timeOf(lo, timeFields)
      const tsR = timeOf(re, timeFields)
      if (tsL > 0 && tsR > 0 && tsL !== tsR) {
        // 时间戳兜底：取较新一份，落败条目不静默丢弃（§19，进 losers）
        const winner: 'local' | 'remote' = tsL > tsR ? 'local' : 'remote'
        losers.push({
          field: `${pathPrefix}${seg}`,
          winner,
          base: bl ?? null,
          local: lo,
          remote: re,
          reason: 'timestamp',
        })
        out.push(winner === 'local' ? lo : re)
      } else {
        for (const leaf of merged.conflicts) conflicts.push(`${pathPrefix}${seg}.${leaf}`)
        out.push(merged.record)
      }
      continue
    }
    if (lo && !re) {
      if (!bl) out.push(lo) // 本地新增
      else if (deepEqual(lo, bl)) continue // 对面删了，本机没改：跟着删
      else {
        conflicts.push(`${pathPrefix}${seg}`)
        out.push(lo)
      }
      continue
    }
    if (re && !lo) {
      if (!bl) out.push(re)
      else if (deepEqual(re, bl)) continue
      else {
        conflicts.push(`${pathPrefix}${seg}`)
        out.push(re)
      }
    }
    // 两边都不在了：删除
  }
  return { items: out, conflicts }
}

function mergeNotes(base: unknown, local: unknown, remote: unknown, losers: RecordLoser[]): NoteUnionResult {
  const b = asRecord(base) ?? {}
  const l = asRecord(local) ?? {}
  const r = asRecord(remote) ?? {}
  const out: JsonRecord = {}
  const conflicts: string[] = []
  for (const bucket of ['highlights', 'excerpts', 'bookmarks'] as const) {
    const res = unionNotes(b[bucket], l[bucket], r[bucket], ['updatedAt', 'createdAt'], `notes.${bucket}`, losers)
    out[bucket] = res.items
    conflicts.push(...res.conflicts)
  }
  // 其它笔记字段（若有）按并集保留对象值
  for (const key of new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)])) {
    if (key in out) continue
    const bv = b[key]
    const lv = l[key]
    const rv = r[key]
    if (deepEqual(lv, rv)) out[key] = lv
    else if (deepEqual(lv, bv)) out[key] = rv
    else if (deepEqual(rv, bv)) out[key] = lv
    else out[key] = lv
  }
  return { items: [out], conflicts }
}

function lastReadOf(reading: unknown): number {
  const stats = asRecord(asRecord(reading)?.stats) ?? {}
  return timeOf(stats, ['lastReadTime'])
}

function mergeReading(base: unknown, local: unknown, remote: unknown, losers: RecordLoser[]): NoteUnionResult {
  const b = asRecord(base) ?? {}
  const l = asRecord(local) ?? {}
  const r = asRecord(remote) ?? {}
  // 会话 / 通读记录单独按条并集；其余进度字段走对象级叶子合并，冲突上报到具体叶子
  const omitLists = (o: JsonRecord): JsonRecord => {
    const { sessions: _s, readthroughs: _rt, ...rest } = o
    return rest
  }
  const mergedObj = mergeRecord(omitLists(b), omitLists(l), omitLists(r))
  const out: JsonRecord = { ...mergedObj.record }

  // 进度时间戳嵌套在 stats.lastReadTime：沿用旧 LWW 口径，较新一侧胜出，不冒泡冲突
  const lTs = lastReadOf(l)
  const rTs = lastReadOf(r)
  const winnerStats = (lTs >= rTs ? asRecord(l.stats) : asRecord(r.stats)) ?? {}
  out.stats = {
    ...(asRecord(b.stats) ?? {}),
    ...(asRecord(l.stats) ?? {}),
    ...(asRecord(r.stats) ?? {}),
    ...winnerStats,
  }
  const conflicts = mergedObj.conflicts
    .filter((leaf) => leaf !== 'stats.lastReadTime')
    .map((leaf) => `reading.${leaf}`)

  const sessions = unionNotes(b.sessions, l.sessions, r.sessions, ['start'], 'reading.sessions', losers)
  const readthroughs = unionNotes(b.readthroughs, l.readthroughs, r.readthroughs, ['start'], 'reading.readthroughs', losers)
  out.sessions = sessions.items
  out.readthroughs = readthroughs.items
  conflicts.push(...sessions.conflicts, ...readthroughs.conflicts)
  return { items: [out], conflicts }
}

function mergeBookField(bv: unknown, lv: unknown, rv: unknown): { value: unknown; conflict: boolean } {
  if (deepEqual(lv, rv)) return { value: lv, conflict: false }
  if (deepEqual(lv, bv)) return { value: rv, conflict: false }
  if (deepEqual(rv, bv)) return { value: lv, conflict: false }
  const lObj = asRecord(lv)
  const rObj = asRecord(rv)
  if (lObj && rObj) {
    // 嵌套对象先递归深合并（§20/§28）
    const b = asRecord(bv) ?? {}
    const out: JsonRecord = {}
    let conflict = false
    for (const key of new Set([...Object.keys(b), ...Object.keys(lObj), ...Object.keys(rObj)])) {
      const res = mergeBookField(b[key], lObj[key], rObj[key])
      if (res.conflict) conflict = true
      if (res.value !== undefined) out[key] = res.value
    }
    return { value: out, conflict }
  }
  return { value: lv, conflict: true }
}

/** 一本书的三方合并：字段级合并，notes/reading 嵌套递归；叶子真冲突上报，时间戳兜底。 */
export function mergeReaderBookDetailed(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
): ReaderMerge {
  const b = base ?? {}
  const conflicts: string[] = []
  const fields = new Set([...Object.keys(b), ...Object.keys(local), ...Object.keys(remote)])
  const localTs = timeOf(local, ['updatedAt', 'notesUpdatedAt'])
  const remoteTs = timeOf(remote, ['updatedAt', 'notesUpdatedAt'])
  const out: JsonRecord = {}
  const losers: RecordLoser[] = []

  const noteRes = mergeNotes(b.notes, local.notes, remote.notes, losers)
  const readingRes = mergeReading(b.reading, local.reading, remote.reading, losers)

  for (const field of fields) {
    if (field === 'notes' || field === 'reading') continue
    const bv = b[field]
    const lv = local[field]
    const rv = remote[field]
    const res = mergeBookField(bv, lv, rv)
    if (!res.conflict) {
      out[field] = res.value
      continue
    }
    // 同字段真冲突：有时间戳按较新兜底，否则上报冲突
    if (localTs > 0 && remoteTs > 0 && localTs !== remoteTs) {
      const winner: 'local' | 'remote' = localTs > remoteTs ? 'local' : 'remote'
      losers.push({ field, winner, base: bv ?? null, local: lv, remote: rv, reason: 'timestamp' })
      out[field] = winner === 'local' ? lv : rv
    } else {
      conflicts.push(field)
      out[field] = lv
    }
  }

  if (local.notes !== undefined || remote.notes !== undefined || b.notes !== undefined) {
    out.notes = noteRes.items[0]
    conflicts.push(...noteRes.conflicts)
  }
  if (local.reading !== undefined || remote.reading !== undefined || b.reading !== undefined) {
    out.reading = readingRes.items[0]
    conflicts.push(...readingRes.conflicts)
  }
  out.updatedAt = Math.max(timeOf(local, ['updatedAt']), timeOf(remote, ['updatedAt']), timeOf(b, ['updatedAt']))
  const notesAt = Math.max(
    timeOf(local, ['notesUpdatedAt']),
    timeOf(remote, ['notesUpdatedAt']),
    timeOf(b, ['notesUpdatedAt']),
  )
  if (notesAt > 0) out.notesUpdatedAt = notesAt
  return { record: out, conflicts: [...new Set(conflicts)].sort(), losers: losers.length ? losers : undefined }
}

/** 按用户选定的叶子子路径取舍：在自动合并结果上精准覆盖，保留兄弟字段 / 兄弟笔记。 */
export function resolveReaderBook(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
  choices: Record<string, 'local' | 'remote'>,
): JsonRecord {
  const auto = mergeReaderBookDetailed(base, local, remote).record
  const out: JsonRecord = { ...auto }
  for (const [choiceKey, side] of Object.entries(choices)) {
    const path = splitFieldPath(choiceKey)
    if (path.length === 0) continue
    const src = side === 'local' ? local : remote
    setAtPath(out, path, getAtPath(src, path))
  }
  return out
}

/** 兼容旧出口：只取合并结果记录（冲突明细见 mergeReaderBookDetailed）。 */
export function mergeReaderBook(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
): JsonRecord {
  return mergeReaderBookDetailed(base, local, remote).record
}

function bookLabel(record: JsonRecord | undefined, id: string): string {
  const meta = asRecord(record?.meta) ?? {}
  const title = typeof meta.title === 'string' ? meta.title.trim() : ''
  return title || id
}

function bookSet(
  set: Partial<DataRecordSet> & Pick<DataRecordSet, 'key' | 'label' | 'path' | 'records' | 'order'>,
): DataRecordSet {
  return {
    format: 'json',
    idField: 'id',
    timestampField: 'updatedAt',
    reloadPlugin: 'bz-reader',
    valid: true,
    fileHash: '',
    mtime: 0,
    mergeRecord: (base, local, remote) => {
      const merged = mergeReaderBookDetailed(base, local, remote)
      return { record: merged.record, conflicts: merged.conflicts, losers: merged.losers }
    },
    resolveRecord: (base, local, remote, _timestampField, choices) =>
      resolveReaderBook(base, local, remote, choices),
    labelOf: bookLabel,
    ...set,
  }
}

export class ReaderAdapter implements DataAdapter {
  id = 'bz-reader'
  label = 'bz reader 书架'

  async discover(key: string, port: FilePort, configDir: string): Promise<DataRecordSet | undefined> {
    if (key !== 'bz-reader:books') return
    const dir = await readDataDir(port, configDir)
    return bookSet({
      key: 'bz-reader:books',
      label: 'bz reader · 书架',
      path: `${dir}/bz-reader.json`,
      records: new Map(),
      order: [],
    })
  }

  async detect(port: FilePort, configDir: string): Promise<DataRecordSet[]> {
    const dir = await readDataDir(port, configDir)
    const path = `${dir}/bz-reader.json`
    const stat = await port.stat(path).catch(() => null)
    if (!stat || stat.size > MAX_DATA_FILE) return []
    let bytes: Uint8Array
    try {
      bytes = await port.read(path)
    } catch {
      return []
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(utf8Decode(bytes))
    } catch {
      return []
    }
    const root = asRecord(parsed) ?? {}
    const books = Array.isArray(root.books) ? root.books.map(asRecord).filter(Boolean) as JsonRecord[] : []
    const records = new Map<string, JsonRecord>()
    const order: string[] = []
    for (const book of books) {
      const id = book.id
      if (typeof id !== 'string' || !id) continue
      records.set(id, book)
      order.push(id)
    }
    return [
      bookSet({
        key: 'bz-reader:books',
        label: 'bz reader · 书架',
        path,
        records,
        order,
        fileHash: sha256(bytes),
        mtime: stat.mtime,
      }),
    ]
  }

  async write(
    port: FilePort,
    set: DataRecordSet,
    records: Map<string, JsonRecord>,
    order: string[],
  ): Promise<void> {
    let root: JsonRecord = { version: 1, schemaVersion: 4, books: [] }
    try {
      const parsed: unknown = JSON.parse(utf8Decode(await port.read(set.path)))
      root = asRecord(parsed) ?? root
    } catch {
      /* 文件被删或坏掉：按最小骨架重建，至少不丢要写回的记录 */
    }
    root.books = order.map((id) => records.get(id)).filter(Boolean)
    const bytes = utf8Encode(`${JSON.stringify(root, null, 2)}\n`)
    const temp = `${set.path}.bz-sync-tmp`
    await port.mkdir(set.path.slice(0, Math.max(0, set.path.lastIndexOf('/'))))
    await port.write(temp, bytes)
    await port.rename(temp, set.path)
  }
}
