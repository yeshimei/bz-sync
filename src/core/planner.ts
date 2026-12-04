/** 同步计划：拿到三方哈希，决定每条路径该干什么。纯函数，不碰文件。 */
import type { FileMeta } from './types'

export type PlanAction =
  | 'pull'
  | 'push'
  | 'delete-local'
  | 'delete-remote'
  | 'merge'
  | 'conflict'

export interface PlanItem {
  path: string
  action: PlanAction
  reason?: 'both-modified' | 'delete-modify' | 'add-add'
  localHash: string
  remoteHash: string
  baseHash: string
}

function hashOf(files: Record<string, FileMeta>, path: string): string {
  const meta = files[path]
  if (!meta || meta.deleted) return ''
  return meta.hash
}

/**
 * 文件级计划。
 * - 只有一边变 → 搬过去 / 删过去；
 * - 两边都变且内容不同 → 交给文本合并；合不了（二进制/太大/删除 vs 修改）就是冲突。
 */
export function planFiles(
  local: Record<string, FileMeta>,
  remote: Record<string, FileMeta>,
  base: Record<string, string>,
): PlanItem[] {
  const paths = new Set<string>([...Object.keys(local), ...Object.keys(remote), ...Object.keys(base)])
  const out: PlanItem[] = []
  for (const path of paths) {
    const l = hashOf(local, path)
    const r = hashOf(remote, path)
    const b = base[path] ?? ''
    if (l === r) continue
    if (l === b) {
      out.push({
        path,
        action: r === '' ? 'delete-local' : 'pull',
        localHash: l,
        remoteHash: r,
        baseHash: b,
      })
      continue
    }
    if (r === b) {
      out.push({
        path,
        action: l === '' ? 'delete-remote' : 'push',
        localHash: l,
        remoteHash: r,
        baseHash: b,
      })
      continue
    }
    if (l === '' || r === '') {
      out.push({
        path,
        action: 'conflict',
        reason: 'delete-modify',
        localHash: l,
        remoteHash: r,
        baseHash: b,
      })
      continue
    }
    if (b === '') {
      out.push({ path, action: 'conflict', reason: 'add-add', localHash: l, remoteHash: r, baseHash: b })
      continue
    }
    out.push({ path, action: 'merge', localHash: l, remoteHash: r, baseHash: b })
  }
  return out
}
