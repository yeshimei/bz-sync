/**
 * 通用 JSON 数据文件适配器（bz 全家桶插件数据同步的公共底座）。
 *
 * 每个 JSON 文件当作一条「文档记录」参与同步（collection = `<插件id>:<文件名>`），
 * 合并走三方递归合并（deepMergeJson）：
 *  - 两边改的是不同字段 / 不同条目 → 自动合并，不打扰用户；
 *  - 对象数组（条目带 id / key / filePath 等身份字段）按身份做并集，条目内字段再递归合并；
 *  - 同一条目两边都改且都带 updatedAt 等时间戳 → 取较新的一份（自动处理）；
 *  - 仍然无法自动决定的标量冲突 → 冒泡到顶层字段名，交给冲突解决界面（逐字段选本地 / 对方）。
 *
 * 写回保持 JSON 原貌（2 空格缩进 + 末尾换行），数组根文档用 `{ $items: [...] }` 包装记录。
 */
import type { JsonRecord } from '../types'
import type { FilePort } from '../../platform/file-port'
import { utf8Decode, utf8Encode } from '../bytes'
import { deepEqual } from '../record'
import { sha256 } from '../hash'
import type { DataAdapter, DataRecordSet } from './bz-bill'

const MAX_DOC_BYTES = 32 * 1024 * 1024
export const ARRAY_ROOT_KEY = '$items'

const IDENTITY_FIELDS = ['id', 'key', 'filePath', 'uuid', 'name'] as const
const STAMP_FIELDS = ['updatedAt', 'updated_at', 'modifiedAt'] as const

type Dict = Record<string, unknown>

function isPlainObject(value: unknown): value is Dict {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function identityOf(value: unknown): string | null {
  if (!isPlainObject(value)) return null
  for (const field of IDENTITY_FIELDS) {
    const v = value[field]
    if (typeof v === 'string' && v) return `${field}:${v}`
    if (typeof v === 'number' && Number.isFinite(v)) return `${field}:${v}`
  }
  return null
}

function stampOf(value: unknown): number {
  if (!isPlainObject(value)) return 0
  for (const field of STAMP_FIELDS) {
    const v = value[field]
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v) {
      const t = Date.parse(v)
      if (Number.isFinite(t)) return t
    }
  }
  return 0
}

interface MergeOutcome {
  value: unknown
  conflict: boolean
}

