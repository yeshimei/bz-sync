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
