/* ============================================================
 * 「冲突」页（src/ui/pages/conflicts.ts）
 *
 * 宽壳 / 窄壳 / 移动端共用同一页「冲突块工作台」（conflict-workbench）：
 * 每个冲突拆成独立冲突块、每块二选一（本地 / 远端），一页批量处理；
 * 已处理记录完整保留两份版本，可在「最近处理」里查看与撤回。
 * ============================================================ */

import type { ConflictRecord } from '../../core/types'
import type { PageCtx, PageHandle } from '../contract'
import { mountConflictWorkbench } from '../conflict-workbench'

export function conflictReasonText(c: ConflictRecord, t: PageCtx['t']): string {
  return t(`ui2.reason.${c.reason}`)
}

export function mountConflictsPage(ctx: PageCtx, root: HTMLElement, _options?: { selectedPath?: string | null }): PageHandle {
  return mountConflictWorkbench(ctx, root)
}
