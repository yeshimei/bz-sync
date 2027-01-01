/**
 * bz bill 账本适配器：按「笔」对齐，按字段合并。
 *
 * 只碰真正的账本文件（txns / rules / categories / accounts / budgets / batches / changes / dropped），
 * raw、pending、inbox、缓存一律不碰——那些是导入过程的中间物，重放反而添乱。
 */
import type { JsonRecord } from '../types'
import type { FilePort } from '../../platform/file-port'
import { utf8Decode, utf8Encode } from '../bytes'
import { sha256 } from '../hash'
import { parseJsonl, serializeJsonl, type ParsedSet } from './jsonl'

export interface DataRecordSet {
  key: string
  label: string
  path: string
  format: 'jsonl' | 'json'
  idField: string
  timestampField?: string
  reloadPlugin?: string
  records: Map<string, JsonRecord>
  order: string[]
  valid: boolean
  fileHash: string
  mtime: number
  error?: string
  /** 解析时未能归位、写回需原样保留的原始行（JSONL 坏行容错，§22） */
  preservedLines?: string[]
  /** 解析问题明细（行号 / 错误码 / 原文），供计数与明细展示 */
  issues?: Array<{ line: number; code: string; raw: string }>
  /** 数组解析时未能归位的原始元素（含原下标），写回时按原位顺序附回（§22） */
  preservedItems?: Array<{ index: number; raw: string }>
  /** 自定义记录合并（bz reader 的笔记数组要按条并集，不能整字段覆盖） */
  mergeRecord?: (
    base: JsonRecord | undefined,
    local: JsonRecord,
    remote: JsonRecord,
    timestampField?: string,
  ) => { record: JsonRecord; conflicts: string[]; losers?: import('../record').RecordLoser[] }
  /** 自定义记录标题（书的标题在 meta.title 里） */
  labelOf?: (record: JsonRecord | undefined, id: string) => string
  /** 自定义冲突解决（保留自动合并结果，只按 choices 覆盖用户点选的顶层字段） */
  resolveRecord?: (
    base: JsonRecord | undefined,
    local: JsonRecord,
    remote: JsonRecord,
    timestampField: string | undefined,
    choices: Record<string, 'local' | 'remote'>,
  ) => JsonRecord
  /** JSON 文档集合的记录 id（文档适配器一个文件一条记录；缺省按 key 冒号后段推断） */
  docId?: string
}

export interface DataAdapter {
  id: string
  label: string
  detect(port: FilePort, configDir: string): Promise<DataRecordSet[]>
  write(port: FilePort, set: DataRecordSet, records: Map<string, JsonRecord>, order: string[]): Promise<void>
  /** 远端出现、本地还没有这份数据文件时，按已知 key/path 规则建一个空集合用于接记录。 */
  discover?(key: string, port: FilePort, configDir: string): Promise<DataRecordSet | undefined>
}

const DEFAULT_DATA_ROOT = 'bz-bill'
const MAX_DATA_FILE = 8 * 1024 * 1024

function normalizeRoot(raw: unknown): string {
  const source = typeof raw === 'string' ? raw.trim() : ''
  if (!source) return DEFAULT_DATA_ROOT
  if (source.startsWith('/') || source.startsWith('\\') || /^[A-Za-z]:/.test(source)) return DEFAULT_DATA_ROOT
  const text = source.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!text) return DEFAULT_DATA_ROOT
  if (text.split('/').some((part) => part === '..' || part === '.' || part === '' || part.startsWith('.'))) {
    return DEFAULT_DATA_ROOT
  }
  return text
}

async function readBillDataRoot(port: FilePort, configDir: string): Promise<string> {
  try {
    const bytes = await port.read(`${configDir}/plugins/bz-bill/data.json`)
    const parsed = JSON.parse(utf8Decode(bytes)) as { dataRoot?: string }
    return normalizeRoot(parsed.dataRoot)
  } catch {
    return DEFAULT_DATA_ROOT
  }
}

