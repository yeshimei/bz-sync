/**
 * 三方合并（以「上次同步成功的样子」为 base）。
 *
 * 做法：把 base→local、base→remote 各自压成「变更段」（base 区间 + 替换行），
 * 再按 base 位置归并：
 *   - 只有一边动 → 用动的那边；
 *   - 两边改成一样 → 只留一份；
 *   - 两边改的区间不相交 → 都保留（相邻两行各改各的也能合）；
 *   - 区间相交 → 冲突块，交给界面逐块选。
 */
import { diffLines } from './diff'
import { joinLines, splitLines, type LineDoc } from './text'

export interface MergeConflictBlock {
  /** base 行区间 [baseStart, baseEnd) */
  baseStart: number
  baseEnd: number
  local: string[]
  remote: string[]
  /** 在合并结果里的起始行号（预览与逐块选择用） */
  mergedStart: number
}

export interface MergeResult {
  lines: string[]
  clean: boolean
  conflicts: MergeConflictBlock[]
  doc: LineDoc
}

interface Change {
  start: number
  end: number
  lines: string[]
}

function same(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

function changesOf(base: string[], other: string[]): Change[] {
  const changes: Change[] = []
  let current: Change | null = null
  for (const op of diffLines(base, other)) {
    if (op.type === 'equal') {
      if (current) {
        changes.push(current)
        current = null
      }
      continue
    }
    if (!current) current = { start: op.aStart, end: op.aStart, lines: [] }
    if (op.type === 'delete') {
      current.end = op.aEnd
    } else {
      for (let i = op.bStart; i < op.bEnd; i += 1) current.lines.push(other[i]!)
    }
  }
  if (current) changes.push(current)
  return changes
}

/** 把 [start,end) 这段 base 按某一边的变更段展开成该边的真实内容 */
function applyChanges(base: string[], changes: Change[], start: number, end: number): string[] {
  const out: string[] = []
  let pos = start
  for (const change of changes) {
    if (change.start < start || change.start >= end) continue
    for (let i = pos; i < change.start; i += 1) out.push(base[i]!)
    out.push(...change.lines)
    pos = Math.max(pos, change.end)
  }
  for (let i = pos; i < end; i += 1) out.push(base[i]!)
  return out
}

function mergeArrays(base: string[], local: string[], remote: string[]): MergeResult {
  const left = changesOf(base, local)
  const right = changesOf(base, remote)
  const out: string[] = []
  const conflicts: MergeConflictBlock[] = []
  let pos = 0
  let i = 0
  let j = 0

  const pushBase = (from: number, to: number): void => {
    for (let k = from; k < to; k += 1) out.push(base[k]!)
  }

  while (pos < base.length || i < left.length || j < right.length) {
    const nl = left[i]
    const nr = right[j]
    const nextStart = Math.min(nl ? nl.start : Number.POSITIVE_INFINITY, nr ? nr.start : Number.POSITIVE_INFINITY)
    if (nextStart === Number.POSITIVE_INFINITY) {
      pushBase(pos, base.length)
      pos = base.length
      break
    }
    if (nextStart > pos) {
      pushBase(pos, nextStart)
      pos = nextStart
    }

    // 两边同一位置都有变更
    if (nl && nr && nl.start === nr.start) {
      if (nl.end === nr.end && same(nl.lines, nr.lines)) {
        out.push(...nl.lines)
        pos = nl.end
        i += 1
        j += 1
        continue
      }
      // 同一位置各插一段（base 里没有可展开的区间）：直接作为冲突块，
      // 不能走 applyChanges（零长度区间会得到空内容），也要同时推进两边。
      if (nl.start === nl.end && nr.start === nr.end) {
        conflicts.push({
          baseStart: nl.start,
          baseEnd: nl.start,
          local: nl.lines,
          remote: nr.lines,
          mergedStart: out.length,
        })
        out.push(...nl.lines)
        pos = nl.start
        i += 1
        j += 1
        continue
      }
      const start = nl.start
      let end = Math.max(nl.end, nr.end)
      const i0 = i
      const j0 = j
      let grew = true
      while (grew) {
        grew = false
        while (i < left.length && left[i]!.start < end) {
          end = Math.max(end, left[i]!.end)
          i += 1
          grew = true
        }
        while (j < right.length && right[j]!.start < end) {
          end = Math.max(end, right[j]!.end)
          j += 1
          grew = true
        }
      }
      const localText = applyChanges(base, left.slice(i0, i), start, end)
      const remoteText = applyChanges(base, right.slice(j0, j), start, end)
      conflicts.push({ baseStart: start, baseEnd: end, local: localText, remote: remoteText, mergedStart: out.length })
      out.push(...localText)
      pos = end
      continue
    }

    // 只有一边在这个位置开始：先判断另一边是否有重叠变更
    const side = nl && (!nr || nl.start < nr.start) ? 'left' : 'right'
    const change = side === 'left' ? nl! : nr!
    const other = side === 'left' ? nr : nl
    if (other && other.start < change.end) {
      const start = Math.min(change.start, other.start)
      let end = Math.max(change.end, other.end)
      const i0 = i
      const j0 = j
      let grew = true
      while (grew) {
        grew = false
        while (i < left.length && left[i]!.start < end) {
          end = Math.max(end, left[i]!.end)
          i += 1
          grew = true
        }
        while (j < right.length && right[j]!.start < end) {
          end = Math.max(end, right[j]!.end)
          j += 1
          grew = true
        }
      }
      const localText = applyChanges(base, left.slice(i0, i), start, end)
      const remoteText = applyChanges(base, right.slice(j0, j), start, end)
      conflicts.push({ baseStart: start, baseEnd: end, local: localText, remote: remoteText, mergedStart: out.length })
      out.push(...localText)
      pos = end
      continue
    }

    out.push(...change.lines)
    pos = Math.max(change.end, pos)
    if (side === 'left') i += 1
    else j += 1
  }

  return {
    lines: out,
    clean: conflicts.length === 0,
    conflicts,
    doc: { lines: out, eol: '\n', trailingNewline: false },
  }
}

/**
 * 文本三方合并。行尾按 local 的口径还回去：
 * 任意一边原来以换行结尾，就保留结尾换行。
 */
export function mergeTexts(base: string, local: string, remote: string): MergeResult & { text: string } {
  const b = splitLines(base)
  const l = splitLines(local)
  const r = splitLines(remote)
  const merged = mergeArrays(b.lines, l.lines, r.lines)
  const trailing = l.trailingNewline || r.trailingNewline
  const eol = l.eol
  return {
    ...merged,
    doc: { lines: merged.lines, eol, trailingNewline: trailing },
    text: joinLines(merged.lines, eol, trailing),
  }
}

/** 按选择合成最终文本：冲突块选 local / remote，其余用自动结果 */
export function resolveMerge(
  result: MergeResult,
  choices: Array<'local' | 'remote'>,
  eol: '\n' | '\r\n',
  trailingNewline: boolean,
): string {
  if (result.conflicts.length === 0) return joinLines(result.lines, eol, trailingNewline)
  const out: string[] = []
  let line = 0
  for (let i = 0; i < result.conflicts.length; i += 1) {
    const c = result.conflicts[i]!
    while (line < c.mergedStart) {
      out.push(result.lines[line]!)
      line += 1
    }
    const pick = choices[i] ?? 'local'
    out.push(...(pick === 'local' ? c.local : c.remote))
    line += c.local.length
  }
  while (line < result.lines.length) {
    out.push(result.lines[line]!)
    line += 1
  }
  return joinLines(out, eol, trailingNewline)
}
