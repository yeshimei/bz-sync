/**
 * 大 blob 分块（条目 10）：纯编解码与分片规划，不含传输 IO。
 * - 明文按固定块大小切分，每块独立摘要；组装时校验块序连续、无越界/缺口/重叠、总长与整体摘要。
 * - Range 半开区间 [start, end) 映射到块索引；供 HTTP Range / 分片续传定位。
 * - 兼容旧格式：小块仍走单对象信封；分块只在超过阈值时启用，旧单块对象由上层按 BZSB1/BZSE1 读取。
 */
import { sha256 } from '../core/hash'
import type { EnvelopeCompression } from './storage-crypto'

export const DEFAULT_CHUNK_BYTES = 256 * 1024
/** 分块启用阈值：超过该大小才切分；之下走单对象，避免小对象拆成多个请求 */
export const SEGMENT_THRESHOLD_BYTES = 2 * 1024 * 1024

export interface ChunkDescriptor {
  index: number
  /** 明文半开区间 [start, end) */
  start: number
  end: number
  length: number
  /** 块内明文 SHA-256（hex） */
  sha256: string
}

export interface ChunkedPlaintext {
  chunks: ChunkDescriptor[]
  totalLength: number
  /** 整份明文 SHA-256（hex） */
  totalSha256: string
}

function validChunkSize(chunkSize: number): number {
  return Number.isFinite(chunkSize) && chunkSize > 0 ? Math.floor(chunkSize) : DEFAULT_CHUNK_BYTES
}

/** 切分明文；产出块描述与整体摘要。空明文产出 0 块。 */
export async function chunkPlaintext(
  plaintext: Uint8Array,
  chunkSize: number = DEFAULT_CHUNK_BYTES,
): Promise<ChunkedPlaintext> {
  const size = validChunkSize(chunkSize)
  const totalLength = plaintext.length
  const chunks: ChunkDescriptor[] = []
  for (let start = 0, index = 0; start < totalLength; start += size, index += 1) {
    const end = Math.min(start + size, totalLength)
    const slice = plaintext.subarray(start, end)
    chunks.push({ index, start, end, length: slice.length, sha256: sha256(slice) })
  }
  return { chunks, totalLength, totalSha256: sha256(plaintext) }
}

/** 半开区间映射到块索引闭区间；越界/空区间返回空数组。 */
export function rangeToChunks(start: number, end: number, chunkSize: number = DEFAULT_CHUNK_BYTES): number[] {
  const size = validChunkSize(chunkSize)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return []
  const first = Math.floor(start / size)
  const last = Math.floor((end - 1) / size)
  const out: number[] = []
  for (let i = first; i <= last; i += 1) out.push(i)
  return out
}

export interface AssembledPart {
  index: number
  data: Uint8Array
}

/**
 * 按索引组装分片并校验：
 * - 块序号必须从 0 连续到 n-1，不得缺号/重复/越界；
 * - 每块长度与描述一致、块摘要匹配；
 * - 总长与整体摘要匹配。
 * 任一不满足抛 Error（带安全短码前缀），不返回残缺数据。
 */
export async function assembleChunks(
  parts: AssembledPart[],
  plan: ChunkedPlaintext,
): Promise<Uint8Array> {
  const byIndex = new Map<number, Uint8Array>()
  for (const part of parts ?? []) {
    if (!Number.isInteger(part.index) || part.index < 0) throw new Error('chunk-bad-index')
    if (byIndex.has(part.index)) throw new Error('chunk-duplicate-index')
    byIndex.set(part.index, part.data)
  }
  const total = plan.chunks.length
  if (byIndex.size !== total) throw new Error('chunk-missing-part')
  const buffers: Uint8Array[] = []
  let offset = 0
  for (const descriptor of plan.chunks) {
    const data = byIndex.get(descriptor.index)
    if (!data) throw new Error('chunk-missing-part')
    if (data.length !== descriptor.length) throw new Error('chunk-length-mismatch')
    if (sha256(data) !== descriptor.sha256) throw new Error('chunk-digest-mismatch')
    if (descriptor.start !== offset) throw new Error('chunk-range-gap')
    offset = descriptor.end
    buffers.push(data)
  }
  const assembled = new Uint8Array(offset)
  let write = 0
  for (const buffer of buffers) {
    assembled.set(buffer, write)
    write += buffer.length
  }
  if (assembled.length !== plan.totalLength) throw new Error('chunk-total-length-mismatch')
  if (sha256(assembled) !== plan.totalSha256) throw new Error('chunk-total-digest-mismatch')
  return assembled
}

