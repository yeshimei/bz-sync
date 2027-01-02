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
import type { TranslateFn } from '../../i18n/strings'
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

const BZ_FILE_LABELS: Record<string, { key: string; zh: string }> = {
  'memo.json': { key: 'adapter.bz.memo', zh: '备忘录' },
  'belongings.json': { key: 'adapter.bz.belongings', zh: '归物本' },
  'clipbook.json': { key: 'adapter.bz.clipbookSide', zh: '剪藏本侧写' },
  'news.json': { key: 'adapter.bz.news', zh: '剪藏本' },
  'pomodoro.json': { key: 'adapter.bz.pomodoro', zh: '番茄钟' },
  'smartcat.json': { key: 'adapter.bz.smartcat', zh: '小橘' },
  'smartcat-memory.json': { key: 'adapter.bz.smartcatMemory', zh: '小橘记忆流' },
  'smartcat-behavior.json': { key: 'adapter.bz.smartcatBehavior', zh: '小橘行为流' },
  'lock-stats.json': { key: 'adapter.bz.lockStats', zh: '锁屏统计' },
  'knowledge.json': { key: 'adapter.bz.knowledge', zh: '知识盒' },
  'secondbrain.json': { key: 'adapter.bz.secondBrain', zh: '第二大脑' },
  'favorites.json': { key: 'adapter.bz.favorites', zh: '收藏夹' },
  'people.json': { key: 'adapter.bz.people', zh: '人物' },
  'people-preview.json': { key: 'adapter.bz.peoplePreview', zh: '人物预览' },
  'people-jobs.json': { key: 'adapter.bz.peopleJobs', zh: '人物任务' },
  'diary.json': { key: 'adapter.bz.diary', zh: '日记索引' },
  'password-vault.json': { key: 'adapter.bz.passwordVault', zh: '密码本' },
  'password.json': { key: 'adapter.bz.password', zh: '密码本' },
  'workbench.json': { key: 'adapter.bz.workbench', zh: '工作台' },
  'settings.json': { key: 'adapter.bz.settings', zh: '设置备份' },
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
export function createBzAdapter(pluginDir: PluginDirResolver, translate?: TranslateFn): DataAdapter {
  const adapterId = 'bz'
  const label = translate?.('adapter.bz.base') ?? 'bz 数据'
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
          label: nice ? `bz · ${translate?.(nice.key) ?? nice.zh}` : `${label} · ${entry.name}`,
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

const REVIEW_FILES: Array<{ id: string; key: string; zh: string }> = [
  { id: 'review.json', key: 'adapter.review.review', zh: 'bz Review · 复习卡片' },
  { id: 'review-meta.json', key: 'adapter.review.meta', zh: 'bz Review · 元数据' },
  { id: 'review-fit.json', key: 'adapter.review.fit', zh: 'bz Review · 拟合参数' },
  { id: 'quiz.json', key: 'adapter.review.quiz', zh: 'bz Review · 题库' },
  { id: 'review-trash.json', key: 'adapter.review.trash', zh: 'bz Review · 回收站' },
]

/** bz Review：数据目录下已知的 JSON 数据文件 */
export function createReviewAdapter(pluginDir: PluginDirResolver, translate?: TranslateFn): DataAdapter {
  const adapterId = 'bz-review'
  const reviewDir = (): string => pluginDir(adapterId)
  return new JsonDocAdapter({
    id: adapterId,
    label: translate?.('adapter.review.base') ?? 'bz Review 数据',
    listFiles: async (port) => {
      const dir = await resolveReviewStorageDir(port, reviewDir())
      const entries = await listDirectFiles(port, dir)
      const existing = new Set(entries.map((e) => e.name))
      const files: JsonDocFile[] = []
      for (const spec of REVIEW_FILES) {
        if (!existing.has(spec.id)) continue
        files.push({ id: spec.id, path: `${dir}/${spec.id}`, label: translate?.(spec.key) ?? spec.zh })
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
export function createHomeAdapter(pluginDir: PluginDirResolver, translate?: TranslateFn): DataAdapter {
  const adapterId = 'bz-home'
  const homeDir = (): string => pluginDir(adapterId)
  return new JsonDocAdapter({
    id: adapterId,
    label: translate?.('adapter.home.base') ?? 'bz Home 数据',
    listFiles: async (port) => {
      const path = `${homeDir()}/data.json`
      const stat = await port.stat(path).catch(() => null)
      if (!stat) return []
      return [{ id: 'data.json', path, label: translate?.('adapter.home.file') ?? 'bz Home · 设置与布局' }]
    },
    resolvePath: async (id) => (id === 'data.json' ? `${homeDir()}/data.json` : null),
  })
}
