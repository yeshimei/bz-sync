/**
 * 数据容器搬迁（platform/data-root-move.ts）。
 *
 * 设置里改数据根不是改一个字符串就完了——指针指过去而旧数据没跟着过去，用户
 * 看到的就是「换完目录历史版本全没了」。顺序固定：先出清单 → 目标必须空（或只剩
 * 上次中断留下的半份副本）→ 复制 → 逐份读回校验 → 全部通过才删旧。
 * 中途任何一步失败，旧目录都原样留着；指针落盘失败再回滚，新旧两份都保留。
 *
 * 只走 FilePort 最小接口，方便用内存盘跑测试；不 import obsidian。
 */
import { bytesEqual } from '../core/bytes'
import { listFilesUnder, rootOf } from './data-root'
import type { FileEntry, FilePort } from './file-port'
import type { TranslateFn } from '../i18n/strings'

export interface MoveStep {
  from: string
  to: string
}

export interface RootMovePlan {
  ok: boolean
  reason?: string
  moves: MoveStep[]
}

function cleanPath(raw: string): string {
  const normalized = String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim()
  // 层级段会让目标落到预期目录之外（../outside）；返回空串让上层拒绝
  if (normalized.split('/').some((part) => part === '..' || part === '')) return ''
  return normalized
}

function dirname(path: string): string {
  const index = path.lastIndexOf('/')
  return index < 0 ? '' : path.slice(0, index)
}

/** 旧根下的文件一对一映射到新根；父子/同目录/库根一律拒绝 */
export function planRootMove(
  paths: string[],
  fromRaw: string,
  toRaw: string,
  translate?: TranslateFn,
): RootMovePlan {
  const from = cleanPath(fromRaw)
  const to = cleanPath(toRaw)
  const fail = (reason: string): RootMovePlan => ({ ok: false, reason, moves: [] })
  if (from === '' || from === '/') return fail(translate?.('root.err.fromRoot') ?? '不能从库根目录迁移')
  if (to === '' || to === '/') return fail(translate?.('root.err.toRoot') ?? '目标不能是库根目录')
  if (from === to) return fail(translate?.('root.err.same') ?? '新目录和当前目录相同')
  if (to.startsWith(`${from}/`) || from.startsWith(`${to}/`)) {
    return fail(translate?.('root.err.nested') ?? '不能迁到当前目录的上级或下级文件夹')
  }
  const moves: MoveStep[] = []
  const seen = new Set<string>()
  for (const raw of paths) {
    const path = cleanPath(raw)
    if (!path.startsWith(`${from}/`)) continue
    const target = `${to}/${path.slice(from.length + 1)}`
    if (seen.has(target)) {
      return fail(translate?.('root.err.dupTarget', { target }) ?? `目标路径重复：${target}`)
    }
    seen.add(target)
    moves.push({ from: path, to: target })
  }
  return { ok: true, moves }
}

/**
 * 目标目录现状分类：
 * - `empty`：没有文件，直接迁；
 * - `residual`：现有文件全是本次计划目标——上次迁移被硬杀留下的半份副本，可清掉重试；
 * - `foreign`：混进计划外文件，是用户自己的数据，不许清，直接拒绝。
 */
export type ResidualKind = 'empty' | 'residual' | 'foreign'

export function classifyResidual(
  existing: readonly string[],
  plannedTargets: readonly string[],
): ResidualKind {
  if (existing.length === 0) return 'empty'
  const planned = new Set(plannedTargets)
  return existing.every((path) => planned.has(path)) ? 'residual' : 'foreign'
}

async function tree(port: FilePort, root: string): Promise<FileEntry[]> {
  const normalized = root.replace(/\/+$/, '')
  if (normalized === '') return []
  return listFilesUnder(port, normalized)
}

async function removeTree(port: FilePort, root: string): Promise<void> {
  const entries = await tree(port, root)
  for (const entry of entries) {
    try {
      await port.remove(entry.path)
    } catch {
      /* 清理失败只影响残留，不改变迁移结果 */
    }
  }
}

export interface RootMoveResult {
  ok: boolean
  moved: number
  message: string
}

interface PreparedMove {
  from: string
  to: string
  moves: MoveStep[]
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : '未知错误'
}

function failed(message: string): RootMoveResult {
  return { ok: false, moved: 0, message }
}

/** 校验目标为空、算出清单；这些检查全部在备份与复制之前 */
async function prepareMove(
  port: FilePort,
  fromRaw: string,
  toRaw: string,
  translate?: TranslateFn,
): Promise<{ plan: PreparedMove } | { failure: RootMoveResult }> {
  const from = cleanPath(fromRaw)
  const to = cleanPath(toRaw)
  try {
    const planned = planRootMove(
      (await tree(port, from)).map((entry) => entry.path),
      from,
      to,
      translate,
    )
    if (!planned.ok) return { failure: failed(planned.reason || translate?.('root.err.invalid') || '目录不合法') }

    const existing = (await tree(port, to)).map((entry) => entry.path)
    const kind = classifyResidual(
      existing,
      planned.moves.map((move) => move.to),
    )
    if (kind === 'foreign') {
      return { failure: failed(translate?.('root.err.foreign', { to }) ?? `「${to}」里已有不属于本插件的文件，请换个空目录`) }
    }
    // 上次中断留下的半份副本：清掉再重试，不能因为「目标非空」把唯一迁移路径堵死
    if (kind === 'residual') await removeTree(port, to)

    return { plan: { from, to, moves: planned.moves } }
  } catch (error) {
    return { failure: failed(translate?.('root.err.readFailed', { reason: reasonOf(error) }) ?? `读目录失败：${reasonOf(error)}`) }
  }
}

