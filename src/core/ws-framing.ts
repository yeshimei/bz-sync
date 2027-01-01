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
import { concatBytes, utf8Decode, utf8Encode } from './bytes'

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

// ───────────────────────────── 二进制分块帧（应用层大块消息） ─────────────────────────────
//
// 与上面的纯规划/重组函数配套：这里给出线格式（帧头编解码）与按 messageId 重组的状态机。
// 小消息仍走原 JSON 文本帧；只有 UTF-8 字节数超过 MESSAGE_CHUNK_THRESHOLD 的业务帧才切成
// 二进制分片帧（RFC6455 opcode 0x2），旧端不认识的二进制帧会被其按旧路径忽略/拒绝，文本帧路径完全保留。

/** 二进制分块帧头 magic：'bz'。 */
export const CHUNK_MAGIC = [0x62, 0x7a] as const
/** 帧头格式版本。 */
export const CHUNK_VERSION = 1
/** messageId 最大字节数（UTF-8）。 */
export const CHUNK_ID_MAX = 64
/** 业务帧超过该 UTF-8 字节数才走二进制分片；以下仍走 JSON 文本帧（兼容旧端）。 */
export const MESSAGE_CHUNK_THRESHOLD = 256 * 1024
/** 单个二进制分片载荷默认字节数（256 KiB），不得超过 MAX_CHUNK_BYTES。 */
export const DEFAULT_CHUNK_PAYLOAD = 256 * 1024
/** 不完整重组缓冲的默认保留时长（ms）；超时由 pruneExpired / 定时器清理。 */
export const DEFAULT_REASSEMBLY_TIMEOUT_MS = 120_000

export interface ChunkHeader {
  messageId: string
  seq: number
  total: number
  totalBytes: number
  payloadLength: number
  /** 帧头占用字节数（载荷从 buffer[headerLength] 开始）。 */
  headerLength: number
}

/** 编码单个分片帧头；messageId / 计数越界抛 FramingError。 */
export function encodeChunkHeader(meta: {
  messageId: string
  seq: number
  total: number
  totalBytes: number
  payloadLength: number
}): Uint8Array {
  const idBytes = utf8Encode(meta.messageId)
  if (idBytes.length === 0 || idBytes.length > CHUNK_ID_MAX) {
    throw new FramingError('reassembly-bad-count', 'bad messageId')
  }
  if (
    !Number.isSafeInteger(meta.seq) ||
    !Number.isSafeInteger(meta.total) ||
    meta.total < 1 ||
    meta.seq < 0 ||
    meta.seq >= meta.total ||
    meta.total > MAX_CHUNKS_PER_MESSAGE
  ) {
    throw new FramingError('reassembly-bad-count', 'bad chunk counts')
  }
  if (!Number.isSafeInteger(meta.totalBytes) || meta.totalBytes < 0 || meta.totalBytes > MAX_MESSAGE_BYTES) {
    throw new FramingError('message-too-large')
  }
  if (!Number.isSafeInteger(meta.payloadLength) || meta.payloadLength < 0 || meta.payloadLength > MAX_CHUNK_BYTES) {
    throw new FramingError('chunk-too-large')
  }
  const header = new Uint8Array(5 + idBytes.length + 2 + 2 + 4 + 4)
  header[0] = CHUNK_MAGIC[0]
  header[1] = CHUNK_MAGIC[1]
  header[2] = CHUNK_VERSION
  header[3] = 0 // flags（预留）
  header[4] = idBytes.length
  header.set(idBytes, 5)
  let offset = 5 + idBytes.length
  const view = new DataView(header.buffer)
  view.setUint16(offset, meta.seq)
  offset += 2
  view.setUint16(offset, meta.total)
  offset += 2
  view.setUint32(offset, meta.totalBytes)
  offset += 4
  view.setUint32(offset, meta.payloadLength)
  return header
}

/** 解析分片帧头；magic/version/长度任一不符返回 null（调用方按旧二进制帧路径处理）。 */
export function decodeChunkHeader(buffer: Uint8Array): ChunkHeader | null {
  if (buffer.length < 5 + 2 + 2 + 4 + 4) return null
  if (buffer[0] !== CHUNK_MAGIC[0] || buffer[1] !== CHUNK_MAGIC[1]) return null
  if (buffer[2] !== CHUNK_VERSION) return null
  const idLen = buffer[4]!
  if (idLen === 0 || idLen > CHUNK_ID_MAX) return null
  const headerLength = 5 + idLen + 2 + 2 + 4 + 4
  if (buffer.length < headerLength) return null
  const messageId = utf8Decode(buffer.subarray(5, 5 + idLen))
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  let offset = 5 + idLen
  const seq = view.getUint16(offset)
  offset += 2
  const total = view.getUint16(offset)
  offset += 2
  const totalBytes = view.getUint32(offset)
  offset += 4
  const payloadLength = view.getUint32(offset)
  if (total < 1 || seq >= total || total > MAX_CHUNKS_PER_MESSAGE) return null
  if (totalBytes > MAX_MESSAGE_BYTES || payloadLength > MAX_CHUNK_BYTES) return null
  return { messageId, seq, total, totalBytes, payloadLength, headerLength }
}

/**
 * 把一条完整业务消息切成若干分片帧载荷（帧头 + 片载荷）。
 * 切分规划复用 planChunks；返回顺序与 seq 一致，发送方可直接逐片写出。
 */