/** undefined 表示「键不存在 / 已删除」 */
function mergeValue(base: unknown, local: unknown, remote: unknown): MergeOutcome {
  if (deepEqual(local, remote)) return { value: local, conflict: false }
  if (deepEqual(local, base)) return { value: remote, conflict: false }
  if (deepEqual(remote, base)) return { value: local, conflict: false }

  if (isPlainObject(local) && isPlainObject(remote)) {
    const b = isPlainObject(base) ? base : {}
    const out: Dict = {}
    let conflict = false
    const keys = new Set([...Object.keys(b), ...Object.keys(local), ...Object.keys(remote)])
    for (const key of keys) {
      const res = mergeValue(b[key], local[key], remote[key])
      if (res.conflict) conflict = true
      if (res.value !== undefined) out[key] = res.value
    }
    return { value: out, conflict }
  }

  if (Array.isArray(local) && Array.isArray(remote)) {
    const localArr = local as unknown[]
    const remoteArr = remote as unknown[]
    const baseArr: unknown[] = Array.isArray(base) ? (base as unknown[]) : []
    const keyed =
      [...baseArr, ...localArr, ...remoteArr].every((item) => identityOf(item) !== null) &&
      (localArr.length > 0 || remoteArr.length > 0 || baseArr.length > 0)
    if (!keyed) return { value: localArr, conflict: true }
    const toMap = (arr: unknown[]): Map<string, Dict> => {
      const map = new Map<string, Dict>()
      for (const item of arr) {
        const key = identityOf(item)
        if (key) map.set(key, item as Dict)
      }
      return map
    }
    const bMap = toMap(baseArr)
    const lMap = toMap(localArr)
    const rMap = toMap(remoteArr)
    const order: string[] = []
    for (const map of [lMap, rMap]) {
      for (const key of map.keys()) if (!order.includes(key)) order.push(key)
    }
    for (const key of bMap.keys()) if (!order.includes(key)) order.push(key)
    const out: unknown[] = []
    let conflict = false
    for (const key of order) {
      const bv = bMap.get(key)
      const lv = lMap.get(key)
      const rv = rMap.get(key)
      if (lv && rv) {
        if (deepEqual(lv, rv)) {
          out.push(lv)
          continue
        }
        if (deepEqual(lv, bv)) {
          out.push(rv)
          continue
        }
        if (deepEqual(rv, bv)) {
          out.push(lv)
          continue
        }
        const tsL = stampOf(lv)
        const tsR = stampOf(rv)
        if (tsL > 0 && tsR > 0 && tsL !== tsR) {
          out.push(tsL > tsR ? lv : rv)
          continue
        }
        const res = mergeValue(bv, lv, rv)
        if (res.conflict) conflict = true
        if (res.value !== undefined) out.push(res.value)
        continue
      }
      if (lv && !rv) {
        if (!bv) out.push(lv)
        else if (deepEqual(lv, bv)) continue // 对面删了，本机没改：跟着删
        else {
          conflict = true
          out.push(lv)
        }
        continue
      }
      if (rv && !lv) {
        if (!bv) out.push(rv)
        else if (deepEqual(rv, bv)) continue // 本机删了，对面没改：跟着删
        else {
          conflict = true
          out.push(rv)
        }
        continue
      }
      // 两边都不在了：删除
    }
    return { value: out, conflict }
  }

  return { value: local, conflict: true }
}

export interface DocMerge {
  record: JsonRecord
  /** 需要用户决定的顶层字段名（与冲突解决界面 / resolveRecord 口径一致） */
  conflicts: string[]
}

/** 顶层按字段拆：每个顶层字段独立递归合并，冲突冒泡成顶层字段名 */
export function mergeJsonDoc(base: JsonRecord | undefined, local: JsonRecord, remote: JsonRecord): DocMerge {
  if (deepEqual(local, remote)) return { record: local, conflicts: [] }
  if (deepEqual(local, base)) return { record: remote, conflicts: [] }
  if (deepEqual(remote, base)) return { record: local, conflicts: [] }
  const b = base ?? {}
  const out: JsonRecord = {}
  const conflicts: string[] = []
  const keys = new Set([...Object.keys(b), ...Object.keys(local), ...Object.keys(remote)])
  for (const key of keys) {
    const res = mergeValue(b[key], local[key], remote[key])
    if (res.conflict) conflicts.push(key)
    if (res.value !== undefined) out[key] = res.value
  }
  return { record: out, conflicts: conflicts.sort() }
}

/** 按用户选定的字段取舍（choices 为空时保留自动合并结果） */
export function resolveJsonDoc(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
  choices: Record<string, 'local' | 'remote'>,
): JsonRecord {
  const merged = mergeJsonDoc(base, local, remote).record
  const out: JsonRecord = { ...merged }
  for (const [field, side] of Object.entries(choices)) {
    const pick = side === 'local' ? local[field] : remote[field]
    if (pick === undefined) delete out[field]
    else out[field] = pick
  }
  return out
}

export interface JsonDocFile {
  /** 集合内记录 id（同一插件内稳定，如 `memo.json`） */
  id: string
  /** 库内相对路径 */
  path: string
  label: string
  reloadPlugin?: string
}

