/* ============================================================
 * 功能分层（src/license/plan.ts，纯核心）
 *
 * 对照表是「基础版给了什么、高级版多什么」的唯一数据源；UI 不另写一套
 * 功能清单，只按这里的行键渲染。README 的功能表与本表逐行对齐。
 *
 * 单元格口径：
 *   yes  —— 该档包含；
 *   part —— 有但有额度（台数 / 天数 / 个数 / 份数），额度记在 note 里；
 *   no   —— 该档不含（当前没有：基础版已包含全部能力，只在 5 项上有额度）。
 *
 * 免费额度常量集中在这里，同步引擎、UI、授权卡与测试读同一份，避免散落硬编码。
 * 真正拦截在 src/license/quota.ts 与 main.ts（不是只写在表里）。
 * ============================================================ */

export type PlanCell = 'yes' | 'part' | 'no'

export interface PlanRow {
  /** 行键：i18n 文案按 `plan.<key>` 取 */
  key: string
  free: PlanCell
  pro: PlanCell
  /** 受限项的额度说明（兜底展示文案，如「3 台」）；非受限项为空 */
  freeNote?: string
  proNote?: string
}

/** 免费额度：已配对设备 / 历史版本天数 / 回收站天数 / 直连存储个数 / 备份保留份数 */
export const FREE_QUOTA = {
  devices: 3,
  historyDays: 7,
  trashDays: 7,
  storageMax: 1,
  backupKeepFree: 3,
  backupKeepPro: 20,
} as const

export const PLAN_TABLE: readonly PlanRow[] = [
  // —— 同步 ——
  { key: 'lan', free: 'yes', pro: 'yes' },
  { key: 'p2p', free: 'yes', pro: 'yes' },
  { key: 'encryption', free: 'yes', pro: 'yes' },
  { key: 'auto', free: 'yes', pro: 'yes' },
  { key: 'devices', free: 'part', pro: 'yes', freeNote: `${FREE_QUOTA.devices} 台`, proNote: '不限' },
  { key: 'merge', free: 'yes', pro: 'yes' },

  // —— 配对 ——
  { key: 'pairScan', free: 'yes', pro: 'yes' },
  { key: 'pairCode', free: 'yes', pro: 'yes' },
  { key: 'pairNearby', free: 'yes', pro: 'yes' },
  { key: 'pairHub', free: 'yes', pro: 'yes' },
  { key: 'pairAccess', free: 'yes', pro: 'yes' },

  // —— 冲突处理 ——
  { key: 'conflictBlocks', free: 'yes', pro: 'yes' },
  { key: 'conflictSelectAll', free: 'yes', pro: 'yes' },
  { key: 'conflictKeys', free: 'yes', pro: 'yes' },
  { key: 'conflictWhole', free: 'yes', pro: 'yes' },
  { key: 'conflictRecent', free: 'yes', pro: 'yes' },
  { key: 'conflictFields', free: 'yes', pro: 'yes' },

  // —— 版本与恢复 ——
  { key: 'history', free: 'part', pro: 'yes', freeNote: `${FREE_QUOTA.historyDays} 天`, proNote: '不限' },
  { key: 'trash', free: 'part', pro: 'yes', freeNote: `${FREE_QUOTA.trashDays} 天`, proNote: '不限' },
  { key: 'rollback', free: 'yes', pro: 'yes' },
  { key: 'preview', free: 'yes', pro: 'yes' },

  // —— 数据 ——
  { key: 'adapters', free: 'yes', pro: 'yes' },
  {
    key: 'backup',
    free: 'part',
    pro: 'yes',
    freeNote: `手动保留 ${FREE_QUOTA.backupKeepFree} 份`,
    proNote: `同步前自动，轮换 ${FREE_QUOTA.backupKeepPro} 份`,
  },
  { key: 'diagnostics', free: 'yes', pro: 'yes' },
  { key: 'island', free: 'yes', pro: 'yes' },

  // —— 存储与远端 ——
  { key: 'storageDirect', free: 'part', pro: 'yes', freeNote: `${FREE_QUOTA.storageMax} 个`, proNote: '不限' },
  { key: 'storageSpace', free: 'yes', pro: 'yes' },
  { key: 'storageHub', free: 'yes', pro: 'yes' },
  { key: 'storagePrefight', free: 'yes', pro: 'yes' },
  { key: 'storageQuota', free: 'yes', pro: 'yes' },

  // —— 同步范围 ——
  { key: 'scopeExclude', free: 'yes', pro: 'yes' },
  { key: 'scopeMaxFile', free: 'yes', pro: 'yes' },
  { key: 'scopeBz', free: 'yes', pro: 'yes' },
  { key: 'scopeVault', free: 'yes', pro: 'yes' },
  { key: 'scopeReader', free: 'yes', pro: 'yes' },
  { key: 'scopeReview', free: 'yes', pro: 'yes' },
  { key: 'scopeBill', free: 'yes', pro: 'yes' },
  { key: 'scopeHome', free: 'yes', pro: 'yes' },
  { key: 'scopeReload', free: 'yes', pro: 'yes' },

  // —— 界面与授权 ——
  { key: 'uiLang', free: 'yes', pro: 'yes' },
  { key: 'ledger', free: 'yes', pro: 'yes' },
]

export interface PlanGroup {
  key: string
  /** 分组标题 i18n key（解锁对照表与 README 共用同一口径） */
  titleKey: string
  rows: string[]
}

/** 分组顺序即展示顺序；行键必须都能在 PLAN_TABLE 里找到 */
export const PLAN_GROUPS: readonly PlanGroup[] = [
  {
    key: 'sync',
    titleKey: 'unlock.groupSync',
    rows: ['lan', 'p2p', 'encryption', 'auto', 'devices', 'merge'],
  },
  {
    key: 'pair',
    titleKey: 'unlock.groupPair',
    rows: ['pairScan', 'pairCode', 'pairNearby', 'pairHub', 'pairAccess'],
  },
  {
    key: 'conflict',
    titleKey: 'unlock.groupConflict',
    rows: ['conflictBlocks', 'conflictSelectAll', 'conflictKeys', 'conflictWhole', 'conflictRecent', 'conflictFields'],
  },
  {
    key: 'version',
    titleKey: 'unlock.groupVersion',
    rows: ['history', 'trash', 'rollback', 'preview'],
  },
  {
    key: 'data',
    titleKey: 'unlock.groupData',
    rows: ['adapters', 'backup', 'diagnostics', 'island'],
  },
  {
    key: 'storage',
    titleKey: 'unlock.groupStorage',
    rows: ['storageDirect', 'storageSpace', 'storageHub', 'storagePrefight', 'storageQuota'],
  },
  {
    key: 'scope',
    titleKey: 'unlock.groupScope',
    rows: [
      'scopeExclude',
      'scopeMaxFile',
      'scopeBz',
      'scopeVault',
      'scopeReader',
      'scopeReview',
      'scopeBill',
      'scopeHome',
      'scopeReload',
    ],
  },
  {
    key: 'ui',
    titleKey: 'unlock.groupUi',
    rows: ['uiLang', 'ledger'],
  },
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
