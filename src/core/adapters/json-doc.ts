/**
 * 通用 JSON 数据文件适配器（bz 全家桶插件数据同步的公共底座）。
 *
 * 每个 JSON 文件当作一条「文档记录」参与同步（collection = `<插件id>:<文件名>`），
 * 合并走三方递归合并（§17/§18/§28）：
 *  - 两边改的是不同字段 / 不同条目 → 自动合并，不打扰用户；
 *  - 对象数组按身份字段对齐（身份字段可配；缺稳定 id 时退内容指纹），条目内先做
 *    字段级三方合并，只有同一叶子字段真冲突才冒泡；
 *  - 原始值 / 无身份对象数组按并集合并（确定顺序、去重），保留删除语义；
 *  - 两边同时新增同一条目 / 同一键 → 先递归深合并，冲突叶子才上报；
 *  - 时间戳决胜落败的整条 / 整字段不静默丢弃，记入 `losers` 供 engine 落恢复中心
 *    或冲突记录（§19）；返回结构新增字段全部可选，旧调用方不受影响。
 *
 * 冲突定位到最小子路径（对象 `a.b.c`；数组条目 `items[id:x].title`）；解决时
 * 只精准覆盖该子路径，保留自动合并的兄弟字段 / 兄弟条目；旧顶层字段名仍兼容。
 *
 * 写回保持 JSON 原貌（缩进 / 换行 / 顶层 key 顺序尽量保留，§23）；写前复核磁盘
 * 哈希，发现外部并发改动先备份现状再拒绝覆盖。
 */
import type { JsonRecord } from '../types'
import type { FilePort } from '../../platform/file-port'
import { parentDir } from '../../platform/file-port'
import { utf8Decode, utf8Encode } from '../bytes'
import { deepEqual, hashRecord } from '../record'
import { sha256 } from '../hash'
import { atomicWriteFile, backupFilePathFor } from '../../platform/atomic-file'
import type { DataAdapter, DataRecordSet } from './bz-bill'
import { parseJsonArray } from './jsonl'

const MAX_DOC_BYTES = 32 * 1024 * 1024
export const ARRAY_ROOT_KEY = '$items'

const DEFAULT_IDENTITY_FIELDS = ['id', 'key', 'filePath', 'uuid', 'name']
const STAMP_FIELDS = ['updatedAt', 'updated_at', 'modifiedAt'] as const

type Dict = Record<string, unknown>

function isPlainObject(value: unknown): value is Dict {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 时间戳决胜 / 冲突落败的一侧条目（§19：供 engine 持久化到恢复中心 / 冲突记录） */
export interface MergeLoser {
  /** 字段路径（从文档根算起），定位是哪个条目哪个字段 */
  path: string[]
  /** 条目身份（身份字段值或内容指纹）；无则 null */
  identity: string | null
  /** 决胜后保留下来的一侧 */
  winner: 'local' | 'remote'
  base: unknown
  local: unknown
  remote: unknown
  /** timestamp = 时间戳决胜；conflict = 字段真冲突（落败侧随冲突记录保存） */
  reason: 'timestamp' | 'conflict'
}

interface DocOutcome {
  value: unknown
  /** 冲突叶子路径（相对本次调用起点）；空数组 = 已自动合并 */
  conflictPaths: string[][]
  losers: MergeLoser[]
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

function stampToNum(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value) {
    const t = Date.parse(value)
    if (Number.isFinite(t)) return t
  }
  return 0
}

/** 剔除时间戳字段后规范化：内容指纹不被 updatedAt 这类本地戳带偏。 */
function stripStamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripStamps)
  if (isPlainObject(value)) {
    const out: Dict = {}
    for (const [key, v] of Object.entries(value)) {
      if ((STAMP_FIELDS as readonly string[]).includes(key)) continue
      out[key] = stripStamps(v)
    }
    return out
  }
  return value
}

function fingerprintOf(value: unknown): string {
  return `fp:${hashRecord(stripStamps(value))}`
}