export function splitMessageBytes(
  message: Uint8Array,
  messageId: string,
  chunkSize: number = DEFAULT_CHUNK_PAYLOAD,
): Uint8Array[] {
  const plans = planChunks(message.length, chunkSize)
  return plans.map((plan) => {
    const payload = message.subarray(plan.offset, plan.offset + plan.length)
    const header = encodeChunkHeader({
      messageId,
      seq: plan.seq,
      total: plans.length,
      totalBytes: message.length,
      payloadLength: payload.length,
    })
    const out = new Uint8Array(header.length + payload.length)
    out.set(header, 0)
    out.set(payload, header.length)
    return out
  })
}

export interface ChunkAddResult {
  complete: boolean
  bytes?: Uint8Array
  error?: FramingErrorCode
}

interface ReassembledEntry {
  parts: (Uint8Array | undefined)[]
  total: number
  totalBytes: number
  received: number
  entryBytes: number
  lastSeen: number
  timer: number | null
}

/**
 * 按 messageId 重组二进制分片。
 * - 校验片数 / 序号 / 总字节 / 单片上限；重复序号、总数不一致、超限都拒收，不拼半截结果；
 * - 不完整条目带超时时间戳；pruneExpired(now) 清过期项，clear() 清全部定时器与缓冲（连接关闭时调用，不泄漏）。
 */
export class ChunkReassembler {
  private readonly entries = new Map<string, ReassembledEntry>()
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly setTimeout: (fn: () => void, ms: number) => number
  private readonly clearTimeout: (timer: number) => void

  constructor(opts?: {
    timeoutMs?: number
    now?: () => number
    setTimeout?: (fn: () => void, ms: number) => number
    clearTimeout?: (timer: number) => void
  }) {
    this.timeoutMs = opts?.timeoutMs ?? DEFAULT_REASSEMBLY_TIMEOUT_MS
    this.now = opts?.now ?? Date.now
    this.setTimeout = opts?.setTimeout ?? ((fn, ms) => window.setTimeout(fn, ms))
    this.clearTimeout = opts?.clearTimeout ?? ((timer) => window.clearTimeout(timer))
  }

  get active(): number {
    return this.entries.size
  }

  add(header: ChunkHeader, payload: Uint8Array): ChunkAddResult {
    if (header.total > MAX_CHUNKS_PER_MESSAGE) return { complete: false, error: 'too-many-chunks' }
    if (header.seq >= header.total) return { complete: false, error: 'reassembly-bad-count' }
    if (header.totalBytes > MAX_MESSAGE_BYTES) return { complete: false, error: 'message-too-large' }
    if (payload.length > MAX_CHUNK_BYTES) return { complete: false, error: 'chunk-too-large' }

    const existing = this.entries.get(header.messageId)
    if (existing) {
      if (existing.total !== header.total || existing.totalBytes !== header.totalBytes) {
        return { complete: false, error: 'reassembly-length-mismatch' }
      }
      if (existing.parts[header.seq] !== undefined) {
        return { complete: false, error: 'reassembly-bad-count' }
      }
      if (existing.entryBytes + payload.length > MAX_MESSAGE_BYTES) {
        return { complete: false, error: 'reassembly-overflow' }
      }
      existing.parts[header.seq] = payload
      existing.received += 1
      existing.entryBytes += payload.length
      existing.lastSeen = this.now()
      return this.maybeComplete(header.messageId, existing)
    }

    const entry: ReassembledEntry = {
      parts: new Array<Uint8Array | undefined>(header.total),
      total: header.total,
      totalBytes: header.totalBytes,
      received: 1,
      entryBytes: payload.length,
      lastSeen: this.now(),
      timer: null,
    }
    entry.parts[header.seq] = payload
    entry.timer = this.setTimeout(() => this.drop(header.messageId), this.timeoutMs)
    this.entries.set(header.messageId, entry)
    return this.maybeComplete(header.messageId, entry)
  }

  private maybeComplete(id: string, entry: ReassembledEntry): ChunkAddResult {
    if (entry.received !== entry.total) return { complete: false }
    const parts = entry.parts.filter((p): p is Uint8Array => p !== undefined)
    this.drop(id)
    try {
      const bytes = reassembleChunks(parts, entry.totalBytes)
      return { complete: true, bytes }
    } catch (error) {
      return { complete: false, error: error instanceof FramingError ? error.code : 'reassembly-overflow' }
    }
  }

  private drop(id: string): void {
    const entry = this.entries.get(id)
    if (!entry) return
    if (entry.timer !== null) this.clearTimeout(entry.timer)
    this.entries.delete(id)
  }

  /** 清理超过保留时长的不完整条目（由定时扫描调用；连接关闭走 clear()）。 */
  pruneExpired(now: number = this.now()): void {
    for (const [id, entry] of this.entries) {
      if (now - entry.lastSeen > this.timeoutMs) this.drop(id)
    }
  }

  /** 清空全部重组缓冲与定时器（连接关闭/重连时调用，避免定时器与内存泄漏）。 */
  clear(): void {
    for (const entry of this.entries.values()) {
      if (entry.timer !== null) this.clearTimeout(entry.timer)
    }
    this.entries.clear()
  }
}
