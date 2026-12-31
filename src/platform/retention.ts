/**
 * 保留与清理策略：历史版本 / 冲突暂存 / 撤回快照 / 回收站 / 旧备份的过期裁剪。
 *
 * 纯选择逻辑（按时间、按份数）与 IO 收口分开：纯函数好测，IO 层只负责按结果
 * 删文件。天数 0 表示不限；边界时间点上的条目保留（比窗口更老才淘汰）。
 */
import { utf8Decode, utf8Encode } from '../core/bytes'
import { atomicWriteFile } from './atomic-file'
import { conflictsDirOf, listFilesUnder, recoveryDirOf, rootOf, trashDirOf } from './data-root'
import type { FilePort } from './file-port'

const DAY_MS = 24 * 60 * 60 * 1000

/** 保留策略设置（口径与 core/settings 对齐，这里只取裁剪用到的字段） */
export interface RetentionSettings {
  versionRetentionDays: number
  versionRetentionCount: number
  conflictRetentionDays: number
  trashRetentionDays: number
  backupKeep: number
}

/** 裁剪截止时间戳；days <= 0 表示不限，返回 0 作为「不按时间淘汰」的哨兵 */
export function cutoffOf(now: number, days: number): number {
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) return 0
  return now - Math.floor(days) * DAY_MS
}

/** 比截止时间更老才算过期；cutoff 为 0 表示不限，全部保留 */
export function isExpired(at: number, cutoff: number): boolean {
  if (cutoff <= 0) return false
  return typeof at === 'number' && Number.isFinite(at) && at < cutoff
}

/** 按时间挑出过期条目（纯函数） */
export function expiredItems<T>(items: readonly T[], at: (item: T) => number, cutoff: number): T[] {
  return items.filter((item) => isExpired(at(item), cutoff))
}

/** 按份数只留最新 count 条（纯函数）；count <= 0 表示不限份数 */
export function pruneToCount<T>(items: readonly T[], at: (item: T) => number, count: number): T[] {
  if (!Number.isFinite(count) || count <= 0) return [...items]
  const sorted = [...items].sort((a, b) => at(b) - at(a))
  return sorted.slice(0, Math.floor(count))
}

/** 目录下按 mtime 淘汰过期文件；返回删掉的文件数。目录不存在按 0 计 */
export async function pruneDirByAge(
  port: FilePort,
  dir: string,
  cutoff: number,
): Promise<number> {
  if (cutoff <= 0) return 0
  const entries = await listFilesUnder(port, dir)
  let removed = 0
  for (const entry of entries) {
    if (entry.mtime > 0 && entry.mtime < cutoff) {
      try {
        await port.remove(entry.path)
        removed += 1
      } catch {
        /* 单份删不掉不阻断其余清理 */
      }
    }
  }
  return removed
}

interface ConflictIndexEntry {
  id?: string
  createdAt?: number
  status?: 'open' | 'resolved'
}

/**
 * 冲突暂存过期清理：超过 conflictRetentionDays 的条目连同其二进制暂存一起删。
 * 索引读坏不抹掉原文件（保留待人工处理）；写入走原子替换。
 */
export async function pruneConflicts(
  port: FilePort,
  conflictsDir: string,
  days: number,
  now: number,
): Promise<number> {
  const indexPath = `${conflictsDir}/index.json`
  let raw: string | null
  try {
    raw = utf8Decode(await port.read(indexPath))
  } catch {
    return 0
  }
  if (!raw || !raw.trim()) return 0
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return 0
  }
  if (!Array.isArray(parsed)) return 0

  const cutoff = cutoffOf(now, days)
  const entries = parsed as ConflictIndexEntry[]
  const kept: ConflictIndexEntry[] = []
  let removed = 0
  for (const entry of entries) {
    if (!isExpired(entry.createdAt ?? 0, cutoff)) {
      kept.push(entry)
      continue
    }
    removed += 1
    if (entry.id) await removeConflictBlobs(port, conflictsDir, entry.id)
  }
  if (removed === 0) return 0
  await atomicWriteFile(port, indexPath, utf8Encode(JSON.stringify(kept)))
  return removed
}

async function removeConflictBlobs(port: FilePort, conflictsDir: string, id: string): Promise<void> {
  const blobs = await listFilesUnder(port, `${conflictsDir}/${id}`)
  for (const entry of blobs) {
    try {
      await port.remove(entry.path)
    } catch {
      /* 残留二进制下次清理再收 */
    }
  }
}

interface UndoEntry {
  id?: string
  at?: number
}

/**
 * 撤回快照（undo / recovery）过期清理：按条目里的 `at` 时间淘汰，整份 JSON 删掉。
 */
export async function pruneUndoSnapshots(
  port: FilePort,
  undoDir: string,
  days: number,
  now: number,
): Promise<number> {
  const cutoff = cutoffOf(now, days)
  if (cutoff <= 0) return 0
  const entries = await listFilesUnder(port, undoDir)
  let removed = 0
  for (const entry of entries) {
    if (!entry.path.endsWith('.json')) continue
    let item: UndoEntry | null = null
    try {
      item = JSON.parse(utf8Decode(await port.read(entry.path))) as UndoEntry
    } catch {
      continue
    }
    if (isExpired(item?.at ?? 0, cutoff)) {
      try {
        await port.remove(entry.path)
        removed += 1
      } catch {
        /* 单份删不掉不阻断其余 */
      }
    }
  }
  return removed
}

/** 回收站过期清理：按文件 mtime 淘汰（回收站副本落盘时间即 mtime） */
export async function pruneTrash(port: FilePort, trashDir: string, days: number, now: number): Promise<number> {
  return pruneDirByAge(port, trashDir, cutoffOf(now, days))
}

export interface RetentionRunResult {
  conflicts: number
  undo: number
  trash: number
}

/**
 * 一趟跑完冲突 / 撤回快照 / 回收站的过期清理；版本历史由 VersionStore 按
 * 天数 + 份数自管，旧备份由 backup-archive 的轮换收口。各单项失败不互相阻断。
 */
export async function runRetention(
  port: FilePort,
  root: string,
  settings: RetentionSettings,
  now: number = Date.now(),
  log: (message: string) => void = () => undefined,
): Promise<RetentionRunResult> {
  const normalized = rootOf(root)
  const [conflicts, undo, trash] = await Promise.all([
    pruneConflicts(port, conflictsDirOf(normalized), settings.conflictRetentionDays, now).catch(
      (error) => {
        log(`conflict retention failed: ${error instanceof Error ? error.message : String(error)}`)
        return 0
      },
    ),
    pruneUndoSnapshots(port, recoveryDirOf(normalized), settings.conflictRetentionDays, now).catch(
      (error) => {
        log(`undo retention failed: ${error instanceof Error ? error.message : String(error)}`)
        return 0
      },
    ),
    pruneTrash(port, trashDirOf(normalized), settings.trashRetentionDays, now).catch((error) => {
      log(`trash retention failed: ${error instanceof Error ? error.message : String(error)}`)
      return 0
    }),
  ])
  return { conflicts, undo, trash }
}
