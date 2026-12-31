/**
 * 库内数据根：路径解析、固定子目录、manifest.json、目录初始化、占用统计。
 *
 * 数据根默认在库根 `bz-sync/`（用户可在设置里换成别的库内文件夹），旧版藏在
 * `.obsidian/plugins/bz-sync/.store` 里的状态/版本/冲突/回收站/台账全部迁进来。
 * 这一层只走 FilePort，不 import obsidian；桌面、手机、测试同一套口径。
 */
import { utf8Decode, utf8Encode } from '../core/bytes'
import { atomicWriteFile } from './atomic-file'
import type { FileEntry, FilePort } from './file-port'

/** 默认数据容器（库根相对路径）；设置里 dataRoot 留空时回落到它 */
export const DEFAULT_DATA_ROOT = 'bz-sync'
export const PLUGIN_ID = 'bz-sync'

/** 容器内固定子目录名（不给用户配置入口，所有东西待在同一个容器里） */
export const SUB_VERSIONS = 'versions'
export const SUB_RECOVERY = 'recovery'
export const SUB_CONFLICTS = 'conflicts'
export const SUB_TRASH = 'trash'
export const SUB_LEDGER = 'ledger'
export const SUB_BACKUP = 'backup'
export const SUB_DIAGNOSTICS = 'diagnostics'

export const DATA_ROOT_SUBDIRS = [
  SUB_VERSIONS,
  SUB_RECOVERY,
  SUB_CONFLICTS,
  SUB_TRASH,
  SUB_LEDGER,
  SUB_BACKUP,
  SUB_DIAGNOSTICS,
] as const

/** 迁移完成标记：旧目录被同步工具复活后，靠它兜底不再把旧数据盖回新容器 */
export const LAYOUT_MARKER = '.layout-v1'

export interface DataRootManifest {
  schema: 1
  plugin: typeof PLUGIN_ID
  createdAt: number
}

/**
 * 收口径：反斜杠转正、去首尾斜杠；拒绝绝对路径 / 盘符 / 上跳 / 点目录 / 空段。
 * 空值回默认容器——监听库根或写到库外都是拿用户数据冒险。
 */
export function normalizeDataRoot(raw: string): string {
  const source = String(raw || '').trim()
  if (source.startsWith('/') || source.startsWith('\\') || /^[A-Za-z]:/.test(source)) {
    return DEFAULT_DATA_ROOT
  }
  const text = source
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim()
  if (text === '') return DEFAULT_DATA_ROOT
  const parts = text.split('/')
  if (parts.some((part) => part === '..' || part === '.' || part.startsWith('.') || part === '')) {
    return DEFAULT_DATA_ROOT
  }
  return parts.join('/')
}

/** 归一后的数据根路径（库根相对） */
export function rootOf(root: string): string {
  return normalizeDataRoot(root)
}

export function subDirOf(root: string, sub: string): string {
  return `${rootOf(root)}/${sub}`
}

export const versionsDirOf = (root: string): string => subDirOf(root, SUB_VERSIONS)
export const recoveryDirOf = (root: string): string => subDirOf(root, SUB_RECOVERY)
export const conflictsDirOf = (root: string): string => subDirOf(root, SUB_CONFLICTS)
export const trashDirOf = (root: string): string => subDirOf(root, SUB_TRASH)
export const ledgerDirOf = (root: string): string => subDirOf(root, SUB_LEDGER)
export const backupDirOf = (root: string): string => subDirOf(root, SUB_BACKUP)
export const diagnosticsDirOf = (root: string): string => subDirOf(root, SUB_DIAGNOSTICS)

export function manifestPathOf(root: string): string {
  return `${rootOf(root)}/manifest.json`
}

/** 旧版 `.store` 目录（插件配置目录下）；迁移源用，运行时不再写这里 */
export function legacyStoreDirOf(configDir: string): string {
  return `${configDir}/plugins/${PLUGIN_ID}/.store`
}