const FIXED: Array<{ file: string; label: string; timestampField?: string }> = [
  { file: 'rules.jsonl', label: '规则' },
  { file: 'categories.jsonl', label: '分类' },
  { file: 'accounts.jsonl', label: '账户' },
  { file: 'budgets.jsonl', label: '预算' },
  { file: 'batches.jsonl', label: '导入批次' },
  { file: 'changes.jsonl', label: '变更记录' },
]

export class BillAdapter implements DataAdapter {
  id = 'bz-bill'
  label = 'bz bill 账本'

  async discover(key: string, port: FilePort, configDir: string): Promise<DataRecordSet | undefined> {
    if (!key.startsWith('bz-bill:')) return
    const relative = key.slice('bz-bill:'.length)
    if (!relative || relative.split('/').some((part) => part === '' || part === '.' || part === '..')) return
    const fixed = FIXED.find((item) => item.file === relative)
    const isMonthly = /^txns\/\d{4}-\d{2}\.jsonl$/.test(relative)
    const isDropped = /^dropped\/[^/]+\.jsonl$/.test(relative)
    if (!fixed && !isMonthly && !isDropped) return
    const root = await readBillDataRoot(port, configDir)
    return {
      key,
      label: fixed ? `bz bill · ${fixed.label}` : relative.startsWith('txns/') ? `bz bill · 账单 ${relative.slice(5, 12)}` : `bz bill · ${relative}`,
      path: `${root}/${relative}`,
      format: 'jsonl',
      idField: 'id',
      timestampField: 'updatedAt',
      reloadPlugin: 'bz-bill',
      records: new Map(),
      order: [],
      valid: true,
      fileHash: '',
      mtime: 0,
    }
  }

  async detect(port: FilePort, configDir: string): Promise<DataRecordSet[]> {
    const root = await readBillDataRoot(port, configDir)
    const out: DataRecordSet[] = []
    let entries
    try {
      entries = await port.list()
    } catch {
      return out
    }
    const inRoot = entries.filter((e) => e.path === `${root}` || e.path.startsWith(`${root}/`))
    if (inRoot.length === 0) return out

    const wanted = new Set<string>()
    for (const fixed of FIXED) wanted.add(`${root}/${fixed.file}`)
    for (const entry of inRoot) {
      if (/^txns\/\d{4}-\d{2}\.jsonl$/.test(entry.path.slice(root.length + 1))) wanted.add(entry.path)
      if (/^dropped\/[^/]+\.jsonl$/.test(entry.path.slice(root.length + 1))) wanted.add(entry.path)
    }

    for (const entry of inRoot) {
      if (!wanted.has(entry.path)) continue
      if (entry.size > MAX_DATA_FILE) continue
      let bytes: Uint8Array
      try {
        bytes = await port.read(entry.path)
      } catch {
        continue
      }
      const relative = entry.path.slice(root.length + 1)
      const parsed: ParsedSet = parseJsonl(utf8Decode(bytes), 'id')
      const fixed = FIXED.find((f) => `${root}/${f.file}` === entry.path)
      const set: DataRecordSet = {
        key: `bz-bill:${relative}`,
        label: fixed ? `bz bill · ${fixed.label}` : relative.startsWith('txns/') ? `bz bill · 账单 ${relative.slice(5, 12)}` : `bz bill · ${relative}`,
        path: entry.path,
        format: 'jsonl',
        idField: 'id',
        timestampField: 'updatedAt',
        reloadPlugin: 'bz-bill',
        records: parsed.records,
        order: parsed.order,
        valid: parsed.valid,
        fileHash: sha256(bytes),
        mtime: entry.mtime,
        error: parsed.error,
        preservedLines: parsed.preserved,
        issues: parsed.issues,
      }
      out.push(set)
    }
    return out
  }

  async write(
    port: FilePort,
    set: DataRecordSet,
    records: Map<string, JsonRecord>,
    order: string[],
  ): Promise<void> {
    const text = serializeJsonl(records, order, set.preservedLines ?? [])
    const bytes = utf8Encode(text)
    const temp = `${set.path}.bz-sync-tmp`
    await port.mkdir(set.path.slice(0, Math.max(0, set.path.lastIndexOf('/'))))
    await port.write(temp, bytes)
    await port.rename(temp, set.path)
  }
}
