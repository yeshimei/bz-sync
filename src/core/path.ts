/**
 * 同步范围与路径口径。哪些东西绝不能碰，在这里一次说清：
 * 配置目录、回收站、版本库、同步工具的元数据、临时文件、其他同步器留下的冲突副本。
 */

export interface IgnoreOptions {
  /** 用户额外排除的文件夹（库相对，支持多级） */
  excludeFolders?: string[]
  /** 数据适配器负责的文件（文件同步必须跳过，避免两套机制打架） */
  dataPaths?: Set<string>
  /** 当前库的配置目录（Vault#configDir；不一定是 .obsidian） */
  configDir?: string
  /** 数据根目录（插件自己的状态/版本/冲突/备份等；同步必须跳过，避免把自己的目录传出去） */
  dataRoot?: string
  /** 显式放行的前缀目录（如 bz 保险库 `.ENCRYPT` 密文目录）：仅豁免配置目录与点前缀排除 */
  allowPaths?: readonly string[]
}

const IGNORE_PREFIXES = [
  '.trash/',
  '.git/',
  '.stfolder/',
  '.stversions/',
  'node_modules/',
  '.bz-sync-trash/',
]

const IGNORE_EXACT = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.gitignore', 'storages.json'])

/** 规范化库内路径：正斜杠、去首尾斜杠、拒绝上跳 */
export function normalizeVaultPath(raw: string): string {
  const text = String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
  if (text === '') return ''
  if (text.split('/').some((part) => part === '..')) return ''
  return text
}

function underFolder(path: string, folder: string): boolean {
  const f = normalizeVaultPath(folder)
  if (!f) return false
  return path === f || path.startsWith(f + '/')
}

/** 文件名层面的临时物与冲突副本 */
function isJunkName(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (IGNORE_EXACT.has(name)) return true
  if (name.startsWith('~$')) return true
  if (name.endsWith('.tmp') || name.endsWith('.bz-sync-tmp') || name.endsWith('.bz-sync-bak')) return true
  if (name.includes('.sync-conflict-')) return true
  if (name.startsWith('.') && name !== '.') return true
  return false
}

/** 临时物 / 冲突副本：任何情况下都不参与同步（即使目录被显式放行） */
function isTempJunk(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (IGNORE_EXACT.has(name)) return true
  if (name.startsWith('~$')) return true
  if (name.endsWith('.tmp') || name.endsWith('.bz-sync-tmp') || name.endsWith('.bz-sync-bak')) return true
  return name.includes('.sync-conflict-')
}

export function shouldIgnore(path: string, opts: IgnoreOptions = {}): boolean {
  const p = normalizeVaultPath(path)
  if (!p) return true
  if (isTempJunk(p)) return true
  const allowPaths = (opts.allowPaths ?? []).map(normalizeVaultPath).filter(Boolean)
  const explicitlyAllowed = allowPaths.some((prefix) => underFolder(p, prefix))
  if (!explicitlyAllowed) {
    if (opts.configDir && underFolder(p, opts.configDir)) return true
    if (opts.dataRoot && underFolder(p, opts.dataRoot)) return true
    if (isJunkName(p)) return true
  } else if (opts.dataRoot && underFolder(p, opts.dataRoot)) {
    return true
  }
  for (const prefix of IGNORE_PREFIXES) {
    if (p === prefix.slice(0, -1) || p.startsWith(prefix)) return true
  }
  for (const folder of opts.excludeFolders ?? []) {
    if (underFolder(p, folder)) return true
  }
  if (opts.dataPaths?.has(p)) return true
  return false
}

/** 数据集合文件一律不进文件同步（由记录级适配器负责） */
export function isUnderDataRoot(path: string, dataRoot: string): boolean {
  return underFolder(path, dataRoot)
}
