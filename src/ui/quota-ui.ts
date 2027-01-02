/* ============================================================
 * UI 侧读配额的小工具（src/ui/quota-ui.ts）
 *
 * 设置页 / 备份弹窗 / 添加设备弹窗统一从这里拿当前档位与生效额度，
 * 口径与 main.ts 的 quota() 完全一致（同一个 quotaFor）。
 * ============================================================ */
import type { SyncHost } from './host'
import { quotaFor, type QuotaLimits } from '../license/quota'

/** 当前授权是否高级版（pro / patron）；测试替身缺 getLicenseState 时按基础版处理 */
export function isHostPro(host: SyncHost): boolean {
  const snap = typeof host.getLicenseState === 'function' ? host.getLicenseState() : null
  const tier = snap?.tier
  return tier === 'pro' || tier === 'patron'
}

/** 当前生效配额（基础版 3 台 / 7 天 / 1 存储 / 备份 3 份；高级版不限） */
export function hostQuota(host: SyncHost): QuotaLimits {
  return quotaFor(isHostPro(host), host.settings)
}
