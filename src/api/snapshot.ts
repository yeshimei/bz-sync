/**
 * SyncSnap 纯函数拼装：把引擎状态 / 设备 / 冲突 / 台账 / 占用 / 授权收口成
 * bz-home 工作台与上岛共用的一份快照。
 *
 * 为什么单独一层：快照口径（目录空=empty、读不到=missing、坏=error）与脱敏
 * （不夹带文件名 / 真实路径 / 激活码 / 配对码）必须在一个纯函数里定死，
 * 工作台、上岛、诊断导出读同一份，避免各处各拼一份口径漂移。
 * 本模块不 import obsidian，可在 Node 下直接单测。
 */

/** 快照读取状态：ok 正常；empty 库里还没有任何同步数据；missing 读不到存储；error 读坏了 */
export type SnapStatus = 'ok' | 'empty' | 'missing' | 'error'

export type SnapTier = 'free' | 'pro' | 'patron'

/** 最近一条同步记录（台账收口；不含路径 / 文件名） */
export interface SnapRecentEntry {
  /** 发生时间（毫秒戳） */
  at: number
  /** 本轮是否成功 */
  ok: boolean
  /** 本轮同步的文件条数 */
  files: number
  /** 本轮传输字节数（可选） */
  bytes?: number
}

/** 数据占用概览 */
export interface SnapStorage {
  /** 全部同步数据根占用字节 */
  bytes: number
  /** 历史版本份数 */
  versions: number
  /** 备份份数 */
  backups: number
}

export interface SnapLicense {
  tier: SnapTier
  /** 授权状态短句（free / grace / pro / patron / expired / revoked / invalid …） */
  status: string
}

/**
 * 宿主收集到的原始碎片：main.ts 把引擎 / 存储 / 授权读出来填进来，
 * buildSyncSnap 只做收口、夹紧与脱敏，不直接碰引擎。
 */
export interface SnapshotSource {
  status: SnapStatus
  message?: string
  paused: boolean
  syncing: boolean
  online: boolean
  lastSyncAt: number | null
  /** 在线设备数（设备名不上快照，见脱敏口径） */
  devices: { total: number; online: number }
  conflicts: number
  /** 同步中进度（done/total），不在同步中可省略 */
  progress?: { done: number; total: number }
  /** 最近同步记录（旧→新均可，函数内按时间倒序取前 5 条） */
  recent: SnapRecentEntry[]
  storage: SnapStorage
  license: SnapLicense
  /** 读取完成时间；不传取当前时间 */
  loadedAt?: number
}

/** 对外快照：bz-home 与上岛只认这份形状 */
export interface SyncSnap {
  status: SnapStatus
  loadedAt: number
  message?: string
  paused: boolean
  syncing: boolean
  online: boolean
  lastSyncAt: number | null
  devices: { total: number; online: number }
  conflicts: { count: number }
  progress?: { done: number; total: number }
  recent: SnapRecentEntry[]
  storage: SnapStorage
  license: SnapLicense
}

const RECENT_LIMIT = 5

function clampNonNegative(value: unknown, fallback = 0): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

/**
 * 拼快照。source 为空 / 坏对象时回退成 error 快照，不抛错。
 * @param source 宿主收集的碎片
 * @param now 当前时间（可注入时钟便于测试）
 */
export function buildSyncSnap(source: Partial<SnapshotSource> | null | undefined, now?: number): SyncSnap {
  const loadedAt = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()

  if (!source || typeof source !== 'object') {
    return {
      status: 'error',
      loadedAt,
      message: 'snapshot-unavailable',
      paused: false,
      syncing: false,
      online: false,
      lastSyncAt: null,
      devices: { total: 0, online: 0 },
      conflicts: { count: 0 },
      recent: [],
      storage: { bytes: 0, versions: 0, backups: 0 },
      license: { tier: 'free', status: 'free' },
    }
  }

  const status: SnapStatus =
    source.status === 'empty' || source.status === 'missing' || source.status === 'error'
      ? source.status
      : 'ok'

  const devicesTotal = clampNonNegative(source.devices?.total)
  const devicesOnline = Math.min(clampNonNegative(source.devices?.online), devicesTotal)
  const conflicts = clampNonNegative(source.conflicts)

  const recent = (Array.isArray(source.recent) ? source.recent : [])
    .map((entry) => ({
      at: clampNonNegative(entry?.at),
      ok: Boolean(entry?.ok),
      files: clampNonNegative(entry?.files),
      ...(entry?.bytes !== undefined && Number.isFinite(Number(entry.bytes))
        ? { bytes: Math.max(0, Math.floor(Number(entry.bytes))) }
        : {}),
    }))
    .filter((entry) => entry.at > 0)
    .sort((a, b) => b.at - a.at)
    .slice(0, RECENT_LIMIT)

  const storage: SnapStorage = {
    bytes: clampNonNegative(source.storage?.bytes),
    versions: clampNonNegative(source.storage?.versions),
    backups: clampNonNegative(source.storage?.backups),
  }

  const licenseTier: SnapTier =
    source.license?.tier === 'pro' || source.license?.tier === 'patron' ? source.license.tier : 'free'

  const snap: SyncSnap = {
    status,
    loadedAt,
    ...(typeof source.message === 'string' && source.message ? { message: source.message } : {}),
    paused: Boolean(source.paused),
    syncing: Boolean(source.syncing),
    online: Boolean(source.online),
    lastSyncAt: typeof source.lastSyncAt === 'number' && Number.isFinite(source.lastSyncAt) && source.lastSyncAt > 0
      ? source.lastSyncAt
      : null,
    devices: { total: devicesTotal, online: devicesOnline },
    conflicts: { count: conflicts },
    recent,
    storage,
    license: { tier: licenseTier, status: String(source.license?.status ?? 'free') },
  }

  if (source.progress) {
    const total = clampNonNegative(source.progress.total)
    if (total > 0) {
      snap.progress = { done: Math.min(clampNonNegative(source.progress.done), total), total }
    }
  }

  return snap
}