function identityKey(item: unknown, fields: readonly string[], index: number): string {
  if (isPlainObject(item)) {
    for (const field of fields) {
      const v = item[field]
      if (typeof v === 'string' && v) return `id:${field}:${v}`
      if (typeof v === 'number' && Number.isFinite(v)) return `id:${field}:${v}`
    }
    // 缺稳定身份字段：退内容指纹，避免同内容被当成两条、删除后又复活
    return fingerprintOf(item)
  }
  if (item === null) return 'sc:null'
  return `sc:${typeof item}:${JSON.stringify(item)}`
}

function identityLabel(item: unknown, fields: readonly string[]): string | null {
  if (!isPlainObject(item)) return null
  for (const field of fields) {
    const v = item[field]
    if (typeof v === 'string' && v) return `${field}:${v}`
    if (typeof v === 'number' && Number.isFinite(v)) return `${field}:${v}`
  }
  return fingerprintOf(item)
}

/** 数组条目在路径里的编码段：`[identityKey]`，与对象键段用点分隔。 */
function arraySegment(key: string): string {
  return `[${key}]`
}

/** 路径拼展示键：方括号条目段前不加点，输出 `items[id:x].title`。 */
function joinDocPath(path: string[]): string {
  return path
    .map((seg, i) => (seg.startsWith('[') ? seg : i === 0 ? seg : `.${seg}`))
    .join('')
}

/** 解析点分子路径：`[id:x]` 方括号段整体作为一段，内部不含点分隔。 */
export function parseDocPath(key: string): string[] {
  const out: string[] = []
  let i = 0
  let buf = ''
  const flush = (): void => {
    if (buf) {
      out.push(buf)
      buf = ''
    }
  }
  while (i < key.length) {
    const ch = key[i]
    if (ch === '[') {
      flush()
      const end = key.indexOf(']', i)
      if (end < 0) {
        out.push(key.slice(i))
        break
      }
      out.push(key.slice(i, end + 1))
      i = end + 1
    } else if (ch === '.') {
      flush()
      i += 1
    } else {
      buf += ch
      i += 1
    }
  }
  flush()
  return out
}

function segmentIdentity(segment: string): string | null {
  if (segment.startsWith('[') && segment.endsWith(']')) return segment.slice(1, -1)
  return null
}

/** 沿路径取值；任一段落空返回 undefined。 */
function getDocPath(obj: unknown, path: string[], fields: readonly string[]): unknown {
  let cur = obj
  for (const segment of path) {
    if (segment.startsWith('[')) {
      if (!Array.isArray(cur)) return undefined
      const key = segmentIdentity(segment)
      cur = cur.find((item, index) => identityKey(item, fields, index) === key)
    } else {
      if (!isPlainObject(cur)) return undefined
      cur = cur[segment]
    }
  }
  return cur
}

/** 沿路径写值；父链缺失时补对象；数组条目缺失时不新增（选择只作用于已有条目）。 */
function setDocPath(root: Dict, path: string[], value: unknown, fields: readonly string[]): void {
  let cur: unknown = root
  for (let i = 0; i < path.length - 1; i += 1) {
    const segment = path[i]!
    if (segment.startsWith('[')) {
      if (!Array.isArray(cur)) return
      const key = segmentIdentity(segment)
      const next = (cur as unknown[]).find((item: unknown, index: number) => identityKey(item, fields, index) === key)
      if (!isPlainObject(next)) return
      cur = next
    } else {
      if (!isPlainObject(cur)) return
      const existing = cur[segment]
      const next = isPlainObject(existing) ? existing : Array.isArray(existing) ? existing : {}
      cur[segment] = next
      cur = next
    }
  }
  const last = path[path.length - 1]!
  if (!isPlainObject(cur)) return
  if (last.startsWith('[')) {
    if (!Array.isArray(cur)) return
    const key = segmentIdentity(last)
    const index = cur.findIndex((item, idx) => identityKey(item, fields, idx) === key)
    if (index < 0) return
    if (value === undefined) cur.splice(index, 1)
    else cur[index] = value
    return
  }
  if (value === undefined) delete cur[last]
  else cur[last] = value
}

