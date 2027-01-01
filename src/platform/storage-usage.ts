/**
 * 直连存储占用统计（条目 9）：配额/用量只按全网 manifest 汇总 sizes，不再逐个 HEAD/GET blob。
 * - 文件字节取 `files[].size`（明文，非删除墓碑）；记录条数计入计数，但记录明文大小不进 manifest（保持清单形状不变）。
 * - fail-closed：配置了配额但拿不到可靠 manifest 汇总时，拒绝/停止写入，而不是放行超额。
 * 纯函数、无 IO、不写日志。
 */
import type { Manifest } from '../core/types'

export interface ManifestUsage {
  /** 清单内文件明文字节之和（不含墓碑） */
  plaintextBytes: number
  fileCount: number
  recordCount: number
}

/** 汇总单份 manifest 的文件字节与计数。坏字段（缺 size/非数）按 0 计，不计入文件数。 */
export function summarizeManifest(manifest: Manifest | undefined): ManifestUsage {
  const usage: ManifestUsage = { plaintextBytes: 0, fileCount: 0, recordCount: 0 }
  if (!manifest || typeof manifest !== 'object') return usage
  for (const meta of Object.values(manifest.files ?? {})) {
    if (!meta || meta.deleted) continue
    usage.fileCount += 1
    usage.plaintextBytes += typeof meta.size === 'number' && meta.size > 0 ? Math.floor(meta.size) : 0
  }
  for (const bucket of Object.values(manifest.data ?? {})) {
    if (bucket && typeof bucket === 'object') usage.recordCount += Object.keys(bucket).length
  }
  return usage
}

export interface DeviceUsageInput {
  manifest: Manifest
}

/** 汇总多台设备清单；任一台清单损坏/缺失由上层在 listing 里剔除，这里只汇总给到的。 */
export function summarizeDevices(devices: DeviceUsageInput[]): ManifestUsage & { deviceCount: number } {
  const total: ManifestUsage = { plaintextBytes: 0, fileCount: 0, recordCount: 0 }
  for (const device of devices ?? []) {
    const part = summarizeManifest(device.manifest)
    total.plaintextBytes += part.plaintextBytes
    total.fileCount += part.fileCount
    total.recordCount += part.recordCount
  }
  return { ...total, deviceCount: (devices ?? []).length }
}

export type QuotaBlockReason = 'quota-exceeded' | 'usage-unavailable'

export interface QuotaDecision {
  ok: boolean
  reason?: QuotaBlockReason
  usedBytes?: number
  limitBytes?: number
  pendingBytes?: number
}

export interface QuotaCheckInput {
  /** 已用字节；`undefined` = manifest 汇总不可靠/不可用（fail-closed 关键信号） */
  usedBytes: number | undefined
  /** 本轮待上传字节（本地有、云端清单未引用、本机也没传过的部分） */
  pendingBytes: number
  /** 配额字节上限；`undefined`/非正数 = 不设限 */
  quotaBytes: number | undefined
  /** 保护线比例（默认 0.9，给后续编辑留余量）；未配置配额时忽略 */
  guardRatio?: number
}

/**
 * fail-closed 配额判定：
 * - 未配置配额 → 放行。
 * - 配置了配额但 `usedBytes` 不可用（undefined）→ 拦截（usage-unavailable），不放行超额写入。
 * - `usedBytes + pendingBytes > 配额 × 保护线` → 拦截（quota-exceeded）。
 */
export function checkQuotaFailClosed(input: QuotaCheckInput): QuotaDecision {
  const quotaBytes =
    typeof input.quotaBytes === 'number' && Number.isFinite(input.quotaBytes) && input.quotaBytes > 0
      ? Math.floor(input.quotaBytes)
      : undefined
  if (quotaBytes === undefined) return { ok: true }
  const pending = Math.max(0, Math.floor(input.pendingBytes || 0))
  if (input.usedBytes === undefined || !Number.isFinite(input.usedBytes)) {
    return { ok: false, reason: 'usage-unavailable', limitBytes: quotaBytes, pendingBytes: pending }
  }
  const used = Math.max(0, Math.floor(input.usedBytes))
  const ratio = typeof input.guardRatio === 'number' && input.guardRatio > 0 && input.guardRatio <= 1 ? input.guardRatio : 0.9
  const budget = Math.floor(quotaBytes * ratio)
  if (used + pending > budget) {
    return { ok: false, reason: 'quota-exceeded', usedBytes: used, limitBytes: quotaBytes, pendingBytes: pending }
  }
  return { ok: true, usedBytes: used, limitBytes: quotaBytes, pendingBytes: pending }
}
