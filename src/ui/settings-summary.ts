/* ============================================================
 * 设置折叠组元信息与当前值摘要（src/ui/settings-summary.ts）
 *
 * 折叠组收起时必须一眼看到当前真实值；计数为各组内设置项数量，
 * 页面构建后也会按真实 DOM 行数回填一次保证零偏差。
 * ============================================================ */

import type { Settings } from '../core/types'
import { t as globalT, type TFn } from '../i18n'

export type SettingsGroupId =
  | 'licGrp'
  | 'localGrp'
  | 'scopeGrp'
  | 'storageGrp'
  | 'hubGrp'
  | 'conflictGrp'
  | 'uiGrp'
  | 'dataGrp'
  | 'keyGrp'
  | 'advGrp'

export const GROUP_ORDER: readonly SettingsGroupId[] = [
  'licGrp',
  'localGrp',
  'scopeGrp',
  'storageGrp',
  'hubGrp',
  'conflictGrp',
  'uiGrp',
  'dataGrp',
  'keyGrp',
  'advGrp',
]

export interface GroupSummaryItem {
  id: SettingsGroupId
  icon: string
  title: string
  summary: string
  count: number
}

export interface SettingsSummaryMeta {
  storagesCount: number
  hubConfigured: boolean
  hubConnected: boolean
  versionCount: number
  patronLabel: string | null
  uiLangLabel: string
  isMobile: boolean
  hasUpdate: boolean
}

export function buildSettingsSummaries(
  s: Settings,
  meta: SettingsSummaryMeta,
  t: TFn = globalT,
): GroupSummaryItem[] {
  const mins = Math.max(1, Math.round(s.syncIntervalSec / 60))
  const intervalText =
    s.syncIntervalSec < 60
      ? t('gsum.secInterval', { n: s.syncIntervalSec })
      : t('gsum.minInterval', { n: mins })
  const syncText = s.autoSync ? t('gsum.autoEvery', { interval: intervalText }) : t('gsum.manualSync')
  const items: GroupSummaryItem[] = [
    {
      id: 'licGrp',
      icon: 'key',
      title: t('lic.grp'),
      summary: t('lic.base'),
      count: 3,
    },
    {
      id: 'localGrp',
      icon: 'laptop',
      title: t('gsum.localTitle'),
      summary: t('gsum.localSummary', {
        device: s.deviceName || t('gsum.defaultDevice'),
        sync: syncText,
      }),
      count: 5,
    },
    {
      id: 'scopeGrp',
      icon: 'folder',
      title: t('settings.scope'),
      summary: t('gsum.scopeSummary', {
        ex: s.excludeFolders.length,
        mb: s.maxFileMB,
        root: s.dataRoot || 'bz-sync',
      }),
      count: 4,
    },
    {
      id: 'storageGrp',
      icon: 'cloud',
      title: t('gsum.storageTitle'),
      summary:
        meta.storagesCount > 0
          ? t('gsum.storageSummaryConfigured', { n: meta.storagesCount })
          : t('gsum.storageSummaryEmpty'),
      count: Math.max(3, meta.storagesCount + 3),
    },
    {
      id: 'hubGrp',
      icon: 'server',
      title: t('gsum.hubTitle'),
      summary: meta.hubConnected
        ? t('gsum.hubSummaryConnected', { lan: s.serverEnabled ? t('gsum.on') : t('gsum.off') })
        : meta.hubConfigured
          ? t('gsum.hubSummaryConfigured', { lan: s.serverEnabled ? t('gsum.on') : t('gsum.off') })
          : t('gsum.hubSummaryNone', { lan: s.serverEnabled ? t('gsum.on') : t('gsum.off') }),
      count: meta.isMobile ? 8 : 12,
    },
    {
      id: 'conflictGrp',
      icon: 'history',
      title: t('gsum.conflictTitle'),
      summary: t('gsum.conflictSummary', {
        days: s.versionRetentionDays,
        count: s.versionRetentionCount,
        pct: s.deleteGuardPercent,
      }),
      count: 6,
    },
    {
      id: 'uiGrp',
      icon: 'message-square',
      title: t('gsum.uiTitle'),
      summary: t('gsum.uiSummary', {
        lang: meta.uiLangLabel,
        notify: s.notifyOnConflict ? t('gsum.notifyOn') : t('gsum.notifyOff'),
      }),
      count: 4,
    },
    {
      id: 'dataGrp',
      icon: 'database',
      title: t('gsum.dataTitle'),
      summary: t('gsum.dataSummary', {
        auto: s.backupAuto ? t('gsum.on') : t('gsum.off'),
        keep: s.backupKeep,
      }),
      count: 7,
    },
    {
      id: 'keyGrp',
      icon: 'zap',
      title: t('gsum.keyTitle'),
      summary: t('gsum.keySummary'),
      count: 3,
    },
    {
      id: 'advGrp',
      icon: 'shield',
      title: t('gsum.advTitle'),
      summary: t('gsum.advSummary'),
      count: 1,
    },
  ]
  return meta.isMobile ? items.filter((item) => item.id !== 'keyGrp') : items
}
