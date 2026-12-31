import { afterEach, describe, expect, it } from 'vitest'

import {
  _resetClockForTests,
  clockSeenAt,
  clockSuspect,
  noteSeen,
  noteServerDateHeader,
  noteServerTime,
  seedClock,
  trustedNow,
} from '../src/license/trusted-clock'

afterEach(() => _resetClockForTests())

describe('可信时间高水位', () => {
  it('时间只增不减：回拨系统钟不把高水位拉回去', () => {
    noteSeen(1_700_000_100_000)
    expect(trustedNow(1_700_000_000_000)).toBe(1_700_000_100_000)
    expect(trustedNow(1_700_000_200_000)).toBe(1_700_000_200_000)
  })

  it('seedClock 只增：旧值不覆盖新值', () => {
    noteSeen(1_700_000_100_000)
    seedClock(1_700_000_000_000)
    expect(clockSeenAt()).toBe(1_700_000_100_000)
    seedClock(1_700_000_900_000)
    expect(clockSeenAt()).toBe(1_700_000_900_000)
  })

  it('服务器时间把高水位往上顶，不往下拉', () => {
    noteSeen(1_700_000_100_000)
    noteServerTime(1_699_000_000_000, 1_700_000_100_000)
    expect(clockSeenAt()).toBe(1_700_000_100_000)
    noteServerTime(1_700_000_900_000, 1_700_000_100_000)
    expect(clockSeenAt()).toBe(1_700_000_900_000)
  })

  it('本地时间明显落后判为 suspect', () => {
    noteSeen(1_700_002_000_000)
    expect(clockSuspect(1_700_000_000_000)).toBe(true)
    expect(clockSuspect(1_700_002_000_000)).toBe(false)
  })

  it('Date 响应头解析失败不记时间', () => {
    noteServerDateHeader({ date: 'not-a-date' }, 1_700_000_000_000)
    expect(clockSeenAt()).toBe(0)
    noteServerDateHeader({ Date: 'Wed, 01 Jan 2025 00:00:00 GMT' }, 1_700_000_000_000)
    expect(clockSeenAt()).toBeGreaterThan(0)
  })
})
