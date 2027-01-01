/**
 * JSONL / JSON 数组数据集合的解析与序列化。
 *
 * 容错口径（审查清单 §22）：
 *  - 单行坏 JSON / 非对象 / 缺身份字段：跳过该行并记入 issues，其余记录照常归位，
 *    不让一条坏行拖垮整份文件；
 *  - 被跳过的原始行 / 坏元素原样保留到 `preserved`（数组另存 `preservedItems` 含原下标），
 *    写回时按原顺序重新附回，避免静默丢数据；
 *  - 存在坏行 / 坏元素时 `valid = false`：保守只读——保留好记录供读取与提示，
 *    不原位重写覆盖坏行；修复原文件后下轮扫描自动恢复同步。整份文件无法解析
 *    （坏 JSON / 类型不对）同样置 `valid = false`，不产出记录。
 *
 * 错误码稳定持久化在 `error` / `issues[].code`，UI 按码映射多语言文案。
 */
import type { JsonRecord } from '../types'
import { utf8Decode, utf8Encode } from '../bytes'

/** 解析问题分类码（与 i18n 文案 key 对应，勿随意改字面量） */
export type ParseIssueCode = 'bad-json' | 'not-object' | 'missing-id' | 'not-array' | 'bad-json-doc'

export interface ParseIssue {
  /** 行号（从 1 起；整文件级问题为 0） */
  line: number
  code: ParseIssueCode
  /** 原始内容（坏行原文；整文件级问题为空串） */
  raw: string
}

export interface ParsedSet {
  records: Map<string, JsonRecord>
  order: string[]
  valid: boolean
  /** 首个问题的稳定错误码（兼容旧口径：`<code>-line-<n>`） */
  error?: string
  /** 全部解析问题（不止第一条），供计数与明细展示 */
  issues: ParseIssue[]
  /** 未能归位的原始行：写回时原样保留，避免重写文件丢掉坏行内容 */
  preserved: string[]
  /** 数组解析时未能归位的原始元素（含原下标），写回时按原位顺序附回 */
  preservedItems?: Array<{ index: number; raw: string }>
}

function emptySet(
  records: Map<string, JsonRecord>,
  order: string[],
  issues: ParseIssue[],
  preserved: string[],
): ParsedSet {
  return {
    records,
    order,
    valid: issues.length === 0,
    error: issues.length ? `${issues[0]!.code}-line-${issues[0]!.line}` : undefined,
    issues,
    preserved,
  }
}

/** 把一行尝试归位成记录；失败返回问题码，不抛异常。 */
function recordFromLine(
  line: string,
  idField: string,
): { record?: JsonRecord; key?: string; issue?: ParseIssueCode } {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return { issue: 'bad-json' }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { issue: 'not-object' }
  const record = value as JsonRecord
  const id = record[idField]
  if (typeof id !== 'string' && typeof id !== 'number') return { issue: 'missing-id' }
  return { record, key: String(id) }
}

export function parseJsonl(text: string, idField: string): ParsedSet {
  const records = new Map<string, JsonRecord>()
  const order: string[] = []
  const issues: ParseIssue[] = []
  const preserved: string[] = []
  const clean = text.replace(/^\uFEFF/, '')
  const lines = clean.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (!line.trim()) continue
    const { record, key, issue } = recordFromLine(line, idField)
    if (issue || !record || key === undefined) {
      issues.push({ line: i + 1, code: issue ?? 'bad-json', raw: line })
      preserved.push(line)
      continue
    }
    if (!records.has(key)) order.push(key)
    records.set(key, record)
  }
  return emptySet(records, order, issues, preserved)
}

/** 序列化记录；`preserved` 是解析时未能归位的原始行，写回时附在末尾保留。 */
export function serializeJsonl(
  records: Map<string, JsonRecord>,
  order: string[],
  preserved: string[] = [],
): string {
  const seen = new Set<string>()
  const lines: string[] = []
  for (const id of order) {
    const record = records.get(id)
    if (!record || seen.has(id)) continue
    seen.add(id)
    lines.push(JSON.stringify(record))
  }
  for (const id of [...records.keys()].sort()) {
    if (seen.has(id)) continue
    lines.push(JSON.stringify(records.get(id)!))
  }
  for (const raw of preserved) {
    if (raw.trim() && !lines.includes(raw)) lines.push(raw)
  }
  return lines.length ? lines.join('\n') + '\n' : ''
}

export function parseJsonArray(
  text: string,
  identityFields: string | readonly string[],
): ParsedSet {
  const fields: string[] = typeof identityFields === 'string' ? [identityFields] : [...identityFields]
  const empty = (): ParsedSet => ({ records: new Map(), order: [], valid: true, issues: [], preserved: [] })
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    const issue: ParseIssue = { line: 0, code: 'bad-json-doc', raw: '' }
    return { ...empty(), valid: false, error: 'bad-json', issues: [issue] }
  }
  if (!Array.isArray(value)) {
    const issue: ParseIssue = { line: 0, code: 'not-array', raw: '' }
    return { ...empty(), valid: false, issues: [issue] }
  }
  const hasIdentity = (record: JsonRecord): boolean =>
    fields.some((field) => {
      const v = record[field]
      return (typeof v === 'string' && v) || (typeof v === 'number' && Number.isFinite(v))
    })
  const records = new Map<string, JsonRecord>()
  const order: string[] = []
  const issues: ParseIssue[] = []
  const preserved: string[] = []
  const preservedItems: Array<{ index: number; raw: string }> = []
  value.forEach((item, idx) => {
    const raw = JSON.stringify(item)
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      issues.push({ line: idx + 1, code: 'not-object', raw })
      preserved.push(raw)
      preservedItems.push({ index: idx, raw })
      return
    }
    const record = item as JsonRecord
    if (!hasIdentity(record)) {
      issues.push({ line: idx + 1, code: 'missing-id', raw })
      preserved.push(raw)
      preservedItems.push({ index: idx, raw })
      return
    }
    const key = fields
      .map((field) => record[field])
      .find((v) => (typeof v === 'string' && v) || (typeof v === 'number' && Number.isFinite(v)))
    const keyStr = String(key)
    if (!records.has(keyStr)) order.push(keyStr)
    records.set(keyStr, record)
  })
  const set = emptySet(records, order, issues, preserved)
  set.preservedItems = preservedItems
  return set
}

export function serializeJsonArray(
  records: Map<string, JsonRecord>,
  order: string[],
  preservedItems: Array<{ index: number; raw: string }> = [],
): string {
  const seen = new Set<string>()
  const out: unknown[] = []
  for (const id of order) {
    const record = records.get(id)
    if (!record || seen.has(id)) continue
    seen.add(id)
    out.push(record)
  }
  for (const id of [...records.keys()].sort()) {
    if (seen.has(id)) continue
    out.push(records.get(id)!)
  }
  // 坏元素按原下标顺序附回，不静默丢弃；好记录始终排在前面
  for (const item of [...preservedItems].sort((a, b) => a.index - b.index)) {
    out.push(JSON.parse(item.raw))
  }
  return JSON.stringify(out, null, 2) + '\n'
}

export function decodeText(bytes: Uint8Array): string {
  return utf8Decode(bytes)
}

export function encodeText(text: string): Uint8Array {
  return utf8Encode(text)
}
