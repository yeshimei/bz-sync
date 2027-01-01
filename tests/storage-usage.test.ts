import { describe, expect, it } from 'vitest'

import { sha256 } from '../src/core/hash'
import type { FileMeta, Manifest } from '../src/core/types'
import {
  checkQuotaFailClosed,
  summarizeDevices,
  summarizeManifest,
} from '../src/platform/storage-usage'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

function manifest(files: Record<string, { content: string | Uint8Array; deleted?: boolean }>, data: Record<string, Record<string, string>> = {}): Manifest {
  const out: Record<string, FileMeta> = {}
  for (const [path, entry] of Object.entries(files)) {
    const bytes = typeof entry.content === 'string' ? utf8(entry.content) : entry.content
    out[path] = { hash: sha256(bytes), size: bytes.length, mtime: 1_700_000_000_000, ...(entry.deleted ? { deleted: true } : {}) }
  }
  return { protocol: 1, deviceId: 'dev0000000000001', deviceName: 'd', platform: 'desktop', hasServer: true, rev: 1, files: out, data, dataDeleted: {} }
}

describe('summarizeManifest / summarizeDevices（条目 9：按 manifest 汇总 sizes）', () => {
  it('汇总文件明文字节与计数，忽略墓碑；记录只计数不计字节', () => {
    const m = manifest(
      { 'a.md': { content: 'hello' }, 'b.bin': { content: new Uint8Array([1, 2, 3, 250]) }, 'gone.md': { content: 'deleted-text', deleted: true } },
      { col: { r1: 'h1', r2: 'h2' } },
    )
    const usage = summarizeManifest(m)
    expect(usage.fileCount).toBe(2)
    expect(usage.recordCount).toBe(2)
    // hello=5, bin=4；墓碑 12 字节不计入
    expect(usage.plaintextBytes).toBe(9)
  })

  it('多设备累加；坏清单/空清单回退零值，不抛错', () => {
    const a = manifest({ 'a.md': { content: 'abc' } })
    const total = summarizeDevices([{ manifest: a }, { manifest: undefined as unknown as Manifest }])
    expect(total.deviceCount).toBe(2)
    expect(total.plaintextBytes).toBe(3)
    expect(summarizeManifest(undefined)).toEqual({ plaintextBytes: 0, fileCount: 0, recordCount: 0 })
  })
})

describe('checkQuotaFailClosed（条目 9：拿不到可靠汇总时 fail-closed）', () => {
  it('未配置配额 → 放行', () => {
    expect(checkQuotaFailClosed({ usedBytes: undefined, pendingBytes: 100, quotaBytes: undefined }).ok).toBe(true)
    expect(checkQuotaFailClosed({ usedBytes: 5, pendingBytes: 100, quotaBytes: 0 }).ok).toBe(true)
  })

  it('已用 + 待上传在保护线内 → 放行；超过 → 拦截 quota-exceeded', () => {
    const ok = checkQuotaFailClosed({ usedBytes: 80, pendingBytes: 5, quotaBytes: 100 })
    expect(ok.ok).toBe(true)
    const blocked = checkQuotaFailClosed({ usedBytes: 86, pendingBytes: 5, quotaBytes: 100 })
    expect(blocked.ok).toBe(false)
    expect(blocked.reason).toBe('quota-exceeded')
    expect(blocked.usedBytes).toBe(86)
  })

  it('fail-closed：配置了配额但 usedBytes 不可用 → 拦截 usage-unavailable，不放行', () => {
    const decision = checkQuotaFailClosed({ usedBytes: undefined, pendingBytes: 1, quotaBytes: 100 })
    expect(decision.ok).toBe(false)
    expect(decision.reason).toBe('usage-unavailable')
    expect(decision.limitBytes).toBe(100)

    const nan = checkQuotaFailClosed({ usedBytes: Number.NaN, pendingBytes: 1, quotaBytes: 100 })
    expect(nan.ok).toBe(false)
    expect(nan.reason).toBe('usage-unavailable')
  })

  it('保护线比例可调；pending 负数按 0 计', () => {
    const decision = checkQuotaFailClosed({ usedBytes: 95, pendingBytes: -10, quotaBytes: 100, guardRatio: 1 })
    expect(decision.ok).toBe(true)
  })
})