function mergeValue(
  base: unknown,
  local: unknown,
  remote: unknown,
  path: string[],
  identityFields: readonly string[],
  losers: MergeLoser[],
): DocOutcome {
  const empty: DocOutcome = { value: local, conflictPaths: [], losers }
  if (deepEqual(local, remote)) return empty
  if (deepEqual(local, base)) return { value: remote, conflictPaths: [], losers }
  if (deepEqual(remote, base)) return empty

  // 时间戳元字段不参与冲突判断：解析成毫秒选较新一侧，写回保留原始类型
  // （ISO 字符串仍是字符串，epoch 数字仍是数字），不把字符串戳归一化成 epoch。
  const stampKey = path[path.length - 1]
  if (stampKey && (STAMP_FIELDS as readonly string[]).includes(stampKey)) {
    const stampCandidates: Array<{ raw: unknown; num: number }> = [
      { raw: base, num: stampToNum(base) },
      { raw: local, num: stampToNum(local) },
      { raw: remote, num: stampToNum(remote) },
    ]
    let best = stampCandidates[1]!
    for (const candidate of stampCandidates) {
      if (candidate.num > best.num) best = candidate
    }
    if (best.num > 0) return { value: best.raw, conflictPaths: [], losers }
  }

  // §28：两边同时新增的对象先递归深合并，无冲突字段自动并进来
  if (isPlainObject(local) && isPlainObject(remote)) {
    const b = isPlainObject(base) ? base : {}
    const out: Dict = {}
    const conflictPaths: string[][] = []
    const keys = new Set([...Object.keys(b), ...Object.keys(local), ...Object.keys(remote)])
    for (const key of keys) {
      // 一侧缺键视为该侧未改：跟着另一侧，不报冲突
      if (!(key in remote)) {
        out[key] = (local as Record<string, unknown>)[key]
        continue
      }
      if (!(key in local)) {
        out[key] = (remote as Record<string, unknown>)[key]
        continue
      }
      const res = mergeValue(b[key], (local as Record<string, unknown>)[key], (remote as Record<string, unknown>)[key], [...path, key], identityFields, losers)
      conflictPaths.push(...res.conflictPaths)
      if (res.value !== undefined) out[key] = res.value
    }
    return { value: out, conflictPaths, losers }
  }

  if (Array.isArray(local) && Array.isArray(remote)) {
    return mergeArrays(base, local, remote, path, identityFields, losers)
  }

  // 叶子真冲突：落败两侧随冲突记录保存，这里只标记冲突，默认保留本地
  losers.push({
    path,
    identity: null,
    winner: 'local',
    base: base ?? null,
    local,
    remote,
    reason: 'conflict',
  })
  return { value: local, conflictPaths: [[...path]], losers }
}

/** 原始值（非对象）条目的计数键；与对象身份键互不干扰。 */
function scalarKey(item: unknown): string {
  if (item === null) return 'sc:null'
  return `sc:${typeof item}:${JSON.stringify(item)}`
}

/**
 * 原始值数组按多重集并集合并（§18）：
 * 每个值保留次数 = max(base 存活次数, local 次数, remote 次数)；
 * 顺序按 base 首次出现序 → local 剩余序 → remote 剩余序，确定性可复现。
 * 两侧各自新增同一标量各 1 次：max(1,1)=1，不会翻倍。
 */
function mergeScalarArrays(bArr: unknown[], lArr: unknown[], rArr: unknown[]): DocOutcome {
  const count = (arr: unknown[]): Map<string, number> => {
    const m = new Map<string, number>()
    for (const item of arr) m.set(scalarKey(item), (m.get(scalarKey(item)) ?? 0) + 1)
    return m
  }
  const cB = count(bArr)
  const cL = count(lArr)
  const cR = count(rArr)
  const order: string[] = []
  const firstValue = new Map<string, unknown>()
  const collect = (arr: unknown[]): void => {
    for (const item of arr) {
      const key = scalarKey(item)
      if (!order.includes(key)) {
        order.push(key)
        firstValue.set(key, item)
      }
    }
  }
  collect(bArr)
  collect(lArr)
  collect(rArr)
  const keptTimes = (key: string): number => {
    const cb = cB.get(key) ?? 0
    const cl = cL.get(key) ?? 0
    const cr = cR.get(key) ?? 0
    if (cl === 0 && cr === 0) return 0
    // 一侧删、另一侧相对 base 没改：跟着删（与对象条目删除语义一致）
    if (cl < cb && cr === cb) return cl
    if (cr < cb && cl === cb) return cr
    return Math.max(cl, cr)
  }
  const out: unknown[] = []
  for (const key of order) {
    const times = keptTimes(key)
    for (let i = 0; i < times; i += 1) out.push(firstValue.get(key))
  }
  return { value: out, conflictPaths: [], losers: [] }
}

