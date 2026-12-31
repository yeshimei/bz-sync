/* ============================================================
 * 功能分层（src/license/plan.ts，纯核心）
 *
 * 对照表是「基础版给了什么、高级版多什么」的唯一数据源；UI 不另写一套
 * 功能清单，只按这里的行键渲染。组与行键以契约第 1 节为准。
 *
 * 单元格口径：
 *   yes  —— 该档包含；
 *   part —— 有但有边（额度 / 时长受限），额度记在 note 里；
 *   no   —— 该档不含。
 *
 * 免费额度常量集中在这里，同步引擎、UI、诊断读同一份，避免散落硬编码。
 * ============================================================ */

export type PlanCell = 'yes' | 'part' | 'no'

export interface PlanRow {
  /** 行键：i18n 文案按 `plan.row.<key>.title/desc` 取 */
  key: string
  free: PlanCell
  pro: PlanCell
  /** 受限项的额度说明（展示文案，如「3 台」「7 天」）；非受限项为空 */
  freeNote?: string
  proNote?: string
}

/** 免费额度：设备数 / 历史版本天数与份数 / 回收站天数 / 备份保留份数 */
export const FREE_QUOTA = {
  devices: 3,
  historyDays: 7,
  historyCount: 100,
  trashDays: 7,
  backupKeep: 20,
} as const

export const PLAN_TABLE: readonly PlanRow[] = [
  // —— 同步 ——
  { key: 'lan', free: 'yes', pro: 'yes' },
  { key: 'p2p', free: 'no', pro: 'yes' },
  { key: 'encryption', free: 'yes', pro: 'yes' },
  { key: 'auto', free: 'yes', pro: 'yes' },
  { key: 'devices', free: 'part', pro: 'yes', freeNote: `${FREE_QUOTA.devices} 台`, proNote: '不限' },
  { key: 'merge', free: 'no', pro: 'yes' },

  // —— 版本与恢复 ——
  { key: 'history', free: 'part', pro: 'yes', freeNote: `${FREE_QUOTA.historyDays} 天`, proNote: '自定义' },
  { key: 'trash', free: 'part', pro: 'yes', freeNote: `${FREE_QUOTA.trashDays} 天`, proNote: '自定义' },
  { key: 'rollback', free: 'yes', pro: 'yes' },
  { key: 'preview', free: 'yes', pro: 'yes' },

  // —— 数据 ——
  { key: 'adapters', free: 'yes', pro: 'yes' },
  { key: 'backup', free: 'part', pro: 'yes', freeNote: '手动', proNote: `自动轮换 ${FREE_QUOTA.backupKeep} 份` },
  { key: 'diagnostics', free: 'no', pro: 'yes' },
  { key: 'island', free: 'no', pro: 'yes' },

  // —— 授权 ——
  { key: 'transfer', free: 'yes', pro: 'yes' },
]

export interface PlanGroup {
  key: string
  rows: string[]
}

/** 分组顺序即展示顺序；行键必须都能在 PLAN_TABLE 里找到 */
export const PLAN_GROUPS: readonly PlanGroup[] = [
  { key: 'sync', rows: ['lan', 'p2p', 'encryption', 'auto', 'devices', 'merge'] },
  { key: 'history', rows: ['history', 'trash', 'rollback', 'preview'] },
  { key: 'data', rows: ['adapters', 'backup', 'diagnostics', 'island'] },
  { key: 'license', rows: ['transfer'] },
]

/** 按列合计：只数 yes；part 两边都不算白给也不算全锁 */
export function planTotals(): { free: number; pro: number } {
  return {
    free: PLAN_TABLE.filter((row) => row.free === 'yes').length,
    pro: PLAN_TABLE.filter((row) => row.pro === 'yes').length,
  }
}

/** 某一行是否在免费档包含（yes 或 part） */
export function freeIncludes(key: string): boolean {
  const row = PLAN_TABLE.find((item) => item.key === key)
  return row ? row.free !== 'no' : false
}
