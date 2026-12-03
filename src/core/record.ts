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

export interface RecordMerge {
  record: JsonRecord
  /** 无法自动决定的字段（需要用户选） */
  conflicts: string[]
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
 * - 同一字段都动了 → 有时间戳按时间新者胜，否则进冲突（默认保留本地）。
 */
export function mergeRecord(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
  timestampField?: string,
): RecordMerge {
  if (deepEqual(local, remote)) return { record: local, conflicts: [] }
  if (deepEqual(local, base)) return { record: remote, conflicts: [] }
  if (deepEqual(remote, base)) return { record: local, conflicts: [] }

  const fields = new Set<string>([
    ...Object.keys(base ?? {}),
    ...Object.keys(local),
    ...Object.keys(remote),
  ])
  const merged: JsonRecord = {}
  const conflicts: string[] = []
  const localTs = tsOf(local, timestampField)
  const remoteTs = tsOf(remote, timestampField)

  for (const field of fields) {
    const b = valuesOf(base, field)
    const l = valuesOf(local, field)
    const r = valuesOf(remote, field)
    let pick: unknown
    if (deepEqual(l, r)) pick = l
    else if (deepEqual(l, b)) pick = r
    else if (deepEqual(r, b)) pick = l
    else if (localTs !== remoteTs) pick = localTs > remoteTs ? l : r
    else {
      conflicts.push(field)
      pick = l
    }
    if (pick !== undefined) merged[field] = pick
  }
  return { record: merged, conflicts: conflicts.sort() }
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