function mergeArrays(
  base: unknown,
  local: unknown,
  remote: unknown,
  path: string[],
  identityFields: readonly string[],
  losers: MergeLoser[],
): DocOutcome {
  const bArr: unknown[] = Array.isArray(base) ? base : []
  const lArr: unknown[] = Array.isArray(local) ? local : []
  const rArr: unknown[] = Array.isArray(remote) ? remote : []

  // 整组都是原始值：走多重集并集，不按身份键去重折叠
  if ([...bArr, ...lArr, ...rArr].every((item) => !isPlainObject(item))) {
    return mergeScalarArrays(bArr, lArr, rArr)
  }

  const toMap = (arr: unknown[]): Map<string, unknown> => {
    const map = new Map<string, unknown>()
    arr.forEach((item, i) => map.set(identityKey(item, identityFields, i), item))
    return map
  }
  const bMap = toMap(bArr)
  const lMap = toMap(lArr)
  const rMap = toMap(rArr)

  // 确定顺序：base 原有顺序 → 本地新增 → 远端新增
  const order: string[] = []
  for (const map of [bMap, lMap, rMap]) {
    for (const key of map.keys()) if (!order.includes(key)) order.push(key)
  }

  const out: unknown[] = []
  const conflictPaths: string[][] = []
  for (const key of order) {
    const bv = bMap.get(key)
    const lv = lMap.get(key)
    const rv = rMap.get(key)
    const seg = arraySegment(key)
    if (lv !== undefined && rv !== undefined) {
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
      // §17：条目先做字段级三方合并，而不是按 updatedAt 整条覆盖
      const res = mergeValue(bv, lv, rv, [...path, seg], identityFields, losers)
      if (!res.conflictPaths.length) {
        if (res.value !== undefined) out.push(res.value)
        continue
      }
      // 字段级合并仍有冲突：两边条目都带时间戳时按条目时间戳决胜，落败值进 losers
      const tsL = stampOf(lv)
      const tsR = stampOf(rv)
      if (tsL > 0 && tsR > 0 && tsL !== tsR) {
        const winner: 'local' | 'remote' = tsL > tsR ? 'local' : 'remote'
        const picked = winner === 'local' ? lv : rv
        losers.push({
          path: [...path, seg],
          identity: identityLabel(lv, [...identityFields]),
          winner,
          base: bv ?? null,
          local: lv,
          remote: rv,
          reason: 'timestamp',
        })
        out.push(picked)
      } else {
        for (const cp of res.conflictPaths) conflictPaths.push(cp)
        if (res.value !== undefined) out.push(res.value)
      }
      continue
    }
    if (lv !== undefined && rv === undefined) {
      if (bv === undefined) out.push(lv) // 本地新增
      else if (deepEqual(lv, bv)) continue // 对面删了，本机没改：跟着删
      else {
        // 一边删除、另一边改过：删除-修改冲突，定位到条目（无法再细化到字段）
        conflictPaths.push([...path, seg])
        out.push(lv)
      }
      continue
    }
    if (rv !== undefined && lv === undefined) {
      if (bv === undefined) out.push(rv)
      else if (deepEqual(rv, bv)) continue
      else {
        conflictPaths.push([...path, seg])
        out.push(rv)
      }
    }
    // 两边都不在了：删除
  }
  return { value: out, conflictPaths, losers }
}

