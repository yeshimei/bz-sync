/**
 * 整库备份 zip / 恢复（IO 层，走 FilePort，不 import obsidian）。
 *
 * 备份范围：数据根整树（不含 backup/ 自身，避免把旧备份再打进新包）+ 可选
 * `data.json`（授权字段、设备身份与配对密钥随包走，换机/重装不丢配对）。
 * 恢复是「替换」不是合并：先写包里的文件，再删掉包里没有的旧文件；中途失败最多
 * 新旧混合，不会把数据清空。恢复前由调用方做用户确认。
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

import { backupDirOf, listFilesUnder, rootOf, SUB_BACKUP } from './data-root'
import type { FileEntry, FilePort } from './file-port'
import type { TranslateFn } from '../i18n/strings'

const BACKUP_MANIFEST = 'bz-backup.json'
const DATA_JSON_ENTRY = 'data.json'
export const BACKUP_APP = 'bz-sync'
export const BACKUP_SCHEMA_VERSION = 1
export const DEFAULT_BACKUP_KEEP = 20

/** 备份包身份：只有 app 与 schema 都对得上，才允许覆盖数据根 */
interface BackupManifest {
  app: string
  version: number
  createdAt: string | null
  files: number
}

export interface BackupInfo {
  app: string
  version: number
  createdAt: string | null
  /** 包里真正的数据文件数（不含备份身份文件、data.json） */
  files: number
}

export interface BackupFile {
  path: string
  name: string
  stamp: string
  size: number
  mtime: number
}

export interface BackupResult {
  path: string
  files: number
  bytes: number
}

export interface RestoreResult {
  files: number
  /** 备份包里没有、被清掉的旧文件数 */
  removed: number
  /** 包里是否带 data.json（授权字段），由调用方落盘 */
  restoredDataJson: boolean
}

function relativeTo(path: string, root: string): string {
  const base = root.replace(/\/+$/, '')
  return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path
}

/** 备份目录自身永远不进备份包，也永远不被恢复覆盖 */
function isExcludedRel(rel: string): boolean {
  return rel === SUB_BACKUP || rel.startsWith(`${SUB_BACKUP}/`)
}

function isSafeRelative(rel: string): boolean {
  if (rel === '' || rel.startsWith('/') || rel.includes('\\')) return false
  return !rel.split('/').some((part) => part === '..' || part === '')
}

function parseManifest(bytes: Uint8Array | undefined): BackupManifest | null {
  if (bytes === undefined) return null
  try {
    const parsed = JSON.parse(strFromU8(bytes)) as Record<string, unknown>
    if (typeof parsed.app !== 'string' || typeof parsed.version !== 'number') return null
    return {
      app: parsed.app,
      version: parsed.version,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : null,
      files: typeof parsed.files === 'number' ? parsed.files : 0,
    }
  } catch {
    return null
  }
}

function readIdentity(unpacked: Record<string, Uint8Array>): BackupManifest | null {
  return parseManifest(unpacked[BACKUP_MANIFEST])
}

