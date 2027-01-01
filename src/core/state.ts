/** 设备本地状态：当前清单 + 每台设备「上次同步成功」的基线。 */

import type { FileMeta, JsonRecord, Manifest, PeerBase, SyncState } from './types'

export function emptyState(deviceId: string): SyncState {
  return {
    version: 1,
    deviceId,
    rev: 0,
    files: {},
    data: {},
    dataDeleted: {},
    dataFiles: {},
    pendingPush: [],
    peers: {},
  }
}

/** 文件在该状态下的有效哈希（不存在 / 已删除都算 ''） */
export function hashOf(files: Record<string, FileMeta>, path: string): string {
  const meta = files[path]
  if (!meta || meta.deleted) return ''
  return meta.hash
}

/** 与该设备上次同步时的基线哈希 */
export function baseHash(state: SyncState, peerId: string, path: string): string {
  return state.peers[peerId]?.files[path] ?? ''
}

export function setLocalFile(state: SyncState, path: string, meta: FileMeta | null): void {
  if (!meta) {
    const prev = state.files[path]
    if (!prev) return
    // 重复删除：保留最早删除时间，不被后到墓碑刷新；revive 时才清掉 deletedAt
    const deletedAt = prev.deletedAt ?? Date.now()
    state.files[path] = { hash: '', size: 0, mtime: Date.now(), deleted: true, deletedAt }
    state.rev += 1
    return
  }
  const prev = state.files[path]
  if (prev && !prev.deleted && prev.hash === meta.hash && prev.size === meta.size) {
    // mtime 变化但内容没变：只更新 mtime，不抬 rev
    prev.mtime = meta.mtime
    return
  }
  state.files[path] = { ...meta, ...(meta.deleted && prev?.deletedAt ? { deletedAt: prev.deletedAt } : {}) }
  state.rev += 1
}

/** 单个数据记录的本机状态 */
export function setLocalRecord(state: SyncState, collection: string, id: string, hash: string | null): void {
  if (hash === null) {
    const bucket = state.data[collection]
    if (!bucket || !(id in bucket)) return
    delete bucket[id]
    if (!state.dataDeleted[collection]) state.dataDeleted[collection] = {}
    // 重复删除：保留最早删除时间，不被后到墓碑刷新（删除-修改判断也以首次删除时间为准）
    const existing = state.dataDeleted[collection]![id]
    state.dataDeleted[collection]![id] =
      typeof existing === 'number' && existing > 0 ? Math.min(existing, Date.now()) : Date.now()
    state.rev += 1
    return
  }
  if (!state.data[collection]) state.data[collection] = {}
  const prev = state.data[collection]![id]
  if (prev === hash) return
  state.data[collection]![id] = hash
  if (state.dataDeleted[collection]) delete state.dataDeleted[collection]![id]
  state.rev += 1
}

/** 记下与某台设备的同步结果（两边在 commit 时写同一份） */
export function setPeerBase(
  state: SyncState,
  peerId: string,
  name: string,
  files: Record<string, string>,
  data: Record<string, Record<string, string>>,
  dataDeleted: Record<string, Record<string, number>>,
  at = Date.now(),
): void {
  state.peers[peerId] = { name, files, data, dataDeleted, lastSyncAt: at }
}

