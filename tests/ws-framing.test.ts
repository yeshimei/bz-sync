import { describe, expect, it } from 'vitest'

import {
  MAX_CHUNKS_PER_MESSAGE,
  MAX_CHUNK_BYTES,
  MAX_MESSAGE_BYTES,
  FramingError,
  InFlightRegistry,
  normalizeChunkSize,
  planChunks,
  reassembleChunks,
  validateChunkMeta,
} from '../src/core/ws-framing'

describe('WS 分片规划（审计项 2）', () => {
  it('按分片大小切分，偏移/长度/序号正确', () => {
    const plans = planChunks(10, 4)
    expect(plans).toEqual([
      { offset: 0, length: 4, seq: 0 },
      { offset: 4, length: 4, seq: 1 },
      { offset: 8, length: 2, seq: 2 },
    ])
    expect(planChunks(0, 4)).toEqual([])
  })

  it('坏分片大小回落默认值并钳到上限', () => {
    expect(normalizeChunkSize(undefined)).toBe(256 * 1024)
    expect(normalizeChunkSize(-5)).toBe(1)
    expect(normalizeChunkSize(MAX_CHUNK_BYTES * 4)).toBe(MAX_CHUNK_BYTES)
  })

  it('拒绝超过单消息上限的总长度', () => {
    expect(() => planChunks(MAX_MESSAGE_BYTES + 1, 1024)).toThrow(FramingError)
  })

  it('分片个数超上限时拒收', () => {
    const tiny = 1
    // 让分片数刚好突破上限：每片 1 字节，总长度 > 上限片数
    expect(() => planChunks(MAX_CHUNKS_PER_MESSAGE + 1, tiny)).toThrow(/too-many-chunks/)
  })
})

describe('WS 分片重组（审计项 2）', () => {
  it('正确重组有序分片', () => {
    const parts = [new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5, 6])]
    const out = reassembleChunks(parts, 6)
    expect([...out]).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('零字节消息要求空分片', () => {
    expect([...reassembleChunks([], 0)]).toEqual([])
  })

  it('长度不一致 / 溢出 / 超片数拒绝，不返回半截结果', () => {
    const codeOf = (fn: () => void): string => {
      try {
        fn()
        return 'no-throw'
      } catch (error) {
        return (error as FramingError).code
      }
    }
    const parts = [new Uint8Array([1, 2, 3])]
    expect(codeOf(() => reassembleChunks(parts, 4))).toBe('reassembly-length-mismatch')
    expect(codeOf(() => reassembleChunks([], 5))).toBe('reassembly-length-mismatch')
    expect(codeOf(() => reassembleChunks(parts, MAX_MESSAGE_BYTES + 1))).toBe('message-too-large')
    const tooMany = Array.from({ length: MAX_CHUNKS_PER_MESSAGE + 1 }, () => new Uint8Array(1))
    expect(codeOf(() => reassembleChunks(tooMany, tooMany.length))).toBe('too-many-chunks')
  })

  it('分片元数据越界拒绝', () => {
    expect(() => validateChunkMeta({ seq: 0, offset: 0, length: 5 }, 10)).not.toThrow()
    expect(() => validateChunkMeta({ seq: -1, offset: 0, length: 1 }, 10)).toThrow(/bad-count/)
    expect(() => validateChunkMeta({ seq: 0, offset: 9, length: 5 }, 10)).toThrow(/overflow/)
    expect(() => validateChunkMeta({ seq: 0, offset: 0, length: MAX_CHUNK_BYTES + 1 }, MAX_MESSAGE_BYTES)).toThrow(/chunk-too-large/)
  })
})

describe('WS 流水线在途注册表（审计项 2）', () => {
  it('在途计数与释放正确', () => {
    const reg = new InFlightRegistry(3)
    const a = reg.acquire()
    const b = reg.acquire()
    expect(reg.active).toBe(2)
    reg.release(a)
    expect(reg.active).toBe(1)
    reg.release(b)
    expect(reg.active).toBe(0)
  })

  it('超上限拒绝新请求，drain 兜底清空', () => {
    const reg = new InFlightRegistry(2)
    reg.acquire()
    reg.acquire()
    expect(() => reg.acquire()).toThrow(/pipeline-full/)
    expect(reg.drain()).toHaveLength(2)
    expect(reg.active).toBe(0)
  })
})
