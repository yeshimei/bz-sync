/**
 * bz reader 适配器：书架按「书」对齐，书里的划线 / 想法 / 书签按「条」取并集。
 *
 * 数据源是 `<dataDir>/bz-reader.json` 一份 JSON；不能整文件覆盖——那会把
 * 另一台设备刚写的进度、另一条想法一起盖掉。这里把每本书当成一条记录，
 * 笔记数组按 id 做并集，阅读进度取双方较新的那一份。
 *
 * 只读业务 JSON，不碰 `.obsidian/plugins/bz-reader/data.json` 里的激活码与 Key。
 */
import type { JsonRecord } from '../types'
import type { FilePort } from '../../platform/file-port'
import { utf8Decode, utf8Encode } from '../bytes'
import { sha256 } from '../hash'
import { deepEqual } from '../record'
import type { DataRecordSet, DataAdapter } from './bz-bill'

const DEFAULT_DATA_DIR = 'bz-reader/storage'
const MAX_DATA_FILE = 32 * 1024 * 1024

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

function itemKey(item: JsonRecord, index: number): string {
  const id = item.id
  if (typeof id === 'string') return id
  const start = item.start
  if (typeof start === 'number') return `start:${start}`
  return `#${index}`
}

/**
 * 按 id 取并集：只在一侧出现 → 保留；两侧都有且不同 → 时间新者胜。
 * 删除不在这里传播——划线/想法是「只增不改」的记录，并集就是产品口径。
 */
function unionById(
  base: unknown,
  local: unknown,
  remote: unknown,
  timeFields: string[],
): unknown[] {
  const b = Array.isArray(base) ? base.map(asRecord).filter(Boolean) as JsonRecord[] : []
  const l = Array.isArray(local) ? local.map(asRecord).filter(Boolean) as JsonRecord[] : []
  const r = Array.isArray(remote) ? remote.map(asRecord).filter(Boolean) as JsonRecord[] : []
  const bMap = new Map(b.map((item, i) => [itemKey(item, i), item]))
  const lMap = new Map(l.map((item, i) => [itemKey(item, i), item]))
  const rMap = new Map(r.map((item, i) => [itemKey(item, i), item]))
  const order: string[] = []
  for (const map of [bMap, lMap, rMap]) {
    for (const key of map.keys()) if (!order.includes(key)) order.push(key)
  }
  const out: JsonRecord[] = []
  for (const key of order) {
    const bl = bMap.get(key)
    const lo = lMap.get(key)
    const re = rMap.get(key)
    if (lo && re) {
      if (deepEqual(lo, re)) out.push(lo)
      else out.push(timeOf(re, timeFields) > timeOf(lo, timeFields) ? re : lo)
    } else if (lo) {
      out.push(lo)
    } else if (re) {
      out.push(re)
    } else if (bl) {
      out.push(bl)
    }
  }
  return out
}

function mergeNotes(base: unknown, local: unknown, remote: unknown): JsonRecord {
  const b = asRecord(base) ?? {}
  const l = asRecord(local) ?? {}
  const r = asRecord(remote) ?? {}
  return {
    ...b,
    ...l,
    ...r,
    highlights: unionById(b.highlights, l.highlights, r.highlights, ['updatedAt', 'createdAt']),
    excerpts: unionById(b.excerpts, l.excerpts, r.excerpts, ['updatedAt', 'createdAt']),
    bookmarks: unionById(b.bookmarks, l.bookmarks, r.bookmarks, ['createdAt']),
  }
}

function lastReadOf(reading: unknown): number {
  const stats = asRecord(asRecord(reading)?.stats) ?? {}
  return timeOf(stats, ['lastReadTime'])
}

function mergeReading(base: unknown, local: unknown, remote: unknown): JsonRecord {
  const b = asRecord(base) ?? {}
  const l = asRecord(local) ?? {}
  const r = asRecord(remote) ?? {}
  const newer = lastReadOf(r) > lastReadOf(l) ? r : l
  const out: JsonRecord = { ...b, ...newer }
  out.sessions = unionById(b.sessions, l.sessions, r.sessions, ['start'])
  out.readthroughs = unionById(b.readthroughs, l.readthroughs, r.readthroughs, ['start'])
  return out
}

