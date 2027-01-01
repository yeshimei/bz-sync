/* ============================================================
 * bz sync · 冲突块模型（src/core/conflict-blocks.ts）
 *
 * 把两类冲突统一拆成「独立冲突块」，界面每块二选一（本地 / 远端）：
 * - 文本文件：merge3 的每个冲突块一块（按 base 行区间定位），块与块之间相同
 *   / 可自动合并的内容折叠成 gap；两边改动不重叠、没有冲突块时 blocks 为空
 *   （可直接应用自动合并结果）；
 * - 记录冲突：fieldDiff 的每个冲突叶子路径一块（有 fields 时按 fieldMatches
 *   过滤——引擎自动合并过的字段不再让人二选一）；
 * - 删改 / 无共同底稿 / 二进制或过大：整份算一块，只能整份选一边。
 *
 * 纯函数、不依赖 DOM / i18n：块标题、行号文案、占位符由界面层组装。
 * ============================================================ */

import { mergeTexts, type MergeResult } from './merge3'
import { fieldDiff, fieldMatches, splitFieldPath } from './record'
import { isTextPath } from './text'
import type { JsonRecord } from './types'

export type BlockSide = 'local' | 'remote'
/** code = 多行文本；value = 单值（记录字段）；meta = 只有大小等元信息（二进制） */
export type BlockVariant = 'code' | 'value' | 'meta'

export interface ConflictBlock {
  /** 块标识：文本块 `b1`…；记录块 = 字段路径；整份块 `whole` */
  key: string
  /** 记录冲突：完整叶子字段路径（点分，如 `books[id:x].progress`） */
  field?: string
  /** 记录冲突：叶子字段名（界面标题） */
  label?: string
  /** 文本合并块：base 行区间（1 基闭区间；inserted=true 时是插入点行号） */
  lineFrom?: number
  lineTo?: number
  /** 文本合并块：该块是两边在同一位置各自新增（base 里没有对应行） */
  inserted?: boolean
  /** 上次同步（共同原件）文本；undefined = 没有 base（两端各自新增） */
  base?: string
  local: string
  remote: string
  /** 这一侧原本就不存在（被删除） */
  localMissing?: boolean
  remoteMissing?: boolean
  /** 原始字节数（整份块里二进制 / 过大文件只显示大小） */
  localBytes?: number
  remoteBytes?: number
  variant: BlockVariant
}

/** 两个冲突块之间相同 / 已自动合并的连续行（merged 结果里的行号，1 基闭区间） */
export interface MergeGap {
  key: string
  from: number
  to: number
  text: string
  /** 出现在第 before 个冲突块之前；= blocks.length 表示最后一个块之后 */
  before: number
}

export type WholeReason = 'deleted' | 'no-base' | 'binary'

export interface FileBlockResult {
  mode: 'merge' | 'whole'
  blocks: ConflictBlock[]
  gaps: MergeGap[]
  /** mode=merge 时的 merge3 结果（应用时按 picks 走 resolveMerge） */
  merged: (MergeResult & { text: string }) | null
  /** mode=whole 时的成因 */
  wholeReason?: WholeReason
}

export interface RecordBlockResult {
  mode: 'record' | 'whole'
  blocks: ConflictBlock[]
  /** 被自动合并、不用用户决定的叶子数 */
  autoMerged: number
  /** 整份兜底（一侧删除 / 无冲突字段 / 结构异常）的成因 */
  wholeReason?: 'deleted' | 'no-fields'
}

export interface FileBlockInput {
  path: string
  /** 解码后的文本；null = 这一侧没有可读文本（删除 / 二进制 / 超过合并上限） */
  base: string | null
  local: string | null
  remote: string | null
  /** 这一侧确实不存在（被删除），与「读不到文本（二进制 / 过大）」区分 */
  localMissing?: boolean
  remoteMissing?: boolean
  /** 原始字节数（整份块展示用） */
  localBytes?: number
  remoteBytes?: number
}

