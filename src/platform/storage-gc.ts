/**
 * 远端孤儿 blob 回收（条目 8，直连存储 WebDAV/S3）。
 * 依据：全网各设备当前 head manifest 引用的 blobId（files/data 经 blobIds 映射）∪ 本机已传缓存 blobsSeen。
 * 安全口径：
 * - 当前被引用的一律保留；
 * - 竞态窗口：mtime 晚于 `now - graceMs` 的新对象视为在传/刚传，保留（防止删掉并发上传中的 blob）；
 * - 本地 blobsSeen 保留（本机待发布内容）；
 * - 有界并发、可重试（只重试可删/可重试错误）、结果计数（扫描/保留/删除/失败/字节）。
 * 纯规划 + 可注入删除函数；不直接碰 IO。
 */
import type { Manifest } from '../core/types'

export interface GcManifestDevice {
  manifest: Manifest & { blobIds?: Record<string, string> }
}

export interface GcBlobEntry {
  blobId: string
  /** 对象 mtime（毫秒；0 = 未知，未知按保守处理：不进入年轻窗口） */
  mtime: number
  size: number
}

export interface GcPlan {
  /** 受保护：被引用 / 本机已传 / 年轻竞态窗口内 */
  protected: GcBlobEntry[]
  /** 可回收：无引用且过了竞态窗口 */
  deletable: GcBlobEntry[]
}

export interface GcFailure {
  blobId: string
  code: string
}

export interface GcResult {
  scanned: number
  protected: number
  deleted: number
  failed: number
  deletedBytes: number
  failures: GcFailure[]
}

/** GC 暂停保护的严重告警码：manifest 损坏（最新/回退代都无法得到可信 head，引用集不可靠）。 */
const GC_SEVERE_WARNING_CODES = new Set(['manifest-corrupt'])

export interface GcProtectedListing {
  blocked: readonly unknown[]
  warnings: ReadonlyArray<{ code: string }>
}

/**
 * 清单是否需要暂停本轮 GC：存在被回滚阻断的设备（blocked，其引用未进受保护集），
 * 或含损坏 manifest 等严重告警。命中时优先不误删，整轮保留全部扫描对象。
 */
export function listingGcProtected(listing: GcProtectedListing): boolean {
  if (Array.isArray(listing.blocked) && listing.blocked.length > 0) return true
  return (listing.warnings ?? []).some((warning) => GC_SEVERE_WARNING_CODES.has(warning.code))
}

/** 从全网清单收集被引用的 blobId（文件 hash 与记录 hash 都经 manifest.blobIds 映射到地址）。 */
export function collectReferencedBlobIds(devices: GcManifestDevice[]): Set<string> {
  const referenced = new Set<string>()
  for (const device of devices ?? []) {
    const manifest = device.manifest
    if (!manifest || typeof manifest !== 'object') continue
    const blobIds = manifest.blobIds ?? {}
    for (const meta of Object.values(manifest.files ?? {})) {
      if (!meta || meta.deleted) continue
      const blobId = blobIds[meta.hash]
      if (blobId) referenced.add(blobId)
    }
    for (const bucket of Object.values(manifest.data ?? {})) {
      for (const hash of Object.values(bucket ?? {})) {
        const blobId = blobIds[hash]
        if (blobId) referenced.add(blobId)
      }
    }
  }
  return referenced
}

/**
 * 规划回收：
 * - `localSeen`：本机已传缓存（即使尚未进任何远端清单也保留）。
 * - `graceMs`：年轻对象保护窗口；mtime=0（未知）不享受年轻保护，但仍受引用/本机缓存保护。
 */
export function planGcBlobs(
  entries: GcBlobEntry[],
  referenced: Set<string>,
  localSeen: Set<string>,
  now: number,
  graceMs: number,
): GcPlan {
  const protectedEntries: GcBlobEntry[] = []
  const deletable: GcBlobEntry[] = []
  const grace = Number.isFinite(graceMs) && graceMs > 0 ? graceMs : 0
  for (const entry of entries ?? []) {
    if (!entry || typeof entry.blobId !== 'string') continue
    const referencedHit = referenced.has(entry.blobId)
    const localHit = localSeen.has(entry.blobId)
    const young = grace > 0 && Number.isFinite(entry.mtime) && entry.mtime > 0 && now - entry.mtime < grace
    if (referencedHit || localHit || young) protectedEntries.push(entry)
    else deletable.push(entry)
  }
  return { protected: protectedEntries, deletable }
}

function failureCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code: unknown }).code
    if (typeof code === 'string') return code
  }
  return 'storage-error'
}

/**
 * 有界并发执行删除；单条失败隔离，不影响其它条目。删除失败按 `retries` 重试（调用方传入的删除函数自带传输重试更佳）。
 * 不抛错：失败计入结果，由上层决定是否下轮再收。
 */
export async function runGcDeletes(
  plan: GcPlan,
  deleteBlob: (blobId: string) => Promise<void>,
  opts: { concurrency?: number; retries?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<GcResult> {
  const concurrency = Math.max(1, Math.min(16, Math.floor(opts.concurrency ?? 4)))
  const retries = Math.max(0, Math.min(3, Math.floor(opts.retries ?? 1)))
  const sleep = opts.sleep ?? (() => Promise.resolve())
  const result: GcResult = {
    scanned: plan.protected.length + plan.deletable.length,
    protected: plan.protected.length,
    deleted: 0,
    failed: 0,
    deletedBytes: 0,
    failures: [],
  }

  const queue = [...plan.deletable]
  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      const entry = queue.shift()
      if (!entry) return
      let lastError: unknown
      let done = false
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
          await deleteBlob(entry.blobId)
          done = true
          break
        } catch (error) {
          lastError = error
          if (attempt < retries) await sleep(50 * (attempt + 1))
        }
      }
      if (done) {
        result.deleted += 1
        result.deletedBytes += Math.max(0, entry.size)
      } else {
        result.failed += 1
        result.failures.push({ blobId: entry.blobId, code: failureCode(lastError) })
      }
    }
  })
  await Promise.all(workers)
  return result
}
