/**
 * 行级 diff（Myers）。只做一件事：把两份行数组变成 equal / insert / delete 的分段。
 * 冲突界面与三方合并都靠它，纯函数、无 IO。
 */

export type DiffType = 'equal' | 'insert' | 'delete'

export interface DiffOp {
  type: DiffType
  aStart: number
  aEnd: number
  bStart: number
  bEnd: number
}

interface Edit {
  type: DiffType
  /** a 侧行号（equal / delete） */
  a?: number
  /** b 侧行号（equal / insert） */
  b?: number
}

function shortestEdit(a: string[], b: string[]): Edit[] {
  const n = a.length
  const m = b.length
  const max = n + m
  if (max === 0) return []
  const offset = max
  const v = new Int32Array(2 * max + 1)
  const trace: Int32Array[] = []
  let found = -1

  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!
      } else {
        x = v[k - 1 + offset]! + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x += 1
        y += 1
      }
      v[k + offset] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
    if (found >= 0) break
  }

  const edits: Edit[] = []
  let x = n
  let y = m
  for (let d = found; d > 0; d -= 1) {
    const prev = trace[d]!
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && prev[k - 1 + offset]! < prev[k + 1 + offset]!)) {
      prevK = k + 1
    } else {
      prevK = k - 1
    }
    const prevX = prev[prevK + offset]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      edits.push({ type: 'equal', a: x - 1, b: y - 1 })
      x -= 1
      y -= 1
    }
    if (x === prevX) {
      edits.push({ type: 'insert', b: y - 1 })
      y -= 1
    } else {
      edits.push({ type: 'delete', a: x - 1 })
      x -= 1
    }
  }
  while (x > 0 && y > 0) {
    edits.push({ type: 'equal', a: x - 1, b: y - 1 })
    x -= 1
    y -= 1
  }
  while (x > 0) {
    edits.push({ type: 'delete', a: x - 1 })
    x -= 1
  }
  while (y > 0) {
    edits.push({ type: 'insert', b: y - 1 })
    y -= 1
  }
  return edits.reverse()
}

/** 把逐行编辑压成连续段（渲染 diff 与合并都更方便） */
export function diffLines(a: string[], b: string[]): DiffOp[] {
  const edits = shortestEdit(a, b)
  const ops: DiffOp[] = []
  let cur: DiffOp | null = null
  for (const e of edits) {
    if (e.type === 'equal') {
      if (cur && cur.type === 'equal') {
        cur.aEnd = e.a! + 1
        cur.bEnd = e.b! + 1
      } else {
        cur = { type: 'equal', aStart: e.a!, aEnd: e.a! + 1, bStart: e.b!, bEnd: e.b! + 1 }
        ops.push(cur)
      }
    } else if (e.type === 'insert') {
      if (cur && cur.type === 'insert') {
        cur.bEnd = e.b! + 1
      } else {
        const aPos: number = cur ? cur.aEnd : 0
        cur = { type: 'insert', aStart: aPos, aEnd: aPos, bStart: e.b!, bEnd: e.b! + 1 }
        ops.push(cur)
      }
    } else {
      if (cur && cur.type === 'delete') {
        cur.aEnd = e.a! + 1
      } else {
        const bPos: number = cur ? cur.bEnd : 0
        cur = { type: 'delete', aStart: e.a!, aEnd: e.a! + 1, bStart: bPos, bEnd: bPos }
        ops.push(cur)
      }
    }
  }
  return ops
}

/** 基础映射：a 的每一行在 b 里的位置（仅当该行未变） */
export function equalMapping(a: string[], b: string[]): Map<number, number> {
  const map = new Map<number, number>()
  for (const op of diffLines(a, b)) {
    if (op.type !== 'equal') continue
    for (let i = 0; i < op.aEnd - op.aStart; i += 1) {
      map.set(op.aStart + i, op.bStart + i)
    }
  }
  return map
}
