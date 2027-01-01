/* ============================================================
 * bz sync · 冲突展示摘要（src/ui/conflict-summary.ts）
 *
 * 「最近处理」行、冲突记录弹窗共用：一条已解决冲突的标题与结果摘要。
 * ============================================================ */

import { summarizeChoices } from '../core/conflict-blocks'
import type { ConflictRecord } from '../core/types'
import type { TFn } from '../i18n'

/** 冲突条目的展示名：文件用完整路径；记录用记录标题（label），缺省退回 id / 集合 key */
export function conflictDisplayName(c: Pick<ConflictRecord, 'kind' | 'path' | 'label' | 'recordId'>): string {
  if (c.kind === 'record') return c.label || c.recordId || c.path
  return c.path || c.label
}

/** 已解决记录的结果摘要：逐块合并（本地 x 块 · 远端 y 块）/ 保留本地 · n 块 / 保留远端 · n 块 */
export function resolutionSummary(record: Pick<ConflictRecord, 'choices' | 'resolution'>, t: TFn): string {
  const sum = summarizeChoices(record.choices)
  if (sum) {
    if (sum.remote === 0) return t('cb.sumLocalN', { n: sum.total })
    if (sum.local === 0) return t('cb.sumRemoteN', { n: sum.total })
    return t('cb.sumMixed', { l: sum.local, r: sum.remote })
  }
  switch (record.resolution) {
    case 'local':
      return t('cb.sumLocal')
    case 'remote':
      return t('cb.sumRemote')
    case 'custom':
      return t('cb.sumCustom')
    default:
      return t('cb.sumMerge')
  }
}