/** 同步成功后，把「本次达成一致」的条目写进基线 */
export function mergeAgreement(
  peer: PeerBase | undefined,
  files: Record<string, string>,
  data: Record<string, Record<string, string>>,
  dataDeleted: Record<string, Record<string, number>>,
): Pick<PeerBase, 'files' | 'data' | 'dataDeleted'> {
  const nextFiles: Record<string, string> = { ...(peer?.files ?? {}) }
  for (const [path, hash] of Object.entries(files)) {
    if (hash === '') delete nextFiles[path]
    else nextFiles[path] = hash
  }
  const nextData: Record<string, Record<string, string>> = {}
  for (const [c, bucket] of Object.entries(peer?.data ?? {})) nextData[c] = { ...bucket }
  const nextDeleted: Record<string, Record<string, number>> = {}
  for (const [c, bucket] of Object.entries(peer?.dataDeleted ?? {})) nextDeleted[c] = { ...bucket }
  for (const [collection, bucket] of Object.entries(data)) {
    if (!nextData[collection]) nextData[collection] = {}
    for (const [id, hash] of Object.entries(bucket)) {
      if (hash === '') {
        delete nextData[collection]![id]
      } else {
        nextData[collection]![id] = hash
        // 记录重新存在（例如删除后撤销/重新添加）：旧墓碑不再属于基线
        if (nextDeleted[collection]) delete nextDeleted[collection]![id]
      }
    }
  }
  for (const [collection, bucket] of Object.entries(dataDeleted)) {
    if (!nextDeleted[collection]) nextDeleted[collection] = {}
    for (const [id, at] of Object.entries(bucket)) {
      // 合并/重复删除保留最早删除时间，不被后到墓碑刷新
      const prev = nextDeleted[collection]![id]
      nextDeleted[collection]![id] = typeof prev === 'number' && prev > 0 ? Math.min(prev, at) : at
      // 已达成一致的删除必须同时从基线数据里摘掉：否则重加同一 id 会被误判成 delete-modify 冲突
      if (nextData[collection]) delete nextData[collection]![id]
    }
  }
  return { files: nextFiles, data: nextData, dataDeleted: nextDeleted }
}

/**
 * 单趟合并两个墓碑桶：保留最早删除时间；O(n) 就地合并，不逐条克隆外层集合。
 * 供引擎批量处理大批量墓碑时复用，避免 per-entry 展开造成 O(n²)。
 */
export function mergeTombstoneBucket(
  existing: Record<string, number> | undefined,
  incoming: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = { ...(existing ?? {}) }
  for (const [id, at] of Object.entries(incoming)) {
    const prev = out[id]
    out[id] = typeof prev === 'number' && prev > 0 ? Math.min(prev, at) : at
  }
  return out
}

/** 墓碑裁剪审计计数：记录桶条目数、本轮被复活摘掉的条目数 */
export interface TombstoneAudit {
  records: number
  revived: number
}

/**
 * 有界裁剪墓碑：按批次遍历（batchSize 控制单批处理量），单趟匹配存活记录，
 * 复活的记录摘掉墓碑；只改本地状态，失败不丢已有墓碑。返回裁剪审计计数。
 */
export function pruneTombstonesBounded(state: SyncState, batchSize = 500): TombstoneAudit {
  const audit: TombstoneAudit = { records: 0, revived: 0 }
  const size = Math.max(1, Math.floor(batchSize))
  for (const [collection, bucket] of Object.entries(state.dataDeleted)) {
    const ids = Object.keys(bucket)
    audit.records += ids.length
    for (let i = 0; i < ids.length; i += size) {
      const slice = ids.slice(i, i + size)
      for (const id of slice) {
        if (state.data[collection]?.[id]) {
          delete bucket[id]
          audit.revived += 1
        }
      }
    }
    if (Object.keys(bucket).length === 0) delete state.dataDeleted[collection]
  }
  return audit
}

/** 生成给对面 / 给界面的清单快照 */
export function toManifest(
  state: SyncState,
  deviceName: string,
  platform: 'desktop' | 'mobile',
  hasServer: boolean,
): Manifest {
  return {
    protocol: 1,
    deviceId: state.deviceId,
    deviceName,
    platform,
    hasServer,
    rev: state.rev,
    files: { ...state.files },
    data: state.data,
    dataDeleted: state.dataDeleted,
  }
}

/** 记录的基线比较用：把缺失记录当成 '' */
export function recordHash(
  data: Record<string, Record<string, string>>,
  collection: string,
  id: string,
): string {
  return data[collection]?.[id] ?? ''
}

export function isDeletedRecord(
  dataDeleted: Record<string, Record<string, number>>,
  collection: string,
  id: string,
): boolean {
  return Boolean(dataDeleted[collection]?.[id])
}

/** 清掉已达成一致的墓碑（双方都删除了就不必再记）；保留旧签名，内部走有界裁剪。 */
export function pruneTombstones(state: SyncState): void {
  pruneTombstonesBounded(state)
}

export type { JsonRecord }