export interface DocMerge {
  record: JsonRecord
  /** 需要用户决定的最小子路径（点分；旧数据为顶层字段名） */
  conflicts: string[]
  /** 时间戳决胜 / 冲突中落败的一侧（§19，可选；engine 可据此落恢复中心） */
  losers?: MergeLoser[]
}

/** 顶层按字段拆：每个顶层字段独立递归合并，冲突冒泡成最小子路径 */
export function mergeJsonDoc(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
  identityFields?: readonly string[],
): DocMerge {
  const fields = identityFields ?? DEFAULT_IDENTITY_FIELDS
  if (deepEqual(local, remote)) return { record: local, conflicts: [], losers: [] }
  if (deepEqual(local, base)) return { record: remote, conflicts: [], losers: [] }
  if (deepEqual(remote, base)) return { record: local, conflicts: [], losers: [] }
  const b = base ?? {}
  const out: JsonRecord = {}
  const conflicts: string[] = []
  const losers: MergeLoser[] = []
  const keys = new Set([...Object.keys(b), ...Object.keys(local), ...Object.keys(remote)])
  for (const key of keys) {
    const res = mergeValue(b[key], local[key], remote[key], [key], fields, losers)
    for (const cp of res.conflictPaths) conflicts.push(joinDocPath(cp))
    if (res.value !== undefined) out[key] = res.value
  }
  return { record: out, conflicts: [...new Set(conflicts)].sort(), losers: losers.length ? losers : undefined }
}

