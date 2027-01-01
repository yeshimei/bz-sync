/**
 * 记录级合并：数据集合里每一条是一个独立单元（账单的一笔、一条划线、一条规则）。
 * 字段级判断，能自动合的绝不打扰；只有双方把同一字段改成不同值才进冲突。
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
  field: string
  base: unknown
  local: unknown
  remote: unknown
  /** 双方都改成了不同值 */
  conflict: boolean
}

/** 时间戳决胜 / 冲突落败的一侧（§19，可选；供 engine 落恢复中心 / 冲突记录） */
export interface RecordLoser {
  field: string
  winner: 'local' | 'remote'
  base: unknown
  local: unknown
  remote: unknown
  reason: 'timestamp' | 'conflict'
}

export interface RecordMerge {
  record: JsonRecord
  /** 无法自动决定的字段（需要用户选） */
  conflicts: string[]
  /** 落败一侧的值（§19，可选；旧调用方可忽略） */
  losers?: RecordLoser[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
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

/** 逐字段列出差异（界面展开「逐字段」时用） */
export function fieldDiff(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
): FieldDiff[] {
  const fields = new Set<string>([
    ...Object.keys(base ?? {}),
    ...Object.keys(local),
    ...Object.keys(remote),
  ])
  const out: FieldDiff[] = []
  for (const field of [...fields].sort()) {
    const b = valuesOf(base, field)
    const l = valuesOf(local, field)
    const r = valuesOf(remote, field)
    if (deepEqual(l, r)) continue
    if (deepEqual(l, b) || deepEqual(r, b)) continue
    out.push({ field, base: b, local: l, remote: r, conflict: true })
  }
  return out
}

/**
 * 三方记录合并。
 * - 一边没动 → 用另一边；
 * - 两边动了不同字段 → 各自取；
 * - 同改一个对象 → 先递归深合并，只有叶子字段真冲突才上报（§28）；
 * - 同一叶子字段都动了 → 有时间戳按时间新者胜（落败值进 losers），否则进冲突（默认保留本地）。
 */
function mergeField(
  base: unknown,
  local: unknown,
  remote: unknown,
  field: string,
): { value: unknown; conflict: boolean } {
  if (deepEqual(local, remote)) return { value: local, conflict: false }
  if (deepEqual(local, base)) return { value: remote, conflict: false }
  if (deepEqual(remote, base)) return { value: local, conflict: false }
  // §28：两边同时新增 / 同改一个对象 → 先递归深合并，无冲突字段自动并进来
  if (isPlainObject(local) && isPlainObject(remote)) {
    const b = isPlainObject(base) ? base : {}
    const out: Record<string, unknown> = {}
    let conflict = false
    const keys = new Set([...Object.keys(b), ...Object.keys(local), ...Object.keys(remote)])
    for (const key of keys) {
      const res = mergeField(b[key], local[key], remote[key], `${field}.${key}`)
      if (res.conflict) conflict = true
      if (res.value !== undefined) out[key] = res.value
    }
    return { value: out, conflict }
  }
  return { value: local, conflict: true }
}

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
    const b = valuesOf(base, field)
    const l = valuesOf(local, field)
    const r = valuesOf(remote, field)
    const res = mergeField(b, l, r, field)
    let pick: unknown = res.value
    if (res.conflict) {
      if (localTs !== remoteTs) {
        const winner: 'local' | 'remote' = localTs > remoteTs ? 'local' : 'remote'
        pick = winner === 'local' ? l : r
        losers.push({ field, winner, base: b ?? null, local: l, remote: r, reason: 'timestamp' })
      } else {
        conflicts.push(field)
        losers.push({ field, winner: 'local', base: b ?? null, local: l, remote: r, reason: 'conflict' })
        pick = res.value
      }
    }
    if (pick !== undefined) merged[field] = pick
  }
  return { record: merged, conflicts: conflicts.sort(), losers: losers.length ? losers : undefined }
}

/** 按用户选定的字段取舍，产出最终记录 */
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