/** 复制并逐字节校验；失败时清掉半份副本，旧目录不动 */
async function copyMove(
  port: FilePort,
  plan: PreparedMove,
  progress: (text: string) => void,
  translate?: TranslateFn,
): Promise<RootMoveResult> {
  if (plan.moves.length === 0) {
    return { ok: true, moved: 0, message: translate?.('root.err.emptySwitched') ?? '旧目录是空的，已切换' }
  }

  try {
    for (const [index, step] of plan.moves.entries()) {
      progress(
        translate?.('root.progress.moving', { index: index + 1, total: plan.moves.length }) ??
          `正在搬 ${index + 1}/${plan.moves.length}`,
      )
      const parent = dirname(step.to)
      if (parent !== '') await port.mkdir(parent)
      const source = await port.read(step.from)
      await port.write(step.to, source)
      const copied = await port.read(step.to)
      if (copied.length !== source.length || !bytesEqual(source, copied)) {
        throw new Error(translate?.('root.err.copyMismatch', { from: step.from }) ?? `${step.from} 复制后内容不一致`)
      }
    }
    return {
      ok: true,
      moved: plan.moves.length,
      message: translate?.('root.ok.moved', { count: plan.moves.length }) ?? `已迁移 ${plan.moves.length} 个文件`,
    }
  } catch (error) {
    await removeTree(port, plan.to)
    return failed(translate?.('root.err.moveFailed', { reason: reasonOf(error) }) ?? `迁移失败：${reasonOf(error)}，数据仍在原目录`)
  }
}

/**
 * 执行搬迁：返回 ok 时旧目录已清、指针可以由调用方切换；失败时旧目录还在。
 * progress 用来把「正在搬 3/20」这类进度回给界面。
 */
export async function moveRoot(
  port: FilePort,
  fromRaw: string,
  toRaw: string,
  progress: (text: string) => void = () => undefined,
  translate?: TranslateFn,
): Promise<RootMoveResult> {
  const prepared = await prepareMove(port, fromRaw, toRaw, translate)
  if ('failure' in prepared) return prepared.failure

  const copied = await copyMove(port, prepared.plan, progress, translate)
  if (!copied.ok) return copied

  await removeTree(port, prepared.plan.from)
  return copied
}

export interface RootMoveHooks {
  /** 迁移前留底；抛错则中止，旧数据不动 */
  backup?: () => Promise<void>
  /** 指针落盘（写 data.json / settings）；抛错由调用方回滚 */
  persist: () => Promise<void>
  /** persist 失败后把内存里的指针改回去 */
  rollback?: () => void
  /** 指针落盘后、删旧目录前执行（重建索引等） */
  afterPersist?: () => Promise<void> | void
}

/**
 * 带指针切换的整库搬迁：复制 + 校验 + 落盘指针 + 删旧。
 *
 * 顺序是硬要求：旧目录只在指针落盘成功后才删。落盘失败时回滚内存指针，
 * 新旧两份数据都保留——绝不能出现「旧目录已删、盘上指针还是旧的」。
 */
export async function relocateRoot(
  port: FilePort,
  fromRaw: string,
  toRaw: string,
  hooks: RootMoveHooks,
  progress: (text: string) => void = () => undefined,
  translate?: TranslateFn,
): Promise<RootMoveResult> {
  const prepared = await prepareMove(port, fromRaw, toRaw, translate)
  if ('failure' in prepared) return prepared.failure
  const plan = prepared.plan

  if (hooks.backup !== undefined) {
    try {
      await hooks.backup()
    } catch (error) {
      return failed(
        translate?.('root.err.backupFailed', { reason: reasonOf(error) }) ??
          `迁移前备份失败：${reasonOf(error)}，数据仍在原目录`,
      )
    }
  }

  const copied = await copyMove(port, plan, progress, translate)
  if (!copied.ok) return copied

  try {
    await hooks.persist()
  } catch (error) {
    hooks.rollback?.()
    return failed(
      translate?.('root.err.switchFailed', { reason: reasonOf(error) }) ??
        `切换数据目录失败：${reasonOf(error)}；已回滚设置，新旧两份数据都保留`,
    )
  }

  let warning = ''
  try {
    await hooks.afterPersist?.()
  } catch (error) {
    warning =
      translate?.('root.warn.finish', { reason: reasonOf(error) }) ??
      `；但收尾失败：${reasonOf(error)}（旧目录已保留）`
  }

  if (warning === '') await removeTree(port, plan.from)
  return {
    ok: true,
    moved: copied.moved,
    message:
      copied.moved === 0
        ? (translate?.('root.err.emptySwitched') ?? '旧目录是空的，已切换')
        : (translate?.('root.ok.movedWithWarning', { count: plan.moves.length, warning }) ??
            `已迁移 ${plan.moves.length} 个文件${warning}`),
  }
}

/** 供上层把设置里的原始数据根收敛成库内相对路径（空值回默认容器） */
export function resolveDataRoot(raw: string): string {
  return rootOf(raw)
}
