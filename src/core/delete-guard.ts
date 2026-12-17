/** 批量删除保护：远端一次要删掉太多本地文件时先停手，避免同步端把库清空。纯函数。 */
import type { FileMeta } from './types'
export interface DeleteGuardInput {
  deletes: number
  localFiles: number
  /** 触发阈值，百分比；0 表示关闭 */
  percent?: number
  /** 少于这个数量不拦，避免删一两篇也弹提示 */
  min?: number
}

export interface DeleteGuardResult {
  blocked: boolean
  ratio: number
  deletes: number
}

export function checkDeleteGuard(input: DeleteGuardInput): DeleteGuardResult {
  const deletes = Math.max(0, Math.floor(input.deletes))
  const localFiles = Math.max(0, Math.floor(input.localFiles))
  const percent = input.percent ?? 30
  const min = input.min ?? 5
  if (percent <= 0 || localFiles === 0) return { blocked: false, ratio: 0, deletes }
  const ratio = (deletes / localFiles) * 100
  return { blocked: deletes >= min && ratio >= percent, ratio, deletes }
}

export interface LocalDeleteGuardResult {
  blocked: boolean
  ratio: number
  deletes: number
}

/** 分母 = 当前未删除（非墓碑）文件数；已删墓碑不计入。 */
export function countUndeletedFiles(files: Record<string, FileMeta>): number {
  let count = 0
  for (const meta of Object.values(files)) {
    if (!meta.deleted) count += 1
  }
  return count
}

/** 本机批量删除阈值：单轮新墓碑 >20，或 ≥10 且占库 >5%。 */
export function checkLocalDeleteGuard(input: { deletes: number; total: number }): LocalDeleteGuardResult {
  const deletes = Math.max(0, Math.floor(input.deletes))
  const total = Math.max(0, Math.floor(input.total))
  const ratio = total > 0 ? (deletes / total) * 100 : 0
  return { blocked: deletes > 20 || (deletes >= 10 && ratio > 5), ratio, deletes }
}

export interface PathHash {
  path: string
  hash: string
}

export interface MovedPath {
  from: string
  to: string
  hash: string
}

/** 同轮旧路径墓碑 + 新路径内容哈希相同 → 一对一配成移动，不计删除阈值。 */
export function pairMovedPaths(deleted: PathHash[], added: PathHash[]): { moved: MovedPath[]; remainingDeletes: PathHash[] } {
  const addedByHash = new Map<string, string[]>()
  for (const item of added) {
    if (!item.hash) continue
    const list = addedByHash.get(item.hash) ?? []
    list.push(item.path)
    addedByHash.set(item.hash, list)
  }
  const moved: MovedPath[] = []
  const remainingDeletes: PathHash[] = []
  for (const item of deleted) {
    const candidates = item.hash ? addedByHash.get(item.hash) : undefined
    const to = candidates?.shift()
    if (!item.hash || !to) {
      remainingDeletes.push(item)
      continue
    }
    moved.push({ from: item.path, to, hash: item.hash })
  }
  return { moved, remainingDeletes }
}
