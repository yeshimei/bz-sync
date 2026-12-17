/**
 * 每设备失败退避：纯函数，不读时钟、不排定时器。
 * 基数 5s → 10s → 20s → … 封顶 5min，每次带 ±20% 抖动。
 */
import type { DiagnosisCode } from './diagnosis'

export const RETRY_BASE_MS = 5_000
export const RETRY_MAX_MS = 300_000
export const RETRY_JITTER = 0.2

/** 第 failures 次连续失败后的等待毫秒数；random 取 [0,1)，默认 Math.random。 */
export function backoffDelay(failures: number, random: () => number = Math.random): number {
  const count = Number.isFinite(failures) ? Math.max(1, Math.floor(failures)) : 1
  const base = Math.min(RETRY_BASE_MS * 2 ** Math.min(count - 1, 30), RETRY_MAX_MS)
  const roll = random()
  const ratio = Number.isFinite(roll) ? Math.min(1, Math.max(0, roll)) : 0.5
  const value = Math.round(base * (1 - RETRY_JITTER + ratio * RETRY_JITTER * 2))
  return Math.min(RETRY_MAX_MS, Math.max(1, value))
}

/** 这些错误重试也不会自己好：停止自动重试，直到用户处理或设置变化。 */
export function isUnrecoverableCode(code: DiagnosisCode | string | undefined): boolean {
  return (
    code === 'unauthorized' ||
    code === 'encryption-failed' ||
    code === 'protocol-mismatch' ||
    code === 'device-mismatch'
  )
}