/** 一本书的三方合并：字段按时间新者胜，笔记按条并集，进度取较新的一份 */
export function mergeReaderBook(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
): JsonRecord {
  const b = base ?? {}
  const fields = new Set([...Object.keys(b), ...Object.keys(local), ...Object.keys(remote)])
  const localTs = timeOf(local, ['updatedAt', 'notesUpdatedAt'])
  const remoteTs = timeOf(remote, ['updatedAt', 'notesUpdatedAt'])
  const out: JsonRecord = {}
  for (const field of fields) {
    if (field === 'notes' || field === 'reading') continue
    const bv = b[field]
    const lv = local[field]
    const rv = remote[field]
    if (deepEqual(lv, rv)) out[field] = lv
    else if (deepEqual(lv, bv)) out[field] = rv
    else if (deepEqual(rv, bv)) out[field] = lv
    else out[field] = remoteTs > localTs ? rv : lv
  }
  if (local.notes !== undefined || remote.notes !== undefined || b.notes !== undefined) {
    out.notes = mergeNotes(b.notes, local.notes, remote.notes)
  }
  if (local.reading !== undefined || remote.reading !== undefined || b.reading !== undefined) {
    out.reading = mergeReading(b.reading, local.reading, remote.reading)
  }
  out.updatedAt = Math.max(timeOf(local, ['updatedAt']), timeOf(remote, ['updatedAt']), timeOf(b, ['updatedAt']))
  const notesAt = Math.max(
    timeOf(local, ['notesUpdatedAt']),
    timeOf(remote, ['notesUpdatedAt']),
    timeOf(b, ['notesUpdatedAt']),
  )
  if (notesAt > 0) out.notesUpdatedAt = notesAt
  return out
}

function bookLabel(record: JsonRecord | undefined, id: string): string {
  const meta = asRecord(record?.meta) ?? {}
  const title = typeof meta.title === 'string' ? meta.title.trim() : ''
  return title || id
}

export class ReaderAdapter implements DataAdapter {
  id = 'bz-reader'
  label = 'bz reader 书架'

  async discover(key: string, port: FilePort, configDir: string): Promise<DataRecordSet | undefined> {
    if (key !== 'bz-reader:books') return
    const dir = await readDataDir(port, configDir)
    return {
      key: 'bz-reader:books',
      label: 'bz reader · 书架',
      path: `${dir}/bz-reader.json`,
      format: 'json',
      idField: 'id',
      timestampField: 'updatedAt',
      reloadPlugin: 'bz-reader',
      records: new Map(),
      order: [],
      valid: true,
      fileHash: '',
      mtime: 0,
      mergeRecord: (base, local, remote) => ({ record: mergeReaderBook(base, local, remote), conflicts: [] }),
      labelOf: bookLabel,
    }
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
    if (books.length === 0) {
      return [
        {
          key: 'bz-reader:books',
          label: 'bz reader · 书架',
          path,
          format: 'json',
          idField: 'id',
          timestampField: 'updatedAt',
          reloadPlugin: 'bz-reader',
          records,
          order,
          valid: true,
          fileHash: sha256(bytes),
          mtime: stat.mtime,
          mergeRecord: (base, local, remote) => ({ record: mergeReaderBook(base, local, remote), conflicts: [] }),
          labelOf: bookLabel,
        },
      ]
    }
    return [
      {
        key: 'bz-reader:books',
        label: 'bz reader · 书架',
        path,
        format: 'json',
        idField: 'id',
        timestampField: 'updatedAt',
        reloadPlugin: 'bz-reader',
        records,
        order,
        valid: true,
        fileHash: sha256(bytes),
        mtime: stat.mtime,
        mergeRecord: (base, local, remote) => ({ record: mergeReaderBook(base, local, remote), conflicts: [] }),
        labelOf: bookLabel,
      },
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
