/**
 * 直连对象存储的共同契约：只做对象原语（list/head/get/put/delete）+ 错误分类 + 有限重试/超时。
 * 不懂设备、manifest、合并或锁；那些在上层（StorageSpace / 引擎）。
 */

export type RemoteStoreKind = 'webdav' | 's3'

export interface RemoteObjectMeta {
  /** 相对存储根的对象 key：正斜杠、无首尾斜杠 */
  key: string
  size: number
  /** 服务端给的修改时间（毫秒；0=未知）；不用于排序或新鲜度判断 */
  mtime: number
  etag?: string
}

export interface RemoteObject {
  bytes: Uint8Array
  meta: RemoteObjectMeta
}

/** 条件写结果：written=写入成功；conflict=前置条件不满足（ETag 不符 / 已存在）；missing=目标对象不存在（If-Match 命中缺失） */
export type PutConditionalStatus = 'written' | 'conflict' | 'missing'

export interface PutConditionalResult {
  status: PutConditionalStatus
  /** 写入成功后服务端返回的 ETag（若有） */
  etag?: string
}

export interface ConditionalPutOptions {
  contentType?: string
  /** If-Match：仅当现有对象 ETag 匹配时写入；`*` 表示对象必须已存在。两者同时给出时优先 If-Match。 */
  ifMatch?: string
  /** If-None-Match：仅当现有对象 ETag 不匹配时写入；`*` 表示对象必须不存在。 */
  ifNoneMatch?: string
}

export interface RemoteStore {
  readonly kind: RemoteStoreKind
  /** 实现失败时抛 RemoteError（见下方错误码/分类）；404 语义按各方法说明映射为 null/成功 */
  /**
   * 递归列出前缀下的全部对象（不含目录占位），按 key 的码点字典序升序；空结果 []。
   * prefix 是半开前缀：返回 key.startsWith(prefix) 的对象。prefix 为空字符串 = 整个存储根。
   */
  list(prefix: string): Promise<RemoteObjectMeta[]>
  /** 对象不存在 → null */
  head(key: string): Promise<RemoteObjectMeta | null>
  /** 对象不存在 → null */
  get(key: string): Promise<RemoteObject | null>
  put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void>
  /** 幂等：对象不存在也视为成功 */
  delete(key: string): Promise<void>
  /** 可选：需要显式建目录的存储（WebDAV）实现；S3 无目录概念可省略 */
  ensureCollection?(key: string): Promise<void>
  /**
   * 可选：条件写（If-Match / If-None-Match，对应 RFC 4918 / S3 preconditions）。
   * 不支持前置条件的存储可不实现；上层（StorageSpace）据此退回短租约互斥。
   * 412 Precondition Failed → conflict；If-Match 目标缺失 → missing。
   */
  putConditional?(key: string, bytes: Uint8Array, opts: ConditionalPutOptions): Promise<PutConditionalResult>
  /**
   * 可选：按半开区间 [start, end) 读取对象字节（HTTP Range / S3 Range）。
   * 对象不存在 → null；越界由实现截断或返回 416，上层按失败处理。不支持 Range 的存储可不实现，上层回退整读。
   */
  getRange?(key: string, start: number, end: number): Promise<RemoteObject | null>
}

export type RemoteErrorCode =
  | 'bad-url'
  | 'bad-key'
  | 'bad-response'
  | 'unauthorized'
  | 'forbidden'
  | 'not-writable'
  | 'not-found'
  | 'rate-limited'
  | 'server-error'
  | 'timeout'
  | 'tls'
  | 'network'
  | 'xml-parse'
  | 'remote-too-large'
  | 'signature-mismatch'
  | 'access-denied'
  | 'clock-skew'
  | 'slow-down'
  | 's3-list-truncated'
  | 'bad-request'
  | 'conflict'
  | `http-${number}`

export interface RemoteErrorExtra {
  status?: number
  retryAfterMs?: number
}

export class RemoteError extends Error {
  readonly code: RemoteErrorCode
  readonly status?: number
  readonly retryAfterMs?: number

  constructor(code: RemoteErrorCode, message?: string, extra?: RemoteErrorExtra) {
    super(message ?? code)
    this.name = 'RemoteError'
    this.code = code
    this.status = extra?.status
    this.retryAfterMs = extra?.retryAfterMs
  }
}

export const REMOTE_RETRY_RETRIES = 3
export const REMOTE_RETRY_BASE_MS = 500
export const REMOTE_RETRY_MAX_MS = 10_000
export const REMOTE_RETRY_AFTER_MAX_MS = 60_000

export interface RetryInfo {
  /** 第几次失败（从 1 开始） */
  attempt: number
  delayMs: number
  error: unknown
}

export interface RetryOptions {
  /** 首次之外的额外尝试次数；默认 3，0 = 不重试，上限 10 */
  retries?: number
  baseDelayMs?: number
  maxDelayMs?: number
  /** 返回 [0,1)；默认 Math.random。测试注入 0.5 可去掉抖动 */
  jitter?: () => number
  sleep?: (ms: number) => Promise<void>
  onRetry?: (info: RetryInfo) => void
}

