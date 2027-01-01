/**
 * bz reader 适配器：书架按「书」对齐，书里的划线 / 想法 / 书签按「条」做三方并集。
 *
 * 数据源是 `<dataDir>/bz-reader.json` 一份 JSON；不能整文件覆盖——那会把
 * 另一台设备刚写的进度、另一条想法一起盖掉。
 *
 * 审查清单口径：
 *  - §20：书记录按字段做三方合并（notes / reading 嵌套结构递归合并），同一字段真
 *    冲突上报，不再静默覆盖；时间戳仅作同字段冲突的最后兜底；
 *  - §21：删除跨设备传播（条目在 base 存在、一侧删掉另一侧没改就跟着删；删-改
 *    冲突上报）；条目无稳定 id 时用内容指纹做稳定主键，避免重复项 / 复活。
 *
 * 只读业务 JSON，不碰 `.obsidian/plugins/bz-reader/data.json` 里的激活码与 Key。
 */
import type { JsonRecord } from '../types'
import type { FilePort } from '../../platform/file-port'
import { utf8Decode, utf8Encode } from '../bytes'
import { sha256 } from '../hash'
import { deepEqual, hashRecord, mergeRecord } from '../record'
import type { RecordLoser } from '../record'
import type { DataRecordSet, DataAdapter } from './bz-bill'

const DEFAULT_DATA_DIR = 'bz-reader/storage'
const MAX_DATA_FILE = 32 * 1024 * 1024

/** 参与内容指纹 / 时间比较时剔除的本地戳字段，避免同内容被当成两条 */
const STAMP_FIELDS = ['updatedAt', 'createdAt', 'start', 'end', 'notesUpdatedAt', 'lastReadTime']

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

function stripStamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripStamps)
  if (asRecord(value)) {
    const out: JsonRecord = {}
    for (const [key, v] of Object.entries(value as JsonRecord)) {
      if (STAMP_FIELDS.includes(key)) continue
      out[key] = stripStamps(v)
    }
    return out
  }
  return value
}

/** 条目稳定主键：优先稳定 id；缺省时退内容指纹（§21，避免重复项 / 复活）。 */
function noteIdentity(item: JsonRecord): string {
  const id = item.id
  if (typeof id === 'string' && id) return `id:${id}`
  const uuid = item.uuid
  if (typeof uuid === 'string' && uuid) return `id:uuid:${uuid}`
  const start = item.start
  if (typeof start === 'number' && Number.isFinite(start)) return `pos:${start}`
  return `fp:${hashRecord(stripStamps(item))}`
}

export interface ReaderMerge {
  record: JsonRecord
  /** 需要用户决定的字段（与引擎冲突口径一致；嵌套冲突归并到顶层字段名） */
  conflicts: string[]
  /** 时间戳决胜落败一侧（§19，可选；供 engine 落恢复中心 / 冲突记录） */
  losers?: RecordLoser[]
}

interface NoteUnionResult {
  items: JsonRecord[]
  conflicts: string[]
}

/**
 * 笔记数组三方并集（§21）：
 *  - 只在一侧出现 → 保留；两侧都有 → 字段级三方合并；
 *  - base 有、一侧删掉另一侧没改 → 跟着删；一侧删另一侧改过 → 删-改冲突；
 *  - 无稳定 id 用内容指纹对齐。
 */
function unionNotes(
  base: unknown,
  local: unknown,
  remote: unknown,
  timeFields: string[],
  bucket: string,
  losers: RecordLoser[],
): NoteUnionResult {
  const b = Array.isArray(base) ? base.map(asRecord).filter(Boolean) as JsonRecord[] : []
  const l = Array.isArray(local) ? local.map(asRecord).filter(Boolean) as JsonRecord[] : []
  const r = Array.isArray(remote) ? remote.map(asRecord).filter(Boolean) as JsonRecord[] : []
  const bMap = new Map(b.map((item) => [noteIdentity(item), item]))
  const lMap = new Map(l.map((item) => [noteIdentity(item), item]))
  const rMap = new Map(r.map((item) => [noteIdentity(item), item]))
  const order: string[] = []
  for (const map of [bMap, lMap, rMap]) {
    for (const key of map.keys()) if (!order.includes(key)) order.push(key)
  }

  const out: JsonRecord[] = []
  const conflicts: string[] = []
  for (const key of order) {
    const bl = bMap.get(key)
    const lo = lMap.get(key)
    const re = rMap.get(key)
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
      // 字段级三方合并（§20）：同字段真冲突才上报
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
          field: `${bucket}:${key}`,
          winner,
          base: bl ?? null,
          local: lo,
          remote: re,
          reason: 'timestamp',
        })
        out.push(winner === 'local' ? lo : re)
      } else {
        conflicts.push(...merged.conflicts.map((field) => `${bucket}:${key}:${field}`))
        out.push(merged.record)
      }
      continue
    }
    if (lo && !re) {
      if (!bl) out.push(lo) // 本地新增
      else if (deepEqual(lo, bl)) continue // 对面删了，本机没改：跟着删
      else {
        conflicts.push(`${bucket}:${key}:deleted`)
        out.push(lo)
      }
      continue
    }
    if (re && !lo) {
      if (!bl) out.push(re)
      else if (deepEqual(re, bl)) continue
      else {
        conflicts.push(`${bucket}:${key}:deleted`)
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
    const res = unionNotes(b[bucket], l[bucket], r[bucket], ['updatedAt', 'createdAt'], bucket, losers)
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
  return { items: [out] as unknown as JsonRecord[], conflicts }
}

function lastReadOf(reading: unknown): number {
  const stats = asRecord(asRecord(reading)?.stats) ?? {}
  return timeOf(stats, ['lastReadTime'])
}

function mergeReading(base: unknown, local: unknown, remote: unknown, losers: RecordLoser[]): NoteUnionResult {
  const b = asRecord(base) ?? {}
  const l = asRecord(local) ?? {}
  const r = asRecord(remote) ?? {}
  const conflicts: string[] = []
  const newer = lastReadOf(r) > lastReadOf(l) ? r : l
  const out: JsonRecord = { ...b, ...newer }
  const sessions = unionNotes(b.sessions, l.sessions, r.sessions, ['start'], 'session', losers)
  const readthroughs = unionNotes(b.readthroughs, l.readthroughs, r.readthroughs, ['start'], 'readthrough', losers)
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

/** 一本书的三方合并：字段级合并，notes/reading 嵌套递归；真冲突上报，时间戳兜底。 */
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
    if (noteRes.conflicts.length) conflicts.push('notes')
  }
  if (local.reading !== undefined || remote.reading !== undefined || b.reading !== undefined) {
    out.reading = readingRes.items[0]
    if (readingRes.conflicts.length) conflicts.push('reading')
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
    labelOf: bookLabel,
    ...set,
  } as DataRecordSet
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
