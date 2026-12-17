/** N1：区分连接/认证类失败、锁忙与数据面/本机写盘失败；只有连接/认证类写设备 lastFailure。 */
import { classifyExactErrorCode } from './diagnosis'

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

/** 只有明确标记 dataPlane 的响应（HTTP 5xx 解析出的服务端错误文本）才强制按数据面处理。 */
function isDataPlane(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { dataPlane?: unknown }).dataPlane === true)
}

function kindOfExact(raw: string): SyncFailureKind {
  if (BUSY_CODES.has(raw.toLowerCase())) return 'busy'
  if (!raw) return 'data'
  return classifyExactErrorCode(raw) !== 'unknown' ? 'connection' : 'data'
}

/** 字符串码/消息 → 类别；busy 锁忙、data 数据面/写盘、connection 仅精确连接/认证码或 HTTP 状态码。 */
export function failureKindOfCode(code: string | undefined): SyncFailureKind {
  return kindOfExact(String(code ?? '').trim())
}

export function syncFailureKind(error: unknown): SyncFailureKind {
  const raw = rawCode(error)
  if (BUSY_CODES.has(raw.toLowerCase())) return 'busy'
  if (isDataPlane(error)) return 'data'
  if (raw) return kindOfExact(raw)
  return 'data'
}
