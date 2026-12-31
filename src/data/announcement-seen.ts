/* ============================================================
 * 共用已读记录（src/data/announcement-seen.ts，纯核心）
 *
 * 规格 §8.3：同一个库内六个插件共用一份已读记录，文件
 * `<vault.configDir>/bz-announcement-seen.json`，结构 `{ "ids": ["…"] }`，
 * 最多保留最近 50 条（先进先出裁剪）。读失败 / 文件不存在 / JSON 坏 /
 * ids 不是数组 → 当空数组；写失败不拦弹窗。
 *
 * 适配器由平台层注入（app.vault.adapter），本模块不 import obsidian，
 * 便于用内存假 adapter 做纯逻辑单测。
 * ============================================================ */

/** 共用已读文件名（落在 vault.configDir 下） */
export const ANNOUNCEMENT_SEEN_PATH = 'bz-announcement-seen.json'

/** 最多保留最近 50 条 */
const MAX_SEEN_IDS = 50

export interface SeenAdapter {
  exists(path: string): Promise<boolean> | boolean
  read(path: string): Promise<string> | string
  write(path: string, data: string): Promise<void> | void
}

/** 解析已读列表；任何坏输入都返回空数组。 */
export function readSeenIds(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as { ids?: unknown } | null
    if (!parsed || !Array.isArray(parsed.ids)) return []
    return parsed.ids.filter((x): x is string => typeof x === 'string')
  } catch {
    return []
  }
}

/** 去重后追加，裁剪到最近 50 条（丢最前面的）。 */
export function nextSeenIds(ids: readonly string[], id: string): string[] {
  const dedup = ids.filter((x) => x !== id)
  dedup.push(id)
  return dedup.length > MAX_SEEN_IDS ? dedup.slice(dedup.length - MAX_SEEN_IDS) : dedup
}

/** 判已读：共享列表含该 id，或本插件自己的兜底 id 等于该 id。 */
export function isAnnouncementSeen(ids: readonly string[], id: string, fallbackId?: string): boolean {
  return ids.includes(id) || fallbackId === id
}

/** 从适配器读取共享已读列表；不存在 / 读失败 / 坏 JSON 一律当空。 */
export async function readSeenIdsFromAdapter(adapter: SeenAdapter): Promise<string[]> {
  try {
    const exists = await adapter.exists(ANNOUNCEMENT_SEEN_PATH)
    if (!exists) return []
    const raw = await adapter.read(ANNOUNCEMENT_SEEN_PATH)
    return readSeenIds(typeof raw === 'string' ? raw : null)
  } catch {
    return []
  }
}

/**
 * 记已读：去重追加并裁剪到 50 条后写共享文件。
 * 写失败不拦弹窗：返回旧列表（调用方自己的兜底 id 照旧写）。
 */
export async function markAnnouncementSeen(
  adapter: SeenAdapter,
  ids: readonly string[],
  id: string,
): Promise<string[]> {
  const next = nextSeenIds(ids, id)
  try {
    await adapter.write(ANNOUNCEMENT_SEEN_PATH, JSON.stringify({ ids: next }))
  } catch {
    return [...ids]
  }
  return next
}
