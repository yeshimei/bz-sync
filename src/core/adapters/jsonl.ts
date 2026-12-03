/** JSONL 数据集合的解析与序列化：坏行不丢，整文件解析失败就只读，不改写。 */
import type { JsonRecord } from '../types'
import { utf8Decode, utf8Encode } from '../bytes'

export interface ParsedSet {
  records: Map<string, JsonRecord>
  order: string[]
  valid: boolean
  error?: string
}

export function parseJsonl(text: string, idField: string): ParsedSet {
  const records = new Map<string, JsonRecord>()
  const order: string[] = []
  const clean = text.replace(/^\uFEFF/, '')
  const lines = clean.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (!line.trim()) continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      return { records, order, valid: false, error: `bad-json-line-${i + 1}` }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { records, order, valid: false, error: `not-object-line-${i + 1}` }
    }
    const record = value as JsonRecord
    const id = record[idField]
    if (typeof id !== 'string' && typeof id !== 'number') {
      return { records, order, valid: false, error: `missing-id-line-${i + 1}` }
    }
    const key = String(id)
    records.set(key, record)
    order.push(key)
  }
  return { records, order, valid: true }
}

export function serializeJsonl(records: Map<string, JsonRecord>, order: string[]): string {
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
  return lines.length ? lines.join('\n') + '\n' : ''
}

export function parseJsonArray(text: string, idField: string): ParsedSet {
  try {
    const value = JSON.parse(text) as unknown
    if (!Array.isArray(value)) return { records: new Map(), order: [], valid: false, error: 'not-array' }
    const records = new Map<string, JsonRecord>()
    const order: string[] = []
    for (const item of value) {
      if (!item || typeof item !== 'object') continue
      const record = item as JsonRecord
      const id = record[idField]
      if (typeof id !== 'string' && typeof id !== 'number') continue
      const key = String(id)
      records.set(key, record)
      order.push(key)
    }
    return { records, order, valid: true }
  } catch {
    return { records: new Map(), order: [], valid: false, error: 'bad-json' }
  }
}

export function serializeJsonArray(records: Map<string, JsonRecord>, order: string[]): string {
  const seen = new Set<string>()
  const out: JsonRecord[] = []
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
  return JSON.stringify(out, null, 2) + '\n'
}

export function decodeText(bytes: Uint8Array): string {
  return utf8Decode(bytes)
}

export function encodeText(text: string): Uint8Array {
  return utf8Encode(text)
}
