/** 恢复中心分组（纯函数）：按来源设备（本机/对方）+ batchId 分组；旧索引缺 batchId 时每条独立兜底。 */
import type { VersionEntry } from './types'

export interface VersionGroupItem {
  path: string
  version: VersionEntry
}

export interface VersionGroup {
  key: string
  deviceKey: string
  isLocal: boolean
  peerId?: string
  peerName?: string
  batchId?: string
  legacy: boolean
  entries: VersionGroupItem[]
}

function clean(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text : undefined
}

/**
 * 分组「全部恢复」计划（纯函数）：每路径只保留该批最终结果态，避免同路径旧快照最后写入覆盖新内容。
 * 选择规则（H1）：
 * 1) role==='after' 优先于非 after；
 * 2) 同角色按 at 较新优先；
 * 3) at 相同时按组内 entries 顺序（后记录者优先；旧数据无 role 时即记录先后，确定性不依赖毫秒）。
 */
export function planGroupRestore(group: VersionGroup): VersionGroupItem[] {
  const best = new Map<string, { entry: VersionGroupItem; order: number }>()
  group.entries.forEach((entry, order) => {
    const previous = best.get(entry.path)
    if (!previous || isBetterRestoreCandidate(entry, order, previous.entry, previous.order)) {
      best.set(entry.path, { entry, order })
    }
  })
  const chosen = new Set([...best.values()].map((item) => item.entry))
  return group.entries.filter((entry) => chosen.has(entry))
}

function isBetterRestoreCandidate(
  candidate: VersionGroupItem,
  candidateOrder: number,
  current: VersionGroupItem,
  currentOrder: number,
): boolean {
  const candidateAfter = candidate.version.role === 'after'
  const currentAfter = current.version.role === 'after'
  if (candidateAfter !== currentAfter) return candidateAfter
  if (candidate.version.at !== current.version.at) return candidate.version.at > current.version.at
  return candidateOrder > currentOrder
}

/** 来源设备文案的语义键：push 是发给对方，pull/merge 是与对方同步，delete 由对方触发。 */
export type VersionPeerKey =
  | 'versions.peer.to'
  | 'versions.peer.sync'
  | 'versions.peer.triggered'
  | 'versions.peer.from'

export function versionPeerKey(source: VersionEntry['source'] | undefined): VersionPeerKey {
  switch (source) {
    case 'push':
      return 'versions.peer.to'
    case 'pull':
    case 'merge':
      return 'versions.peer.sync'
    case 'delete':
      return 'versions.peer.triggered'
    default:
      return 'versions.peer.from'
  }
}

/** R3：一个组内来源唯一时返回该 source（沿用现有方向文案）；push/pull/merge/delete 混合时返回 null（组头用中性文案，逐行仍按各自 source）。 */
export function groupPeerSource(entries: VersionGroupItem[]): VersionEntry['source'] | null {
  if (entries.length === 0) return null
  const first = entries[0]!.version.source
  return entries.every((entry) => entry.version.source === first) ? first : null
}

export function groupVersionEntries(
  versions: VersionEntry[],
  resolvePeerName?: (peerId: string) => string | undefined,
): VersionGroup[] {
  const groups = new Map<string, VersionGroup>()
  const ordered = versions
    .map((version, index) => ({ version, index }))
    .sort((a, b) => (b.version.at - a.version.at) || (a.index - b.index))
  for (const { version } of ordered) {
    const path = clean(version.path)
    if (!path) continue
    const peerId = clean(version.peerId)
    const peerName = clean(version.peerName) ?? (peerId ? clean(resolvePeerName?.(peerId)) : undefined)
    const isLocal = !peerId && !peerName
    const deviceKey = isLocal ? 'local' : `peer:${peerId ?? peerName}`
    const batchId = clean(version.batchId)
    const legacy = !batchId
    const key = legacy
      ? `${deviceKey}|legacy|${path}|${version.hash}|${version.at}`
      : `${deviceKey}|batch|${batchId}`
    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        deviceKey,
        isLocal,
        ...(peerId ? { peerId } : {}),
        ...(isLocal ? {} : { peerName: peerName ?? peerId }),
        ...(batchId ? { batchId } : {}),
        legacy,
        entries: [],
      }
      groups.set(key, group)
    }
    group.entries.push({ path, version })
  }
  return [...groups.values()].sort((a, b) => {
    const atA = a.entries[0]?.version.at ?? 0
    const atB = b.entries[0]?.version.at ?? 0
    return atB - atA
  })
}