export interface JsonDocAdapterOptions {
  /** 插件 id，同时作为集合 key 前缀与开关判定依据 */
  id: string
  label: string
  reloadPlugin?: string
  /** 当前本地存在的文档文件列表（缺失的文件不返回） */
  listFiles: (port: FilePort, configDir: string) => Promise<JsonDocFile[]>
  /** 按记录 id 解析文件落点（本地还没有这份文件、接对端记录 / 解决冲突时用） */
  resolvePath: (id: string, port: FilePort, configDir: string) => Promise<string | null>
}

export function wrapDocRoot(parsed: unknown): JsonRecord {
  if (Array.isArray(parsed)) return { [ARRAY_ROOT_KEY]: parsed }
  if (isPlainObject(parsed)) return parsed
  return {}
}

export class JsonDocAdapter implements DataAdapter {
  readonly id: string
  readonly label: string
  private readonly opts: JsonDocAdapterOptions

  constructor(opts: JsonDocAdapterOptions) {
    this.opts = opts
    this.id = opts.id
    this.label = opts.label
  }

  private makeSet(file: JsonDocFile, records: Map<string, JsonRecord>, fileHash: string, mtime: number, valid: boolean, error?: string): DataRecordSet {
    return {
      key: `${this.id}:${file.id}`,
      label: file.label,
      path: file.path,
      format: 'json',
      idField: 'id',
      timestampField: 'updatedAt',
      reloadPlugin: file.reloadPlugin ?? this.opts.reloadPlugin,
      records,
      order: [file.id],
      valid,
      fileHash,
      mtime,
      error,
      docId: file.id,
      mergeRecord: (base, local, remote) => mergeJsonDoc(base, local, remote),
      resolveRecord: (base, local, remote, _timestampField, choices) => resolveJsonDoc(base, local, remote, choices),
      labelOf: () => file.label,
    }
  }

  async detect(port: FilePort, configDir: string): Promise<DataRecordSet[]> {
    let files: JsonDocFile[]
    try {
      files = await this.opts.listFiles(port, configDir)
    } catch {
      return []
    }
    const out: DataRecordSet[] = []
    for (const file of files) {
      const stat = await port.stat(file.path).catch(() => null)
      if (!stat || stat.size > MAX_DOC_BYTES) continue
      let bytes: Uint8Array
      try {
        bytes = await port.read(file.path)
      } catch {
        continue
      }
      let parsed: unknown
      let valid = true
      let error: string | undefined
      try {
        parsed = JSON.parse(utf8Decode(bytes))
      } catch {
        parsed = {}
        valid = false
        error = 'json-parse-failed'
      }
      const records = new Map<string, JsonRecord>([[file.id, wrapDocRoot(parsed)]])
      out.push(this.makeSet(file, records, sha256(bytes), stat.mtime, valid, error))
    }
    return out
  }

  async discover(key: string, port: FilePort, configDir: string): Promise<DataRecordSet | undefined> {
    const prefix = `${this.id}:`
    if (!key.startsWith(prefix)) return
    const id = key.slice(prefix.length)
    if (!id || id.includes('..') || id.startsWith('/')) return
    const path = await this.opts.resolvePath(id, port, configDir)
    if (!path) return
    return this.makeSet({ id, path, label: `${this.label} · ${id}` }, new Map(), '', 0, true)
  }

  async write(
    port: FilePort,
    set: DataRecordSet,
    records: Map<string, JsonRecord>,
    _order: string[],
  ): Promise<void> {
    const id = set.docId ?? set.key.slice(this.id.length + 1)
    const record = records.get(id) ?? {}
    const root = Array.isArray(record[ARRAY_ROOT_KEY]) ? record[ARRAY_ROOT_KEY] : record
    const bytes = utf8Encode(`${JSON.stringify(root, null, 2)}\n`)
    const temp = `${set.path}.bz-sync-tmp`
    await port.mkdir(set.path.slice(0, Math.max(0, set.path.lastIndexOf('/'))))
    await port.write(temp, bytes)
    await port.rename(temp, set.path)
  }
}