/** 读容器标记；缺失 / 损坏 / 不属于本插件时返回 null，调用方按「未初始化」处理 */
export async function readManifest(port: FilePort, root: string): Promise<DataRootManifest | null> {
  const path = manifestPathOf(root)
  let text: string | null
  try {
    const bytes = await port.read(path)
    text = utf8Decode(bytes)
  } catch {
    return null
  }
  if (!text || !text.trim()) return null
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (value.schema !== 1) return null
  if (value.plugin !== PLUGIN_ID) return null
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return null
  return { schema: 1, plugin: PLUGIN_ID, createdAt: Math.floor(value.createdAt) }
}

/** 原子写容器标记（先写临时文件再替换，中断不留半截 JSON） */
export async function writeManifest(port: FilePort, root: string, createdAt: number): Promise<void> {
  const manifest: DataRootManifest = { schema: 1, plugin: PLUGIN_ID, createdAt: Math.floor(createdAt) }
  await atomicWriteFile(port, manifestPathOf(root), utf8Encode(JSON.stringify(manifest, null, 2)))
}

/**
 * 初始化容器：建固定子目录、补 manifest。已存在的目录与标记不覆盖。
 * 返回归一后的数据根路径，供调用方落盘指针。
 */
export async function ensureDataRoot(port: FilePort, root: string, now: number = Date.now()): Promise<string> {
  const normalized = rootOf(root)
  for (const sub of DATA_ROOT_SUBDIRS) {
    await port.mkdir(`${normalized}/${sub}`)
  }
  const existing = await readManifest(port, normalized)
  if (!existing) await writeManifest(port, normalized, now)
  return normalized
}

/** 递归列出某目录下全部文件（FilePort 没有递归 list，统一在这里收口） */
export async function listFilesUnder(port: FilePort, dir: string): Promise<FileEntry[]> {
  const base = dir.replace(/\/+$/, '')
  const entries: FileEntry[] = []
  if (port.listDir) {
    let listed: FileEntry[]
    try {
      listed = await port.listDir(base)
    } catch {
      return []
    }
    for (const entry of listed) {
      if (entry.path === base || entry.path.startsWith(`${base}/`)) entries.push(entry)
    }
    return entries
  }
  const all = await port.list()
  return all.filter((entry) => entry.path === base || entry.path.startsWith(`${base}/`))
}

export interface DirUsage {
  /** 容器内子目录名（versions/conflicts/...），容器根用 '' */
  dir: string
  files: number
  bytes: number
}

export interface DataRootUsage {
  root: string
  total: { files: number; bytes: number }
  dirs: DirUsage[]
}

/** 各子目录份数 + 字节数与合计；目录不存在按 0 计，不抛错 */
export async function summarizeUsage(
  port: FilePort,
  root: string,
  dirs: readonly string[] = DATA_ROOT_SUBDIRS,
): Promise<DataRootUsage> {
  const normalized = rootOf(root)
  const usage: DirUsage[] = []
  let totalFiles = 0
  let totalBytes = 0
  for (const sub of dirs) {
    const entries = await listFilesUnder(port, `${normalized}/${sub}`)
    const files = entries.length
    const bytes = entries.reduce((sum, entry) => sum + (entry.size || 0), 0)
    usage.push({ dir: sub, files, bytes })
    totalFiles += files
    totalBytes += bytes
  }
  return { root: normalized, total: { files: totalFiles, bytes: totalBytes }, dirs: usage }
}

/**
 * 同步范围排除用纯函数：路径是否落在数据根内（含根目录本身）。
 * 库根相对路径；绝对路径、上跳段一律不算落在容器内。
 */
export function isInsideDataRoot(path: string, root: string): boolean {
  const r = normalizeDataRoot(root)
  const raw = String(path || '')
  if (raw.startsWith('/') || raw.startsWith('\\')) return false
  const p = raw
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim()
  if (!p) return false
  const parts = p.split('/')
  if (parts.some((part) => part === '..' || part === '')) return false
  if (p === r) return true
  return p.startsWith(`${r}/`)
}