/** 时间戳：YYYYMMDD-HHmmss（本地时间，文件名可排序） */
function stampOf(now: number): string {
  const date = new Date(now)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

const BACKUP_NAME_RE = /^bz-sync-(\d{8}-\d{6})(?:-(\d+))?\.zip$/

function backupOrderOf(path: string): { stamp: string; seq: number } | null {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const match = BACKUP_NAME_RE.exec(name)
  if (match === null) return null
  return { stamp: match[1] as string, seq: match[2] === undefined ? 0 : Number(match[2]) }
}

/** 数据根内可进备份包的文件（排除 backup/ 自身） */
async function walkBackupSource(port: FilePort, root: string): Promise<FileEntry[]> {
  const entries = await listFilesUnder(port, root)
  return entries.filter((entry) => isSafeRelative(relativeTo(entry.path, root)) && !isExcludedRel(relativeTo(entry.path, root)))
}

export interface CreateBackupOptions {
  /** data.json 原始字节（授权字段）；不传则包里不带授权快照 */
  dataJson?: Uint8Array | null
  /** 保留份数，默认 20 */
  keep?: number
  now?: number
}

/**
 * 把数据根打成 zip 放进 `<root>/backup/`。
 * 备份目录跟着当前数据根走——用户换了数据目录，备份必须跟着过去。
 */
export async function createBackup(
  port: FilePort,
  root: string,
  options: CreateBackupOptions = {},
): Promise<BackupResult> {
  const normalized = rootOf(root)
  const keep = Number.isFinite(options.keep ?? DEFAULT_BACKUP_KEEP)
    ? Math.max(1, Math.floor(options.keep ?? DEFAULT_BACKUP_KEEP))
    : DEFAULT_BACKUP_KEEP
  const now = options.now ?? Date.now()

  const entries: Record<string, Uint8Array> = {}
  let dataFiles = 0
  const source = await walkBackupSource(port, normalized)
  for (const entry of source) {
    const rel = relativeTo(entry.path, normalized)
    entries[rel] = await port.read(entry.path)
    dataFiles += 1
  }
  if (options.dataJson && options.dataJson.length > 0) {
    entries[DATA_JSON_ENTRY] = options.dataJson.slice()
  }

  const manifest: BackupManifest = {
    app: BACKUP_APP,
    version: BACKUP_SCHEMA_VERSION,
    createdAt: new Date(now).toISOString(),
    files: dataFiles,
  }
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- fflate 的 exports 条件类型在 lint 的 projectService 下解析不到（tsc 正常）
  entries[BACKUP_MANIFEST] = strToU8(JSON.stringify(manifest, null, 2))

  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- 同上：zipSync 返回类型在 projectService 下为 error 型
  const zipped = zipSync(entries, { level: 6 })
  const backupDir = backupDirOf(normalized)
  await port.mkdir(backupDir)
  const path = await nextBackupPath(port, backupDir, stampOf(now))
  // eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- 同上
  await port.write(path, new Uint8Array(zipped))

  await pruneBackups(port, backupDir, keep)
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- 同上
  return { path, files: dataFiles, bytes: zipped.byteLength }
}

/** 同一秒内再备份一次不覆盖上一份，序号按文件名可排序 */
async function nextBackupPath(port: FilePort, backupDir: string, stamp: string): Promise<string> {
  let path = `${backupDir}/bz-sync-${stamp}.zip`
  for (let seq = 2; await port.exists(path); seq += 1) {
    path = `${backupDir}/bz-sync-${stamp}-${seq}.zip`
  }
  return path
}

/** 只删本插件自己的旧包；用户放进备份目录的其它文件一律不动 */
export async function pruneBackups(port: FilePort, backupDir: string, keep: number): Promise<void> {
  let listed: FileEntry[]
  try {
    listed = await listFilesUnder(port, backupDir)
  } catch {
    return
  }
  const backups = listed
    .map((entry) => ({ entry, order: backupOrderOf(entry.path) }))
    .filter((item): item is { entry: FileEntry; order: { stamp: string; seq: number } } => item.order !== null)
    .sort((a, b) => {
      if (a.order.stamp !== b.order.stamp) return a.order.stamp < b.order.stamp ? 1 : -1
      return b.order.seq - a.order.seq
    })
  for (const item of backups.slice(keep)) {
    try {
      await port.remove(item.entry.path)
    } catch {
      /* 删旧失败只影响备份目录体积，不影响刚写完的这份 */
    }
  }
}

/** 备份清单（新的在前）；非本插件命名的文件不列进结果 */
export async function listBackups(port: FilePort, root: string): Promise<BackupFile[]> {
  const backupDir = backupDirOf(rootOf(root))
  let listed: FileEntry[]
  try {
    listed = await listFilesUnder(port, backupDir)
  } catch {
    return []
  }
  return listed
    .map((entry) => ({ entry, order: backupOrderOf(entry.path) }))
    .filter((item): item is { entry: FileEntry; order: { stamp: string; seq: number } } => item.order !== null)
    .sort((a, b) => {
      if (a.order.stamp !== b.order.stamp) return a.order.stamp < b.order.stamp ? 1 : -1
      return b.order.seq - a.order.seq
    })
    .map(({ entry, order }) => ({
      path: entry.path,
      name: entry.path.slice(entry.path.lastIndexOf('/') + 1),
      stamp: order.stamp,
      size: entry.size || 0,
      mtime: entry.mtime || 0,
    }))
}

/** 认包：缺身份 / app 不符 / 版本不符返回 null；版本是否支持由调用方判断 */
export function inspectBackup(zipBytes: Uint8Array): BackupInfo | null {
  try {
    const unpacked = unzipSync(zipBytes)
    const identity = readIdentity(unpacked)
    if (identity === null || identity.app !== BACKUP_APP) return null
    const incoming = incomingEntries(unpacked)
    return { ...identity, files: incoming.size }
  } catch {
    return null
  }
}

/** 包里可以落回数据根的条目：安全相对路径、非目录、非备份身份文件 */
function incomingEntries(unpacked: Record<string, Uint8Array>): Map<string, Uint8Array> {
  const incoming = new Map<string, Uint8Array>()
  for (const [rel, bytes] of Object.entries(unpacked)) {
    if (rel === BACKUP_MANIFEST) continue
    if (!isSafeRelative(rel)) continue
    incoming.set(rel, bytes)
  }
  return incoming
}

export interface RestoreBackupOptions {
  /** 包里的 data.json 交给调用方落盘（插件 data.json 受自身存储口径管理） */
  onDataJson?: (bytes: Uint8Array) => Promise<void>
  /** 文案翻译注入；缺省回退中文兜底 */
  translate?: TranslateFn
}

/**
 * 从 zip 恢复到数据根。
 *
 * 只接受包里的安全相对路径，拒绝 `..` 和绝对路径——备份包可能来自别处，
 * 不能让它写到库外。恢复前先留底由调用方负责（restore 不在包内自带旧账本）。
 */
export async function restoreBackup(
  port: FilePort,
  root: string,
  zipBytes: Uint8Array,
  options: RestoreBackupOptions = {},
): Promise<RestoreResult> {
  let unpacked: Record<string, Uint8Array>
  try {
    unpacked = unzipSync(zipBytes)
  } catch {
    throw new Error(options.translate?.('backup.err.corrupt') ?? '备份包损坏或不是有效的 zip 文件')
  }
  const identity = readIdentity(unpacked)
  if (identity === null || identity.app !== BACKUP_APP) {
    throw new Error(options.translate?.('backup.err.notOurs') ?? '这不是 bz sync 的备份包')
  }
  if (identity.version !== BACKUP_SCHEMA_VERSION) {
    throw new Error(
      options.translate?.('backup.err.unsupportedVersion', { incoming: identity.version, current: BACKUP_SCHEMA_VERSION }) ??
        `备份包版本不支持（包内 v${identity.version}，当前 v${BACKUP_SCHEMA_VERSION}）`,
    )
  }

  const incoming = incomingEntries(unpacked)
  if (incoming.size === 0) {
    throw new Error(options.translate?.('backup.err.empty') ?? '备份包是空的，没有可恢复的数据')
  }

  const normalized = rootOf(root)
  let restoredDataJson = false
  let files = 0

  for (const [rel, bytes] of incoming) {
    if (rel === DATA_JSON_ENTRY) {
      restoredDataJson = true
      if (options.onDataJson) await options.onDataJson(bytes.slice())
      continue
    }
    const target = `${normalized}/${rel}`
    const parent = target.slice(0, target.lastIndexOf('/'))
    if (parent !== normalized) await port.mkdir(parent)
    await port.write(target, bytes.slice())
    files += 1
  }

  // 替换语义：删掉数据根里有、但包里没有的旧文件（backup/ 自身不动）
  const kept = new Set(incoming.keys())
  let removed = 0
  for (const entry of await walkBackupSource(port, normalized)) {
    const rel = relativeTo(entry.path, normalized)
    if (kept.has(rel)) continue
    try {
      await port.remove(entry.path)
      removed += 1
    } catch {
      /* 删不掉的旧文件保留，不阻断本轮恢复 */
    }
  }

  return { files, removed, restoredDataJson }
}
