/**
 * bz 全家桶插件数据适配器：bz / bz Review / bz Home。
 *
 * 数据所在目录一律「从对应插件自己拿」：
 *  - bz：`<bz 插件目录>/data.json` 的 `storagePath`，缺省 `<bz 插件目录>/storage`；
 *  - bz Review：`<bz-review 插件目录>/data.json` 的 `storagePath`，缺省 `bz-review/storage`；
 *  - bz Home：直接是 `<bz-home 插件目录>/data.json`。
 *
 * 目录只接受库内相对路径（绝对路径 / 上跳 / 点目录一律回退缺省），与插件自己的归一径一致。
 */
import type { FilePort } from '../../platform/file-port'
import { utf8Decode } from '../bytes'
import { JsonDocAdapter, type JsonDocFile } from './json-doc'
import type { DataAdapter } from './bz-bill'

export type PluginDirResolver = (id: string) => string

/** 保险库密文根目录（bz 插件保险库与密码本共用的 `.ENCRYPT`） */
export const SAFE_VAULT_DIR_NAME = '.ENCRYPT'

function normalizeRelDir(raw: unknown, fallback: string): string {
  const source = typeof raw === 'string' ? raw.trim() : ''
  if (!source) return fallback
  if (source.startsWith('/') || source.startsWith('\\') || /^[A-Za-z]:/.test(source)) return fallback
  let text = source.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (/\.json$/i.test(text)) text = text.slice(0, Math.max(0, text.lastIndexOf('/')))
  if (!text) return fallback
  if (text.split('/').some((part) => part === '..' || part === '.' || part === '' || part.startsWith('.'))) return fallback
  return text
}