export interface RecordBlockInput {
  base: JsonRecord | undefined
  local: JsonRecord | undefined
  remote: JsonRecord | undefined
  /** 引擎登记的冲突字段（JSON 文档类记录先自动合并其它字段）；空 = 按 fieldDiff 全量 */
  fields?: readonly string[]
}

/* ─────────────────────────── 文件冲突 ─────────────────────────── */

export function buildFileBlocks(input: FileBlockInput): FileBlockResult {
  const { path, base, local, remote } = input
  const localMissing = input.localMissing === true
  const remoteMissing = input.remoteMissing === true

  // 文本三方合并：三份文本都在才可能逐块取舍
  if (isTextPath(path) && base !== null && local !== null && remote !== null) {
    const merged = mergeTexts(base, local, remote)
    const baseLines = base.length > 0 ? base.split(/\r?\n/) : []
    const blocks: ConflictBlock[] = merged.conflicts.map((c, i) => {
      const inserted = c.baseEnd === c.baseStart
      const from = c.baseStart + 1
      const to = inserted ? from : c.baseEnd
      const baseSlice = baseLines.slice(c.baseStart, c.baseEnd).join('\n')
      return {
        key: `b${i + 1}`,
        lineFrom: from,
        lineTo: to,
        ...(inserted ? { inserted: true } : {}),
        base: baseSlice,
        local: c.local.join('\n'),
        remote: c.remote.join('\n'),
        variant: 'code' as const,
      }
    })
    return { mode: 'merge', blocks, gaps: gapsOf(merged), merged }
  }

  // 整份兜底：删改 / 无共同底稿 / 二进制或过大
  let reason: WholeReason
  if (localMissing || remoteMissing) reason = 'deleted'
  else if (base === null && local !== null && remote !== null) reason = 'no-base'
  else reason = 'binary'
  const readable = (local !== null || localMissing) && (remote !== null || remoteMissing)
  const block: ConflictBlock = {
    key: 'whole',
    variant: reason === 'binary' || !readable ? 'meta' : 'code',
    ...(base !== null ? { base } : {}),
    local: local ?? '',
    remote: remote ?? '',
    ...(localMissing ? { localMissing: true } : {}),
    ...(remoteMissing ? { remoteMissing: true } : {}),
    ...(input.localBytes !== undefined ? { localBytes: input.localBytes } : {}),
    ...(input.remoteBytes !== undefined ? { remoteBytes: input.remoteBytes } : {}),
  }
  return { mode: 'whole', blocks: [block], gaps: [], merged: null, wholeReason: reason }
}

/** 文本合并里块与块之间（含首尾）未冲突的行区间；全部行都落入冲突块时返回空数组 */
export function gapsOf(merged: MergeResult): MergeGap[] {
  const out: MergeGap[] = []
  const lines = merged.lines
  let prev = 0
  const push = (from: number, to: number, before: number): void => {
    if (to <= from) return
    out.push({ key: `g${out.length + 1}`, from: from + 1, to, text: lines.slice(from, to).join('\n'), before })
  }
  merged.conflicts.forEach((c, i) => {
    push(prev, c.mergedStart, i)
    prev = c.mergedStart + c.local.length
  })
  push(prev, lines.length, merged.conflicts.length)
  return out
}

/* ─────────────────────────── 记录冲突 ─────────────────────────── */

export function buildRecordBlocks(input: RecordBlockInput): RecordBlockResult {
  const { base, local, remote } = input
  if (!local || !remote) {
    return {
      mode: 'whole',
      blocks: [wholeRecordBlock(base, local, remote)],
      autoMerged: 0,
      wholeReason: 'deleted',
    }
  }
  const allDiffs = fieldDiff(base, local, remote)
  const needed = input.fields ?? []
  const diffs = needed.length > 0 ? allDiffs.filter((d) => fieldMatches(needed, d.field)) : allDiffs
  if (diffs.length === 0) {
    // 引擎登记了冲突但逐字段找不到差异（结构异常 / 旧数据）：整条兜底，绝不让用户「无从选择就自动取本地」
    return {
      mode: 'whole',
      blocks: [wholeRecordBlock(base, local, remote)],
      autoMerged: autoMergedCount(base, local, remote, allDiffs, diffs),
      wholeReason: 'no-fields',
    }
  }
  const blocks: ConflictBlock[] = diffs.map((d) => ({
    key: d.field,
    field: d.field,
    label: leafLabel(d.field),
    variant: 'value' as const,
    ...(d.base !== undefined ? { base: formatBlockValue(d.base) } : {}),
    local: formatBlockValue(d.local),
    remote: formatBlockValue(d.remote),
    ...(d.local === undefined ? { localMissing: true } : {}),
    ...(d.remote === undefined ? { remoteMissing: true } : {}),
  }))
  return { mode: 'record', blocks, autoMerged: autoMergedCount(base, local, remote, allDiffs, diffs) }
}