export interface TimeoutTimers {
  setTimer: (callback: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

const DEFAULT_TIMERS: TimeoutTimers = {
  setTimer: (callback, ms) => window.setTimeout(callback, ms),
  clearTimer: (handle) => window.clearTimeout(handle as number),
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5
}

/** 一次失败后要等多久（毫秒）。attempt 为第几次失败（从 1 开始）。 */
export function remoteRetryDelay(error: unknown, attempt: number, opts: RetryOptions = {}): number {
  const attemptNo = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1
  if (
    error instanceof RemoteError &&
    (error.code === 'rate-limited' || error.code === 'slow-down') &&
    typeof error.retryAfterMs === 'number' &&
    Number.isFinite(error.retryAfterMs)
  ) {
    // 429 的 Retry-After 优先于基础退避；最多等 60s，超过就按 60s 算（有限等待）。
    return Math.min(REMOTE_RETRY_AFTER_MAX_MS, Math.max(0, Math.round(finiteOr(error.retryAfterMs, 0))))
  }
  const base = Math.max(0, finiteOr(opts.baseDelayMs, REMOTE_RETRY_BASE_MS))
  const max = Math.min(REMOTE_RETRY_AFTER_MAX_MS, Math.max(0, finiteOr(opts.maxDelayMs, REMOTE_RETRY_MAX_MS)))
  const exp = Math.min(base * 2 ** Math.min(attemptNo - 1, 30), max)
  const ratio = clamp01((opts.jitter ?? Math.random)())
  const value = Math.round(exp * (0.8 + ratio * 0.4))
  return Math.max(0, Math.min(max, value))
}

function normalizeRetries(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return REMOTE_RETRY_RETRIES
  return Math.max(0, Math.min(10, Math.floor(value)))
}

/**
 * 有限重试：只重试 RemoteError 里的可重试码（timeout/network/server-error/rate-limited）；
 * 401/403/TLS/XML 解析错以及非 RemoteError 一律原样抛出。测试注入 sleep / jitter。
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const retries = normalizeRetries(opts.retries)
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, ms)
      }))
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation(attempt)
    } catch (error) {
      if (attempt > retries || !isRetryableRemoteError(error)) throw error
      const delayMs = remoteRetryDelay(error, attempt, opts)
      opts.onRetry?.({ attempt, delayMs, error })
      await sleep(delayMs)
    }
  }
}

/**
 * 给没有 AbortSignal 的请求加一个"放弃等待"的上限：超时后用 errorFor() 拒绝；
 * 原 promise 之后的落定被吞掉（不会产生 unhandled rejection）。timers 可注入以免测试真睡。
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  errorFor: () => Error = () => new RemoteError('timeout'),
  timers: TimeoutTimers = DEFAULT_TIMERS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const handle = timers.setTimer(() => {
      if (settled) return
      settled = true
      reject(errorFor())
    }, Number.isFinite(ms) && ms > 0 ? ms : 0)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        timers.clearTimer(handle)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        timers.clearTimer(handle)
        reject(error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'non-error rejection'))
      },
    )
  })
}

/** 大小写不敏感地取响应头；空/缺省 undefined */
export function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value
  }
  return undefined
}

/** Retry-After：秒数或 HTTP-date；无效 → undefined。now 注入用于 date 形式。 */
export function parseRetryAfter(value: string | undefined | null, now: number): number | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text) return undefined
  if (/^\d+$/.test(text)) {
    const seconds = Number(text)
    return Number.isFinite(seconds) ? seconds * 1000 : undefined
  }
  // HTTP-date 至少以英文星期缩写开头；避免 Date.parse 把 "-5" 之类当成日期。
  if (!/^[A-Za-z]{3}/.test(text)) return undefined
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return undefined
  return Math.max(0, at - now)
}

export interface HttpStatusErrorOptions {
  /** 写操作（PUT/MKCOL/DELETE）：403/405/409/507 归到 not-writable */
  write?: boolean
  now?: number
}

/** 2xx → null；否则给出分类好的 RemoteError（404 由调用方决定是否当 null）。 */
export function httpStatusError(
  status: number,
  headers: Record<string, string> | undefined,
  opts: HttpStatusErrorOptions = {},
): RemoteError | null {
  if (status >= 200 && status < 300) return null
  if (status === 401) return new RemoteError('unauthorized', 'http-401', { status })
  if (status === 429) {
    return new RemoteError('rate-limited', 'http-429', {
      status,
      retryAfterMs: parseRetryAfter(headerValue(headers, 'retry-after'), opts.now ?? Date.now()),
    })
  }
  if (opts.write && (status === 403 || status === 405 || status === 409 || status === 507)) {
    return new RemoteError('not-writable', `http-${status}`, { status })
  }
  // 501 Not Implemented 不会自愈（例如服务器不支持 HEAD）：不按 5xx 重试，调用方可据此换用别的动词。
  if (status === 501) return new RemoteError('http-501', 'http-501', { status })
  if (status >= 500) return new RemoteError('server-error', `http-${status}`, { status })
  if (status === 403) return new RemoteError('forbidden', 'http-403', { status })
  if (status === 404) return new RemoteError('not-found', 'http-404', { status })
  return new RemoteError(`http-${status}`, `http-${status}`, { status })
}

/** 传输层异常（fetch/网络栈抛出）→ RemoteError。已分好类的原样返回。 */
export function classifyTransportError(error: unknown): RemoteError {
  if (error instanceof RemoteError) return error
  let name = ''
  let message = ''
  if (typeof error === 'string') {
    message = error
  } else if (error && typeof error === 'object') {
    const record = error as { name?: unknown; message?: unknown }
    if (typeof record.name === 'string') name = record.name
    if (typeof record.message === 'string') message = record.message
  }
  const text = `${name} ${message}`.toLowerCase()
  let code: RemoteErrorCode = 'network'
  if (/cert|err_cert|self[- ]signed|unable to verify|ssl|tls|handshake/.test(text)) code = 'tls'
  else if (/timeout|timed out|etimedout|abort/.test(text)) code = 'timeout'
  return new RemoteError(code, message.slice(0, 200).trim() || code)
}

export function isRetryableRemoteError(error: unknown): boolean {
  return (
    error instanceof RemoteError &&
    (error.code === 'timeout' ||
      error.code === 'network' ||
      error.code === 'server-error' ||
      error.code === 'rate-limited' ||
      error.code === 'slow-down')
  )
}
