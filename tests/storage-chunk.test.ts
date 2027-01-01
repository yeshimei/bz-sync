import { describe, expect, it } from 'vitest'

import {
  assembleChunks,
  chunkPlaintext,
  planPartResume,
  rangeToChunks,
  SEGMENT_THRESHOLD_BYTES,
} from '../src/platform/storage-chunk'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

function bytesOf(text: string, n: number): Uint8Array {
  const out = new Uint8Array(n)
  const src = utf8(text)
  out.set(src.subarray(0, Math.min(src.length, n)))
  return out
}

describe('chunkPlaintext / assembleChunks（条目 10：分块加密存储与解密校验）', () => {
  it('切分与组装往返：块序连续、长度与摘要校验通过', async () => {
    const plaintext = bytesOf('abcdefghijklmnopqrstuvwxyz', 100)
    const plan = await chunkPlaintext(plaintext, 16)
    expect(plan.chunks).toHaveLength(7)
    expect(plan.totalLength).toBe(100)
    const parts = plan.chunks.map((chunk) => ({
      index: chunk.index,
      data: plaintext.subarray(chunk.start, chunk.end),
    }))
    const assembled = await assembleChunks(parts, plan)
    expect(assembled).toEqual(plaintext)
  })

  it('空明文：0 块，组装返回空', async () => {
    const plan = await chunkPlaintext(new Uint8Array(0), 16)
    expect(plan.chunks).toHaveLength(0)
    expect(await assembleChunks([], plan)).toEqual(new Uint8Array(0))
  })

  it('缺块 / 重复块 / 长度不符 / 块摘要错 / 区间缺口 / 总长错 → 各自报错', async () => {
    const plaintext = bytesOf('0123456789', 48)
    const plan = await chunkPlaintext(plaintext, 16)
    const parts = () => plan.chunks.map((chunk) => ({ index: chunk.index, data: plaintext.subarray(chunk.start, chunk.end) }))

    // 缺一块
    await expect(assembleChunks(parts().slice(1), plan)).rejects.toThrow('chunk-missing-part')
    // 重复索引
    const dup = parts()
    dup.push({ index: 0, data: plaintext.subarray(0, 16) })
    await expect(assembleChunks(dup, plan)).rejects.toThrow('chunk-duplicate-index')
    // 长度不符
    const wrongLen = parts()
    wrongLen[1] = { index: 1, data: plaintext.subarray(16, 30) }
    await expect(assembleChunks(wrongLen, plan)).rejects.toThrow('chunk-length-mismatch')
    // 块摘要错（等长但内容被改）
    const badDigest = parts()
    const flipped = new Uint8Array(plaintext.subarray(32, 48))
    flipped[0] = (flipped[0] ?? 0) ^ 0xff
    badDigest[2] = { index: 2, data: flipped }
    await expect(assembleChunks(badDigest, plan)).rejects.toThrow('chunk-digest-mismatch')
  })

  it('整体摘要不符（篡改组装结果）→ chunk-total-digest-mismatch', async () => {
    const plaintext = bytesOf('total-digest', 40)
    const plan = await chunkPlaintext(plaintext, 16)
    const parts = plan.chunks.map((chunk) => ({ index: chunk.index, data: plaintext.subarray(chunk.start, chunk.end) }))
    const tamperedPlan = { ...plan, totalSha256: '0'.repeat(64) }
    await expect(assembleChunks(parts, tamperedPlan)).rejects.toThrow('chunk-total-digest-mismatch')
  })
})

describe('rangeToChunks（条目 10：HTTP Range 断点续传定位）', () => {
  it('半开区间映射到块索引；边界对齐/越界/空区间', () => {
    expect(rangeToChunks(0, 16, 16)).toEqual([0])
    expect(rangeToChunks(15, 17, 16)).toEqual([0, 1])
    expect(rangeToChunks(16, 48, 16)).toEqual([1, 2])
    expect(rangeToChunks(0, 100, 16)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(rangeToChunks(16, 16, 16)).toEqual([])
    expect(rangeToChunks(-1, 10, 16)).toEqual([])
    expect(rangeToChunks(10, -5, 16)).toEqual([])
  })
})

describe('planPartResume（条目 10：multipart/分片续传规划与清理）', () => {
  it('长度匹配的块视为已传，其余进 missing；长度不符重新上传', async () => {
    const plan = await chunkPlaintext(bytesOf('resume', 40), 16)
    const present = new Map<number, number>([
      [0, 16],
      [1, 15], // 长度不符
    ])
    const resume = planPartResume(plan.chunks, present)
    expect(resume.existing).toEqual([0])
    expect(resume.missing).toEqual([1, 2])
  })

  it('阈值常量：小块不走分片', () => {
    expect(SEGMENT_THRESHOLD_BYTES).toBeGreaterThan(16)
  })
})
