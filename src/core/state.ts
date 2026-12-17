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
    state.files[path] = { hash: '', size: 0, mtime: Date.now(), deleted: true }
    state.rev += 1
    return
  }
  const prev = state.files[path]
  if (prev && !prev.deleted && prev.hash === meta.hash && prev.size === meta.size) {
    // mtime 变化但内容没变：只更新 mtime，不抬 rev
    prev.mtime = meta.mtime
    return
  }
  state.files[path] = { ...meta }
  state.rev += 1
}

/** 单个数据记录的本机状态 */
export function setLocalRecord(state: SyncState, collection: string, id: string, hash: string | null): void {
  if (hash === null) {
    const bucket = state.data[collection]
    if (!bucket || !(id in bucket)) return
    delete bucket[id]
    if (!state.dataDeleted[collection]) state.dataDeleted[collection] = {}
    state.dataDeleted[collection]![id] = Date.now()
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
      nextDeleted[collection]![id] = at
      // 已达成一致的删除必须同时从基线数据里摘掉：否则重加同一 id 会被误判成 delete-modify 冲突
      if (nextData[collection]) delete nextData[collection]![id]
    }
  }
  return { files: nextFiles, data: nextData, dataDeleted: nextDeleted }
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

/** 清掉已达成一致的墓碑（双方都删除了就不必再记） */
export function pruneTombstones(state: SyncState): void {
  for (const [collection, bucket] of Object.entries(state.dataDeleted)) {
    for (const id of Object.keys(bucket)) {
      if (state.data[collection]?.[id]) delete bucket[id]
    }
    if (Object.keys(bucket).length === 0) delete state.dataDeleted[collection]
  }
}

export type { JsonRecord }
