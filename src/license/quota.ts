/* ============================================================
 * 配额解析（src/license/quota.ts，纯核心）
 *
 * 把「当前档位 + 用户设置」折算成引擎 / 设置页 / 备份共用的生效额度：
 *   基础版：已配对设备 3 台、历史版本 7 天、回收站 7 天、直连存储 1 个、
 *           备份保留 3 份、同步前自动备份不可用；
 *   高级版：设备 / 历史版本 / 回收站 / 直连存储不限，备份保留份数按设置
 *           （默认 20），同步前自动备份按设置 backupAuto（默认开）。
 *
 * 这里是唯一折算口径：main.ts 在加设备、存存储、保留清理、备份与引擎
 * 有效设置里都调用它（不是只写在对照表里）。
 * ============================================================ */
import type { Settings } from '../core/types'
import { FREE_QUOTA } from './plan'

export interface QuotaLimits {
  paid: boolean
  /** 已配对设备上限（null = 不限） */
  pairedDevices: number | null
  /** 历史版本保留天数（0 = 不按天数淘汰） */
  historyDays: number
  /** 回收站保留天数（0 = 不按天数淘汰） */
  trashDays: number
  /** 直连存储个数上限（null = 不限） */
  storageMax: number | null
  /** 整库备份保留份数 */
  backupKeep: number
  /** 同步前自动备份是否生效 */
  autoBackup: boolean
}

type QuotaSettingsInput = Pick<Settings, 'versionRetentionDays' | 'trashRetentionDays' | 'backupKeep' | 'backupAuto'>

function positiveOr(value: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** 基础版按天保留：用户设得更短（或未设 / 0=不限）时取更短者，但绝不放过上限 */
function capDays(configured: number, max: number): number {
  const wanted = typeof configured === 'number' && Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : max
  return Math.max(1, Math.min(wanted, max))
}

export function quotaFor(paid: boolean, settings: QuotaSettingsInput): QuotaLimits {
  if (paid) {
    return {
      paid: true,
      pairedDevices: null,
      historyDays: 0,
      trashDays: 0,
      storageMax: null,
      backupKeep: Math.min(FREE_QUOTA.backupKeepPro, positiveOr(settings.backupKeep, FREE_QUOTA.backupKeepPro)),
      autoBackup: settings.backupAuto !== false,
    }
  }
  return {
    paid: false,
    pairedDevices: FREE_QUOTA.devices,
    historyDays: capDays(settings.versionRetentionDays, FREE_QUOTA.historyDays),
    trashDays: capDays(settings.trashRetentionDays, FREE_QUOTA.trashDays),
    storageMax: FREE_QUOTA.storageMax,
    backupKeep: Math.min(FREE_QUOTA.backupKeepFree, positiveOr(settings.backupKeep, FREE_QUOTA.backupKeepFree)),
    autoBackup: false,
  }
}

/** 还能不能再加一台已配对设备（已在列表里的设备重配/更新不受限） */
export function canAddPairedDevice(paid: boolean, existingIds: readonly string[], deviceId: string): boolean {
  if (existingIds.includes(deviceId)) return true
  if (paid) return true
  return existingIds.length < FREE_QUOTA.devices
}

/** 还能不能再加一个直连存储（已存在的 id 是编辑，不受限） */
export function canAddStorage(paid: boolean, existingIds: readonly string[], storageId?: string): boolean {
  if (storageId && existingIds.includes(storageId)) return true
  if (paid) return true
  return existingIds.length < FREE_QUOTA.storageMax
}
