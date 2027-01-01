/**
 * WS 应用层分片与流水线约束（审计项 2）。
 *
 * 与 RFC6455 传输帧分层：本模块只管「业务消息」级别的大块分片规划、重组安全边界与
 * 在途请求（流水线）计数。纯函数 / 纯状态，不依赖 Obsidian、Node 与 WebSocket，测试可直接跑。
 *
 * 安全口径：
 * - 单条消息总字节、单分片字节、分片个数都有硬上限，超限直接拒收，不进入重组缓冲；
 * - 重组时校验分片个数、累计长度与期望总长度，任何越界 / 溢出 / 错位都抛带码错误，不拼接部分结果；
 * - 流水线在途请求数有上限，超出拒绝新请求，避免慢对端把本地/对端内存压住。
 * - 兼容旧文本帧：这里的分片是 base64 载荷分片，文本 JSON 帧与二进制帧都能携带；旧端忽略未知字段即可。
 */
import { concatBytes } from './bytes'

/** 单条业务消息硬上限：与平台 MAX_FILE_BYTES=64MiB 对齐。 */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024
/** 单个应用层分片默认字节（1 MiB）；不得超过此值。 */
export const MAX_CHUNK_BYTES = 1024 * 1024
/** 单条消息最多允许的分片个数；配合 MAX_CHUNK_BYTES 给出双保险。 */
export const MAX_CHUNKS_PER_MESSAGE = 512
/** 单连接在途请求（流水线）默认上限。 */
export const DEFAULT_MAX_IN_FLIGHT = 16

export type FramingErrorCode =
  | 'message-too-large'
  | 'chunk-too-large'
  | 'too-many-chunks'
  | 'reassembly-overflow'
  | 'reassembly-length-mismatch'
  | 'reassembly-bad-count'
  | 'pipeline-full'

export class FramingError extends Error {
  readonly code: FramingErrorCode
  constructor(code: FramingErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'FramingError'
    this.code = code
  }
}

export interface ChunkPlan {
  offset: number
  length: number
  seq: number
}

/** 归一化分片大小：坏值回落默认值，并钳在 [1, MAX_CHUNK_BYTES]。 */
export function normalizeChunkSize(raw: unknown, fallback = 256 * 1024): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : fallback
  if (n < 1) return 1
  return Math.min(MAX_CHUNK_BYTES, n)
}

/**
 * 规划一条消息的分片切分。
 * 校验总长度上限；返回 [{offset, length, seq}]，seq 从 0 开始。
 */
export function planChunks(total: number, chunkSize: number): ChunkPlan[] {
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new FramingError('reassembly-length-mismatch', 'total must be a non-negative integer')
  }
  if (total > MAX_MESSAGE_BYTES) throw new FramingError('message-too-large')
  const size = normalizeChunkSize(chunkSize)
  if (total === 0) return []
  const plans: ChunkPlan[] = []
  let offset = 0
  let seq = 0
  while (offset < total) {
    if (seq >= MAX_CHUNKS_PER_MESSAGE) throw new FramingError('too-many-chunks')
    const length = Math.min(size, total - offset)
    if (length > MAX_CHUNK_BYTES) throw new FramingError('chunk-too-large')
    plans.push({ offset, length, seq })
    offset += length
    seq += 1
  }
  return plans
}

/**
 * 重组分片。parts 必须按 seq 顺序传入；校验：
 * - 分片个数 ≤ MAX_CHUNKS_PER_MESSAGE；
 * - 累计长度 ≤ expectedTotal；
 * - 累计长度 === expectedTotal（零字节消息要求 parts 为空）；
 * - 累计长度不溢出安全整数。
 * 任何不符抛 FramingError，不返回半截结果。
 */
export function reassembleChunks(parts: readonly Uint8Array[], expectedTotal: number): Uint8Array {
  if (!Number.isSafeInteger(expectedTotal) || expectedTotal < 0) {
    throw new FramingError('reassembly-length-mismatch')
  }
  if (expectedTotal > MAX_MESSAGE_BYTES) throw new FramingError('message-too-large')
  if (parts.length > MAX_CHUNKS_PER_MESSAGE) throw new FramingError('too-many-chunks')
  let sum = 0
  for (const part of parts) {
    sum += part.length
    if (!Number.isSafeInteger(sum) || sum > MAX_MESSAGE_BYTES) throw new FramingError('reassembly-overflow')
  }
  if (sum !== expectedTotal) {
    throw new FramingError('reassembly-length-mismatch', `sum=${sum} expected=${expectedTotal}`)
  }
  if (expectedTotal === 0) return new Uint8Array(0)
  return concatBytes([...parts])
}

/** 校验单个外来分片描述（服务端重组前调用）。 */
export function validateChunkMeta(meta: { seq?: unknown; offset?: unknown; length?: unknown }, total: number): { seq: number; offset: number; length: number } {
  const seq = Number(meta.seq)
  const offset = Number(meta.offset)
  const length = Number(meta.length)
  if (!Number.isSafeInteger(seq) || seq < 0 || seq >= MAX_CHUNKS_PER_MESSAGE) {
    throw new FramingError('reassembly-bad-count')
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > total) {
    throw new FramingError('reassembly-overflow')
  }
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_CHUNK_BYTES) {
    throw new FramingError('chunk-too-large')
  }
  if (offset + length > total) throw new FramingError('reassembly-overflow')
  return { seq, offset, length }
}

/**
 * 流水线在途注册表：分配请求 id、计数在途、超 cap 拒绝。
 * 用于 WS 多请求并行（pipelining）；close 时把在途全部释放（调用方负责 reject 回调）。
 */
export class InFlightRegistry {
  private readonly pending = new Map<string, number>()
  private seq = 0

  constructor(private readonly maxInFlight: number = DEFAULT_MAX_IN_FLIGHT) {
    this.maxInFlight = Math.max(1, Math.floor(maxInFlight))
  }

  get active(): number {
    return this.pending.size
  }

  get cap(): number {
    return this.maxInFlight
  }

  /** 占用一个在途槽；满了抛 pipeline-full。返回请求 id。 */
  acquire(): string {
    if (this.pending.size >= this.maxInFlight) throw new FramingError('pipeline-full')
    this.seq += 1
    const id = `p${this.seq}`
    this.pending.set(id, Date.now())
    return id
  }

  release(id: string): void {
    this.pending.delete(id)
  }

  /** 清空并返回所有在途 id（连接关闭/重连时兜底，避免槽位泄漏）。 */
  drain(): string[] {
    const ids = [...this.pending.keys()]
    this.pending.clear()
    return ids
  }
}