export interface PartResumeState {
  /** 已存在且长度匹配、可跳过的块索引 */
  existing: number[]
  /** 仍需上传的块索引 */
  missing: number[]
}

/** 分片续传规划：对照已存在对象（块索引 → 字节数），长度匹配视为已传，断点续传只补缺失块。 */
export function planPartResume(
  chunks: ChunkDescriptor[],
  present: Map<number, number>,
): PartResumeState {
  const existing: number[] = []
  const missing: number[] = []
  for (const chunk of chunks) {
    const size = present.get(chunk.index)
    if (size === chunk.length) existing.push(chunk.index)
    else missing.push(chunk.index)
  }
  return { existing, missing }
}

// ───────────────────────── 分块索引信封载荷（条目 10） ─────────────────────────

const HEX64_RE = /^[0-9a-f]{64}$/

/** 索引信封 JSON：版本/压缩标记/块大小/总长/整体摘要 + 每块描述（与 chunkPlaintext 产出一致）。 */
export interface ChunkIndexPayload {
  v: 1
  alg: EnvelopeCompression
  chunkSize: number
  totalLength: number
  totalSha256: string
  parts: ChunkDescriptor[]
}

/** 由切分规划生成索引载荷；压缩标记与分块信封保持一致（条目 12）。 */
export function buildChunkIndex(plan: ChunkedPlaintext, alg: EnvelopeCompression): ChunkIndexPayload {
  return {
    v: 1,
    alg,
    chunkSize: plan.chunks.length > 0 ? plan.chunks[0]!.length : DEFAULT_CHUNK_BYTES,
    totalLength: plan.totalLength,
    totalSha256: plan.totalSha256,
    parts: plan.chunks.map((chunk) => ({ ...chunk })),
  }
}

/** 索引解析后的校验结果：组装阶段直接复用 ChunkedPlaintext 描述。 */
export interface ParsedChunkIndex extends ChunkedPlaintext {
  alg: EnvelopeCompression
  chunkSize: number
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 严格解析并校验索引 JSON：版本/块大小/总长/摘要/逐块序号与区间一致；任一不满足抛 Error（安全短码前缀）。
 * 不做任何容错补齐——损坏索引按失败处理，由上层丢弃本轮并报错。
 */
export function parseChunkIndex(raw: unknown): ParsedChunkIndex {
  if (!isPlain(raw)) throw new Error('index-format')
  if (raw.v !== 1) throw new Error('index-format')
  const alg: EnvelopeCompression = raw.alg === 'deflate' ? 'deflate' : 'none'
  const chunkSize = raw.chunkSize
  const totalLength = raw.totalLength
  const totalSha256 = raw.totalSha256
  if (
    typeof chunkSize !== 'number' || !Number.isInteger(chunkSize) || chunkSize <= 0 ||
    typeof totalLength !== 'number' || !Number.isInteger(totalLength) || totalLength < 0 ||
    typeof totalSha256 !== 'string' || !HEX64_RE.test(totalSha256) ||
    !Array.isArray(raw.parts)
  ) {
    throw new Error('index-format')
  }
  const partsUnknown = raw.parts as unknown[]
  const chunks: ChunkDescriptor[] = []
  let offset = 0
  for (let i = 0; i < partsUnknown.length; i += 1) {
    const item = partsUnknown[i]
    if (!isPlain(item)) throw new Error('index-format')
    const { index, start, end, length, sha256: digest } = item
    if (
      typeof index !== 'number' || index !== i ||
      typeof start !== 'number' || start !== offset ||
      typeof end !== 'number' || typeof length !== 'number' || end !== start + length ||
      length <= 0 || typeof digest !== 'string' || !HEX64_RE.test(digest)
    ) {
      throw new Error('index-format')
    }
    chunks.push({ index, start, end, length, sha256: digest })
    offset = end
  }
  if (offset !== totalLength) throw new Error('index-format')
  return { alg, chunkSize, chunks, totalLength, totalSha256 }
}