function wholeRecordBlock(
  base: JsonRecord | undefined,
  local: JsonRecord | undefined,
  remote: JsonRecord | undefined,
): ConflictBlock {
  const pretty = (rec: JsonRecord | undefined): string => (rec ? JSON.stringify(rec, null, 2) : '')
  return {
    key: 'whole',
    variant: 'code',
    ...(base ? { base: pretty(base) } : {}),
    local: pretty(local),
    remote: pretty(remote),
    ...(local === undefined ? { localMissing: true } : {}),
    ...(remote === undefined ? { remoteMissing: true } : {}),
  }
}

/** 记录冲突里「不用用户决定」的改动数：单边改动过的顶层字段 + 被过滤掉（已自动合并）的叶子 */
function autoMergedCount(
  base: JsonRecord | undefined,
  local: JsonRecord,
  remote: JsonRecord,
  allDiffs: ReturnType<typeof fieldDiff>,
  deciding: ReturnType<typeof fieldDiff>,
): number {
  const b = base ?? {}
  const keys = new Set([...Object.keys(b), ...Object.keys(local), ...Object.keys(remote)])
  const conflictFields = allDiffs.map((d) => d.field)
  let single = 0
  for (const key of keys) {
    if (conflictFields.some((c) => fieldMatches([key], c))) continue
    const l = JSON.stringify(local[key])
    const r = JSON.stringify(remote[key])
    const bs = JSON.stringify(b[key])
    if (l === r) continue
    if (l === bs || r === bs) single += 1
  }
  return single + Math.max(0, allDiffs.length - deciding.length)
}

/* ─────────────────────────── 公共小工具 ─────────────────────────── */

/** 记录字段值 → 界面展示文本；undefined（缺键）→ 空串 */
export function formatBlockValue(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  if (value === null) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

/** 字段路径的叶子名：`books[id:x].progress` → `progress`；纯数组条目 `items[id:x]` → `items[id:x]` */
export function leafLabel(field: string): string {
  const parts = splitFieldPath(field)
  if (parts.length === 0) return field
  const last = parts[parts.length - 1]!
  if (!last.startsWith('[')) return last
  const prev = parts.length >= 2 ? parts[parts.length - 2] : ''
  return `${prev}${last}`
}

/** 记录冲突块选择 → resolveRecordConflict 需要的 choices 映射 */
export function toFieldChoices(
  blocks: readonly ConflictBlock[],
  picks: readonly (BlockSide | null)[],
): Record<string, BlockSide> {
  const out: Record<string, BlockSide> = {}
  blocks.forEach((block, i) => {
    const pick = picks[i]
    if (block.field && (pick === 'local' || pick === 'remote')) out[block.field] = pick
  })
  return out
}

export interface ChoiceSummary {
  local: number
  remote: number
  total: number
}

/** 统计一条已解决记录里每块的选择（旧记录没有 choices → null，由界面按 resolution 兜底） */
export function summarizeChoices(choices: readonly BlockSide[] | undefined): ChoiceSummary | null {
  if (!choices || choices.length === 0) return null
  let local = 0
  let remote = 0
  for (const c of choices) {
    if (c === 'local') local += 1
    else if (c === 'remote') remote += 1
  }
  return { local, remote, total: local + remote }
}
