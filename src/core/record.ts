/**
 * 记录级合并：数据集合里每一条是一个独立单元（账单的一笔、一条划线、一条规则）。
 * 字段级判断，能自动合的绝不打扰；只有双方把同一叶子字段改成不同值才进冲突。
 * 冲突定位到最小子路径（`cfg.note` 这类点分路径），解决时只精准覆盖该子路径，
 * 保留兄弟字段 / 自动合并内容；旧的顶层字段名选择方式仍然兼容。
 */
import { sha256Text } from './hash'
import type { JsonRecord } from './types'

/** 稳定 JSON：对象键排序、递归，保证同一份数据在任何设备算出同一个哈希 */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v)).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`
}

export function hashRecord(record: unknown): string {
  return sha256Text(canonical(record))
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return false
  if (typeof a !== 'object') return false
  return canonical(a) === canonical(b)
}

export interface FieldDiff {
  /** 叶子子路径（点分，如 `cfg.note`）；顶层标量冲突时即字段名 */
  field: string
  base: unknown
  local: unknown
  remote: unknown
  /** 双方都改成了不同值 */
  conflict: boolean
}

/** 时间戳决胜 / 冲突落败的一侧（§19，可选；供 engine 落恢复中心 / 冲突记录） */
export interface RecordLoser {
  /** 落败叶子子路径（点分）；兼容旧调用方的顶层字段名 */
  field: string
  winner: 'local' | 'remote'
  base: unknown
  local: unknown
  remote: unknown
  reason: 'timestamp' | 'conflict'
}

export interface RecordMerge {
  record: JsonRecord
  /** 无法自动决定的叶子子路径（点分；旧数据为顶层字段名） */
  conflicts: string[]
  /** 落败一侧的值（§19，可选；旧调用方可忽略） */
  losers?: RecordLoser[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 数组条目身份字段候选，与 json-doc 适配器保持一致（缺稳定 id 时退索引段）。 */
const ARRAY_IDENTITY_FIELDS = ['id', 'key', 'filePath', 'uuid', 'name'] as const

/** 路径拼展示键：方括号条目段前不加点，输出 `items[id:id:x].title`，与 json-doc joinDocPath 一致。 */
function joinFieldPath(path: string[]): string {
  return path
    .map((seg, i) => (seg.startsWith('[') ? seg : i === 0 ? seg : `.${seg}`))
    .join('')
}

/** 数组条目在路径里的编码段：身份键 `[id:<field>:<value>]`，缺身份字段退索引 `[<index>]`。 */
function arrayIdentitySegment(item: unknown, index: number): string {
  if (isPlainObject(item)) {
    for (const field of ARRAY_IDENTITY_FIELDS) {
      const v = item[field]
      if (typeof v === 'string' && v) return `[id:${field}:${v}]`
      if (typeof v === 'number' && Number.isFinite(v)) return `[id:${field}:${v}]`
    }
  }
  return `[${index}]`
}

function valuesOf(record: JsonRecord | undefined, field: string): unknown {
  return record ? record[field] : undefined
}

/** 时间戳字段：字符串（ISO）或数字都能比 */
function tsOf(record: JsonRecord | undefined, field: string | undefined): number {
  if (!record || !field) return 0
  const v = record[field]
  if (typeof v === 'number') return v
  if (typeof v === 'string') {
    const t = Date.parse(v)
    return Number.isFinite(t) ? t : 0
  }
  return 0
}

/** 数组条目身份段匹配：`[id:<field>:<value>]` 对齐身份字段对象。 */
function matchArrayItem(item: unknown, segment: string): boolean {
  if (!isPlainObject(item)) return false
  const key = segment.startsWith('[') && segment.endsWith(']') ? segment.slice(1, -1) : segment
  if (!key.startsWith('id:')) return false
  const rest = key.slice(3)
  const colon = rest.indexOf(':')
  if (colon < 0) return false
  const field = rest.slice(0, colon)
  const expected = rest.slice(colon + 1)
  return String(item[field]) === expected
}

/** 按路径取值；路径任一段落空返回 undefined；支持 `[id:...]` 数组条目段。 */
export function getAtPath(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj
  for (const seg of path) {
    if (seg.startsWith('[')) {
      if (!Array.isArray(cur)) return undefined
      cur = cur.find((item) => matchArrayItem(item, seg))
    } else {
      if (!isPlainObject(cur)) return undefined
      cur = cur[seg]
    }
  }
  return cur
}

/** 按路径写值；父链缺失时补对象；value 为 undefined 时删除该键；支持 `[id:...]` 数组条目段。 */
export function setAtPath(root: Record<string, unknown>, path: string[], value: unknown): void {
  let cur: unknown = root
  for (let i = 0; i < path.length - 1; i += 1) {
    const seg = path[i]!
    if (seg.startsWith('[')) {
      if (!Array.isArray(cur)) return
      const next = cur.find((item) => matchArrayItem(item, seg))
      if (!isPlainObject(next)) return
      cur = next
    } else {
      if (!isPlainObject(cur)) return
      const existing = cur[seg]
      const next = isPlainObject(existing) ? existing : Array.isArray(existing) ? existing : {}
      cur[seg] = next
      cur = next
    }
  }
  const last = path[path.length - 1]!
  if (last.startsWith('[')) {
    if (!Array.isArray(cur)) return
    const index = cur.findIndex((item) => matchArrayItem(item, last))
    if (index < 0) return
    if (value === undefined) cur.splice(index, 1)
    else cur[index] = value
    return
  }
  if (!isPlainObject(cur)) return
  if (value === undefined) delete cur[last]
  else cur[last] = value
}

/** 点分路径拆段；兼容旧的顶层键（不含点），`[id:...]` 方括号段整体作为一段。 */
export function splitFieldPath(field: string): string[] {
  const out: string[] = []
  let i = 0
  let buf = ''
  const flush = (): void => {
    if (buf) {
      out.push(buf)
      buf = ''
    }
  }
  while (i < field.length) {
    const ch = field[i]
    if (ch === '[') {
      flush()
      const end = field.indexOf(']', i)
      if (end < 0) {
        out.push(field.slice(i))
        break
      }
      out.push(field.slice(i, end + 1))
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

/**
 * 冲突字段匹配：兼容旧顶层键与新点分子路径——
 * 相等，或互为父子前缀（`cfg` ↔ `cfg.note`）都视为命中。
 */
export function fieldMatches(needed: readonly string[], field: string): boolean {
  return needed.some(
    (f) => f === field || field.startsWith(`${f}.`) || f.startsWith(`${field}.`),
  )
}

interface FieldOutcome {
  value: unknown
  /** 冲突叶子路径（相对本次调用起点）；空数组 = 已自动合并 */
  conflictPaths: string[][]
}

/** 逐字段（递归到叶子）三方合并；冲突上报最小子路径，不把整对象冒泡成顶层冲突。 */
function mergeFieldAt(base: unknown, local: unknown, remote: unknown, path: string[]): FieldOutcome {
  if (deepEqual(local, remote)) return { value: local, conflictPaths: [] }
  if (deepEqual(local, base)) return { value: remote, conflictPaths: [] }
  if (deepEqual(remote, base)) return { value: local, conflictPaths: [] }
  // §28：两边同时新增 / 同改一个对象 → 先递归深合并，只有叶子真冲突才上报
  if (isPlainObject(local) && isPlainObject(remote)) {
    const b = isPlainObject(base) ? base : {}
    const out: Record<string, unknown> = {}
    const conflictPaths: string[][] = []
    const keys = new Set([...Object.keys(b), ...Object.keys(local), ...Object.keys(remote)])
    for (const key of keys) {
      // 一侧缺键视为该侧未改：跟着另一侧，不报冲突（删除语义由顶层记录级处理）
      if (!(key in remote)) {
        out[key] = (local as Record<string, unknown>)[key]
        continue
      }
      if (!(key in local)) {
        out[key] = (remote as Record<string, unknown>)[key]
        continue
      }
      const res = mergeFieldAt(b[key], (local as Record<string, unknown>)[key], (remote as Record<string, unknown>)[key], [...path, key])
      conflictPaths.push(...res.conflictPaths)
      if (res.value !== undefined) out[key] = res.value
    }
    return { value: out, conflictPaths }
  }
  if (Array.isArray(local) && Array.isArray(remote)) {
    return mergeFieldArray(base, local, remote, path)
  }
  return { value: local, conflictPaths: [[...path]] }
}

/** 数组按身份键对齐递归合并；条目内冲突继续下钻到叶子子路径，不把整组条目冒泡。 */
function mergeFieldArray(base: unknown, local: unknown, remote: unknown, path: string[]): FieldOutcome {
  const bArr: unknown[] = Array.isArray(base) ? base : []
  const lArr: unknown[] = Array.isArray(local) ? local : []
  const rArr: unknown[] = Array.isArray(remote) ? remote : []
  const toMap = (arr: unknown[]): Map<string, unknown> => {
    const map = new Map<string, unknown>()
    arr.forEach((item, i) => map.set(arrayIdentitySegment(item, i), item))
    return map
  }
  const bMap = toMap(bArr)
  const lMap = toMap(lArr)
  const rMap = toMap(rArr)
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
    const seg = key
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
    const res = mergeFieldAt(bv, lv, rv, [...path, seg])
    conflictPaths.push(...res.conflictPaths)
    if (res.value !== undefined) out.push(res.value)
  }
  return { value: out, conflictPaths }
}

/** 逐字段列出差异（界面展开「逐字段」时用）；叶子路径点分。 */
export function fieldDiff(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
): FieldDiff[] {
  const out: FieldDiff[] = []
  const walk = (b: unknown, l: unknown, r: unknown, path: string[]): void => {
    if (deepEqual(l, r)) return
    if (deepEqual(l, b) || deepEqual(r, b)) return
    if (isPlainObject(l) && isPlainObject(r)) {
      const bObj = isPlainObject(b) ? b : {}
      const keys = new Set([...Object.keys(bObj), ...Object.keys(l), ...Object.keys(r)])
      for (const key of keys) walk(bObj[key], l[key], r[key], [...path, key])
      return
    }
    if (Array.isArray(l) && Array.isArray(r)) {
      const bArr: unknown[] = Array.isArray(b) ? b : []
      const toMap = (arr: unknown[]): Map<string, unknown> => {
        const map = new Map<string, unknown>()
        arr.forEach((item, i) => map.set(arrayIdentitySegment(item, i), item))
        return map
      }
      const bMap = toMap(bArr)
      const lMap = toMap(l)
      const rMap = toMap(r)
      const keys = new Set([...bMap.keys(), ...lMap.keys(), ...rMap.keys()])
      for (const key of keys) walk(bMap.get(key), lMap.get(key), rMap.get(key), [...path, key])
      return
    }
    out.push({ field: joinFieldPath(path), base: b, local: l, remote: r, conflict: true })
  }
  walk(base, local, remote, [])
  return out
}

/**
 * 三方记录合并。
 * - 一边没动 → 用另一边；
 * - 两边动了不同字段 → 各自取；
 * - 同改一个对象 → 先递归深合并，冲突叶子才上报（§28）；
 * - 同一叶子都动了 → 有时间戳按时间新者胜（落败值进 losers），否则进冲突（默认保留本地）。
 */
export function mergeRecord(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
  timestampField?: string,
): RecordMerge {
  if (deepEqual(local, remote)) return { record: local, conflicts: [], losers: [] }
  if (deepEqual(local, base)) return { record: remote, conflicts: [], losers: [] }
  if (deepEqual(remote, base)) return { record: local, conflicts: [], losers: [] }

  const fields = new Set<string>([
    ...Object.keys(base ?? {}),
    ...Object.keys(local),
    ...Object.keys(remote),
  ])
  const merged: JsonRecord = {}
  const conflicts: string[] = []
  const losers: RecordLoser[] = []
  const localTs = tsOf(local, timestampField)
  const remoteTs = tsOf(remote, timestampField)

  for (const field of fields) {
    // 时间戳字段不参与冲突判断：取较新一侧的戳，避免它自己产生 loser / 冲突
    if (timestampField && field === timestampField) {
      merged[field] = localTs >= remoteTs ? valuesOf(local, field) : valuesOf(remote, field)
      continue
    }
    const b = valuesOf(base, field)
    const l = valuesOf(local, field)
    const r = valuesOf(remote, field)
    const res = mergeFieldAt(b, l, r, [field])
    let pick: unknown = res.value
    if (res.conflictPaths.length > 0) {
      if (localTs !== remoteTs) {
        const winner: 'local' | 'remote' = localTs > remoteTs ? 'local' : 'remote'
        const src = winner === 'local' ? l : r
        const nested = res.conflictPaths.some((cp) => cp.length > 1)
        if (nested && isPlainObject(res.value)) {
          // 嵌套冲突：保留自动合并的兄弟字段，只在冲突叶子取胜者
          const scratch = { ...(res.value as Record<string, unknown>) }
          for (const cp of res.conflictPaths) {
            const leaf = cp.slice(1)
            setAtPath(scratch, leaf, getAtPath(src, leaf))
          }
          pick = scratch
        } else {
          pick = winner === 'local' ? l : r
        }
        for (const cp of res.conflictPaths) {
          losers.push({
            field: joinFieldPath(cp),
            winner,
            base: getAtPath(b, cp.slice(1)) ?? null,
            local: getAtPath(l, cp.slice(1)),
            remote: getAtPath(r, cp.slice(1)),
            reason: 'timestamp',
          })
        }
      } else {
        for (const cp of res.conflictPaths) {
          conflicts.push(joinFieldPath(cp))
          losers.push({
            field: joinFieldPath(cp),
            winner: 'local',
            base: getAtPath(b, cp.slice(1)) ?? null,
            local: getAtPath(l, cp.slice(1)),
            remote: getAtPath(r, cp.slice(1)),
            reason: 'conflict',
          })
        }
        pick = res.value
      }
    }
    if (pick !== undefined) merged[field] = pick
  }
  return { record: merged, conflicts: conflicts.sort(), losers: losers.length ? losers : undefined }
}

/**
 * 按用户选定的子路径取舍，产出最终记录。
 * 顶层字段选择保持旧语义；点分子路径选择只覆盖该叶子，保留 auto 合并的兄弟字段。
 */
export function resolveRecord(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
  timestampField: string | undefined,
  choices: Record<string, 'local' | 'remote'>,
): JsonRecord {
  const auto = mergeRecord(base, local, remote, timestampField)
  const fields = new Set<string>([
    ...Object.keys(base ?? {}),
    ...Object.keys(local),
    ...Object.keys(remote),
  ])
  const out: JsonRecord = {}
  for (const field of fields) {
    const b = valuesOf(base, field)
    const l = valuesOf(local, field)
    const r = valuesOf(remote, field)
    let pick: unknown
    if (deepEqual(l, r)) pick = l
    else if (deepEqual(l, b)) pick = r
    else if (deepEqual(r, b)) pick = l
    else {
      const choice = choices[field] ?? (auto.conflicts.includes(field) ? 'local' : undefined)
      if (choice === 'local') pick = l
      else if (choice === 'remote') pick = r
      else pick = auto.record[field]
    }
    if (pick !== undefined) out[field] = pick
  }
  // 嵌套子路径选择：在已合并结果上精准覆盖，不动兄弟字段
  for (const [choiceKey, side] of Object.entries(choices)) {
    const path = splitFieldPath(choiceKey)
    if (path.length <= 1) continue
    const src = side === 'local' ? local : remote
    setAtPath(out, path, getAtPath(src, path))
  }
  return out
}

/** 记录标题：优先标题类字段，否则用 id */
export function recordLabel(record: JsonRecord | undefined, id: string): string {
  if (!record) return id
  for (const key of ['title', 'merchant', 'name', 'note', 'text']) {
    const v = record[key]
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 40)
  }
  return typeof record.date === 'string' ? `${record.date} · ${id}` : id
}