/** 按用户选定的子路径取舍（choices 为空时保留自动合并结果）；只覆盖所选子路径，保留兄弟字段。 */
export function resolveJsonDoc(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
  choices: Record<string, 'local' | 'remote'>,
  identityFields?: readonly string[],
): JsonRecord {
  const fields = identityFields ?? DEFAULT_IDENTITY_FIELDS
  const merged = mergeJsonDoc(base, local, remote, fields).record
  const out: JsonRecord = { ...merged }
  for (const [choiceKey, side] of Object.entries(choices)) {
    const path = parseDocPath(choiceKey)
    if (path.length === 0) continue
    const src = side === 'local' ? local : remote
    setDocPath(out, path, getDocPath(src, path, fields), fields)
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
  /** 条目身份字段候选（按顺序取值；缺省 id/key/filePath/uuid/name） */
  identityFields?: string[]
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

/** 探测现有 JSON 的排版风格：缩进、结尾换行、顶层 key 顺序（§23 保格式）。 */
interface DocFormat {
  indent: string | number
  trailingNewline: boolean
  keyOrder: string[]
}

function detectFormat(text: string): DocFormat {
  let indent: string | number = 2
  const spaceMatch = /\n( +)\S/.exec(text)
  const tabMatch = /\n(\t+)\S/.exec(text)
  if (tabMatch && (!spaceMatch || tabMatch[1]!.length <= spaceMatch[1]!.length)) indent = '\t'
  else if (spaceMatch) indent = spaceMatch[1]!.length
  const trailingNewline = text.endsWith('\n')
  let keyOrder: string[] = []
  try {
    const parsed: unknown = JSON.parse(text)
    if (isPlainObject(parsed)) keyOrder = Object.keys(parsed)
  } catch {
    /* 坏文件：保留默认顺序 */
  }
  return { indent, trailingNewline, keyOrder }
}

function reorderKeys(value: unknown, keyOrder: string[]): unknown {
  if (!isPlainObject(value) || keyOrder.length === 0) return value
  const out: Dict = {}
  for (const key of keyOrder) if (key in value) out[key] = value[key]
  for (const key of Object.keys(value)) if (!(key in out)) out[key] = value[key]
  return out
}

export class JsonDocAdapter implements DataAdapter {
  readonly id: string
  readonly label: string
  private readonly opts: JsonDocAdapterOptions
  private readonly identityFields: readonly string[]

  constructor(opts: JsonDocAdapterOptions) {
    this.opts = opts
    this.id = opts.id
    this.label = opts.label
    this.identityFields = opts.identityFields ?? DEFAULT_IDENTITY_FIELDS
  }

  private makeSet(
    file: JsonDocFile,
    records: Map<string, JsonRecord>,
    fileHash: string,
    mtime: number,
    valid: boolean,
    error?: string,
    issues?: DataRecordSet['issues'],
    preservedItems?: DataRecordSet['preservedItems'],
  ): DataRecordSet {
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
      issues,
      preservedItems,
      docId: file.id,
      mergeRecord: (base, local, remote) => {
        const m = mergeJsonDoc(base, local, remote, this.identityFields)
        return {
          record: m.record,
          conflicts: m.conflicts,
          losers: m.losers?.map((l) => ({
            field: joinDocPath(l.path),
            winner: l.winner,
            base: l.base,
            local: l.local,
            remote: l.remote,
            reason: l.reason,
          })),
        }
      },
      resolveRecord: (base, local, remote, _timestampField, choices) =>
        resolveJsonDoc(base, local, remote, choices, this.identityFields),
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
      const text = utf8Decode(bytes)
      let parsed: unknown
      let valid = true
      let error: string | undefined
      let issues: DataRecordSet['issues']
      let preservedItems: DataRecordSet['preservedItems']
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = {}
        valid = false
        error = 'bad-json-doc'
      }
      // 数组根：逐元素归位，坏元素原文保留到 preservedItems，写回时按原位附回（§22）
      if (valid && Array.isArray(parsed)) {
        const arrSet = parseJsonArray(text, this.identityFields)
        issues = arrSet.issues
        preservedItems = arrSet.preservedItems
        valid = arrSet.valid
        error = arrSet.error
        parsed = { [ARRAY_ROOT_KEY]: [...arrSet.records.values()] }
      } else {
        parsed = wrapDocRoot(parsed)
      }
      const records = new Map<string, JsonRecord>([[file.id, parsed as JsonRecord]])
      out.push(this.makeSet(file, records, sha256(bytes), stat.mtime, valid, error, issues, preservedItems))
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

    // §22：数组根里未能归位的坏元素按原下标顺序附回，不静默丢弃
    if (Array.isArray(root) && set.preservedItems?.length) {
      for (const item of [...set.preservedItems].sort((a, b) => a.index - b.index)) {
        root.push(JSON.parse(item.raw))
      }
    }

    // §23 写前复核：重读磁盘内容，基准哈希对得上才允许覆盖。
    let existingBytes: Uint8Array | undefined
    try {
      existingBytes = await port.read(set.path)
    } catch {
      existingBytes = undefined
    }

    if (existingBytes && existingBytes.length > 0 && set.fileHash) {
      if (sha256(existingBytes) !== set.fileHash) {
        // 外部并发改动：先把现状备份到同目录 .bz-sync-bak，再拒绝覆盖，不静默丢数据
        const bak = backupFilePathFor(set.path)
        const dir = parentDir(set.path)
        if (dir) await port.mkdir(dir)
        await port.write(bak, existingBytes)
        throw new Error('doc-concurrent-modified')
      }
    }

    let existingText: string | undefined
    if (existingBytes && existingBytes.length > 0) existingText = utf8Decode(existingBytes)

    // 现有文件本身坏 JSON：覆盖前先原样备份，避免重写丢掉不可解析的内容
    if (existingText !== undefined && existingBytes) {
      let parseable = true
      try {
        JSON.parse(existingText)
      } catch {
        parseable = false
      }
      if (!parseable) {
        const bak = backupFilePathFor(set.path)
        const dir = parentDir(set.path)
        if (dir) await port.mkdir(dir)
        await port.write(bak, existingBytes)
      }
    }

    const fmt: DocFormat =
      existingText !== undefined
        ? detectFormat(existingText)
        : { indent: 2, trailingNewline: true, keyOrder: [] }
    const normalized = Array.isArray(root) ? root : reorderKeys(root, fmt.keyOrder)
    const body = JSON.stringify(normalized, null, fmt.indent)
    const bytes = utf8Encode(fmt.trailingNewline ? `${body}\n` : body)
    await atomicWriteFile(port, set.path, bytes)
  }
}
