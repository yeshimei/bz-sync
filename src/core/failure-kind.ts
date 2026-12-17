/** N1：区分连接/认证类失败、锁忙与数据面/本机写盘失败；只有连接/认证类写设备 lastFailure。 */
import { classifyFailure } from './diagnosis'

export type SyncFailureKind = 'connection' | 'busy' | 'data'

const BUSY_CODES = new Set(['busy', 'peer-busy'])

function rawCode(error: unknown): string {
  if (typeof error === 'string') return error.trim()
  if (!error || typeof error !== 'object') return ''
  const value = error as { code?: unknown; message?: unknown }
  if (typeof value.code === 'string' && value.code.trim()) return value.code.trim()
  if (typeof value.message === 'string') return value.message.trim()
  return ''
}

/** 字符串码/消息 → 类别；busy 锁忙、data 数据面/写盘、connection 仅连接/认证类（含 HTTP 状态）。 */
export function failureKindOfCode(code: string | undefined): SyncFailureKind {
  const raw = String(code ?? '').trim()
  if (BUSY_CODES.has(raw.toLowerCase())) return 'busy'
  if (!raw) return 'data'
  return classifyFailure(raw) !== 'unknown' ? 'connection' : 'data'
}

export function syncFailureKind(error: unknown): SyncFailureKind {
  const raw = rawCode(error)
  if (BUSY_CODES.has(raw.toLowerCase())) return 'busy'
  if (raw) return classifyFailure(raw) !== 'unknown' ? 'connection' : 'data'
  return classifyFailure(error) !== 'unknown' ? 'connection' : 'data'
}
