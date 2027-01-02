/**
 * 旧版 `.store` → 库内数据根的一次性迁移。
 *
 * 0.1.0 之前同步状态、历史版本、冲突暂存、回收站、台账全藏在
 * `.obsidian/plugins/bz-sync/.store`：同步工具经常跳过配置目录，手机端看不见
 * `.obsidian`，重装插件还可能连目录一起清掉。现在统一放库内数据根，旧数据搬一次。
 *
 * 搬运顺序是硬要求：逐份「复制 → 读回逐字节校验 → 全部通过后才删旧」。
 * 中途任何一份校验不过就中断，旧目录原样保留；已写过去的部分下次启动重试覆盖，
 * 不会留下半套数据。完成后在容器里落标记，旧目录被同步工具复活时也不会再盖回来。
 */
import { bytesEqual, utf8Encode } from '../core/bytes'
import { atomicWriteFile } from './atomic-file'
import type { FilePort } from './file-port'
import type { TranslateFn } from '../i18n/strings'
import {
  LAYOUT_MARKER,
  legacyStoreDirOf,
  listFilesUnder,
  rootOf,
} from './data-root'

export interface StoreMigrationResult {
  /** 实际搬过去并校验通过的文件数 */
  moved: number
  /** 已有迁移标记，本次未搬 */
  alreadyMigrated: boolean
  /** 没探测到旧目录（新安装 / 之前已搬干净） */
  missingLegacy: boolean
}

function normalizeRel(legacyDir: string, fullPath: string): string {
  const base = legacyDir.replace(/\/+$/, '')
  const rel = fullPath.slice(base.length).replace(/^\/+/, '')
  if (rel === '' || rel.split('/').includes('..')) return ''
  return rel
}

/**
 * 把旧 `.store` 整树拷进数据根。调用方应先探过旧目录在；这里不再重复探。
 *
 * @returns 搬过去的文件数
 */
export async function copyLegacyStore(
  port: FilePort,
  legacyDir: string,
  dataRoot: string,
  log: (message: string) => void = () => undefined,
  translate?: TranslateFn,
): Promise<number> {
  const root = rootOf(dataRoot)
  const entries = await listFilesUnder(port, legacyDir)
  let moved = 0

  for (const entry of entries) {
    const rel = normalizeRel(legacyDir, entry.path)
    if (rel === '') continue
    const target = `${root}/${rel}`
    const source = await port.read(entry.path)
    await port.write(target, source)
    // 读回逐字节比对：只比长度会漏掉同长度的损坏（目标写了别的东西）
    const copied = await port.read(target)
    if (copied.length !== source.length || !bytesEqual(source, copied)) {
      throw new Error(
        translate?.('migrate.err.verify', { rel }) ??
          `迁移校验失败：${rel} 复制后内容不一致，旧数据已保留`,
      )
    }
    moved += 1
  }

  // 全部校验通过后才清旧；单份删不掉不阻断本轮（完成标记会挡住下一次重复搬运）
  for (const entry of entries) {
    try {
      await port.remove(entry.path)
    } catch (error) {
      log(
        translate?.('migrate.log.cleanupFailed', {
          path: entry.path,
          reason: error instanceof Error ? error.message : String(error),
        }) ??
          `旧文件清理失败（保留待重试）：${entry.path}（${error instanceof Error ? error.message : String(error)}）`,
      )
    }
  }
  return moved
}

/** 迁移完成标记：写在数据根里，下次启动直接跳过 */
async function writeMigrationMarker(port: FilePort, root: string, now: number): Promise<void> {
  await atomicWriteFile(port, `${root}/${LAYOUT_MARKER}`, utf8Encode(String(now)))
}

async function hasMigrationMarker(port: FilePort, root: string): Promise<boolean> {
  try {
    return await port.exists(`${root}/${LAYOUT_MARKER}`)
  } catch {
    return false
  }
}

/**
 * 启动期迁移：有标记或没有旧目录就跳过；否则拷旧 `.store` 进数据根。
 * 幂等、可重试；任何 IO 失败都向上抛，由调用方记日志，旧数据不丢。
 */
export async function migrateLegacyStore(
  port: FilePort,
  legacyDir: string,
  dataRoot: string,
  now: number = Date.now(),
  log: (message: string) => void = () => undefined,
  translate?: TranslateFn,
): Promise<StoreMigrationResult> {
  const root = rootOf(dataRoot)
  if (await hasMigrationMarker(port, root)) {
    return { moved: 0, alreadyMigrated: true, missingLegacy: false }
  }
  // 内存端口/测试端口没有「目录条目」这个概念：按目录下是否还有文件判定旧目录在不在
  const legacyEntries = await listFilesUnder(port, legacyDir)
  if (legacyEntries.length === 0) return { moved: 0, alreadyMigrated: false, missingLegacy: true }

  const moved = await copyLegacyStore(port, legacyDir, root, log, translate)
  await writeMigrationMarker(port, root, now)
  return { moved, alreadyMigrated: false, missingLegacy: false }
}

/** 按插件配置目录拼旧 `.store` 路径并执行迁移（main 启动期调用） */
export async function migrateLegacyStoreIfNeeded(
  port: FilePort,
  configDir: string,
  dataRoot: string,
  now: number = Date.now(),
  log: (message: string) => void = () => undefined,
  translate?: TranslateFn,
): Promise<StoreMigrationResult> {
  return migrateLegacyStore(port, legacyStoreDirOf(configDir), dataRoot, now, log, translate)
}