async function readPluginJson(port: FilePort, path: string): Promise<Record<string, unknown> | undefined> {
  try {
    if (!(await port.exists(path))) return undefined
    const parsed: unknown = JSON.parse(utf8Decode(await port.read(path)))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** bz 插件数据目录：读 `<bz 插件目录>/data.json` 的 storagePath，缺省 `<bz 插件目录>/storage` */
export async function resolveBzStorageDir(port: FilePort, bzPluginDir: string): Promise<string> {
  const cfg = await readPluginJson(port, `${bzPluginDir}/data.json`)
  return normalizeRelDir(cfg?.storagePath, `${bzPluginDir}/storage`)
}

/** 保险库密文目录（库内相对）；保险库数据同步只放行这个目录下的文件 */
export async function resolveSafeVaultDir(port: FilePort, bzPluginDir: string): Promise<string> {
  return `${await resolveBzStorageDir(port, bzPluginDir)}/${SAFE_VAULT_DIR_NAME}`
}

/** bz-review 数据目录：读 `<bz-review 插件目录>/data.json` 的 storagePath，缺省 `bz-review/storage` */
export async function resolveReviewStorageDir(port: FilePort, reviewPluginDir: string): Promise<string> {
  const cfg = await readPluginJson(port, `${reviewPluginDir}/data.json`)
  return normalizeRelDir(cfg?.storagePath, 'bz-review/storage')
}

const BZ_FILE_LABELS: Record<string, string> = {
  'memo.json': '备忘录',
  'belongings.json': '归物本',
  'clipbook.json': '剪藏本侧写',
  'news.json': '剪藏本',
  'pomodoro.json': '番茄钟',
  'smartcat.json': '小橘',
  'smartcat-memory.json': '小橘记忆流',
  'smartcat-behavior.json': '小橘行为流',
  'lock-stats.json': '锁屏统计',
  'knowledge.json': '知识盒',
  'secondbrain.json': '第二大脑',
  'favorites.json': '收藏夹',
  'people.json': '人物',
  'people-preview.json': '人物预览',
  'people-jobs.json': '人物任务',
  'diary.json': '日记索引',
  'password-vault.json': '密码本',
  'password.json': '密码本',
  'workbench.json': '工作台',
  'settings.json': '设置备份',
}

function isJsonDataFile(name: string): boolean {
  if (!name || name.startsWith('.')) return false
  if (name.endsWith('.bz-sync-tmp') || name.endsWith('.bz-sync-bak')) return false
  return name.toLowerCase().endsWith('.json')
}

async function listDirectFiles(port: FilePort, dir: string): Promise<Array<{ name: string; path: string }>> {
  if (!port.listDir) return []
  let entries: Array<{ path: string }>
  try {
    entries = await port.listDir(dir)
  } catch {
    return []
  }
  const prefix = `${dir.replace(/\/+$/, '')}/`
  const out: Array<{ name: string; path: string }> = []
  for (const entry of entries) {
    if (!entry.path.startsWith(prefix)) continue
    const rest = entry.path.slice(prefix.length)
    if (!rest || rest.includes('/')) continue
    out.push({ name: rest, path: entry.path })
  }
  return out
}

/** bz 主插件：数据目下所有 JSON 数据文件（不含 `.ENCRYPT` 保险库密文） */
export function createBzAdapter(pluginDir: PluginDirResolver): DataAdapter {
  const adapterId = 'bz'
  const label = 'bz 数据'
  const bzDir = (): string => pluginDir('bz')
  return new JsonDocAdapter({
    id: adapterId,
    label,
    listFiles: async (port) => {
      const dir = await resolveBzStorageDir(port, bzDir())
      const entries = await listDirectFiles(port, dir)
      const files: JsonDocFile[] = []
      for (const entry of entries) {
        if (!isJsonDataFile(entry.name)) continue
        const nice = BZ_FILE_LABELS[entry.name]
        files.push({
          id: entry.name,
          path: entry.path,
          label: nice ? `bz · ${nice}` : `${label} · ${entry.name}`,
        })
      }
      return files
    },
    resolvePath: async (id, port) => {
      if (!id || id.includes('/') || id.startsWith('.') || !isJsonDataFile(id)) return null
      return `${await resolveBzStorageDir(port, bzDir())}/${id}`
    },
  })
}

const REVIEW_FILES: Array<{ id: string; label: string }> = [
  { id: 'review.json', label: 'bz Review · 复习卡片' },
  { id: 'review-meta.json', label: 'bz Review · 元数据' },
  { id: 'review-fit.json', label: 'bz Review · 拟合参数' },
  { id: 'quiz.json', label: 'bz Review · 题库' },
  { id: 'review-trash.json', label: 'bz Review · 回收站' },
]

/** bz Review：数据目录下已知的 JSON 数据文件 */
export function createReviewAdapter(pluginDir: PluginDirResolver): DataAdapter {
  const adapterId = 'bz-review'
  const reviewDir = (): string => pluginDir(adapterId)
  return new JsonDocAdapter({
    id: adapterId,
    label: 'bz Review 数据',
    listFiles: async (port) => {
      const dir = await resolveReviewStorageDir(port, reviewDir())
      const entries = await listDirectFiles(port, dir)
      const existing = new Set(entries.map((e) => e.name))
      const files: JsonDocFile[] = []
      for (const spec of REVIEW_FILES) {
        if (!existing.has(spec.id)) continue
        files.push({ id: spec.id, path: `${dir}/${spec.id}`, label: spec.label })
      }
      return files
    },
    resolvePath: async (id, port) => {
      if (!REVIEW_FILES.some((spec) => spec.id === id)) return null
      return `${await resolveReviewStorageDir(port, reviewDir())}/${id}`
    },
  })
}

/** bz Home：插件自己的 data.json（设置、副本、面板布局、工作台数据） */
export function createHomeAdapter(pluginDir: PluginDirResolver): DataAdapter {
  const adapterId = 'bz-home'
  const homeDir = (): string => pluginDir(adapterId)
  return new JsonDocAdapter({
    id: adapterId,
    label: 'bz Home 数据',
    listFiles: async (port) => {
      const path = `${homeDir()}/data.json`
      const stat = await port.stat(path).catch(() => null)
      if (!stat) return []
      return [{ id: 'data.json', path, label: 'bz Home · 设置与布局' }]
    },
    resolvePath: async (id) => (id === 'data.json' ? `${homeDir()}/data.json` : null),
  })
}
