import { describe, expect, it } from 'vitest'

import { backoffDelay, isUnrecoverableCode } from '../src/core/backoff'

describe('backoffDelay', () => {
  it('中位随机数下按 5s→10s→20s… 增长，封顶 5min', () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((failures) => backoffDelay(failures, () => 0.5))
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000])
  })

  it('抖动输出按手算字面量落在 ±20% 且封顶 5min；非法档位归到第一档', () => {
    // 手算：档位 base 为 5/10/20/40/80/160/300 秒，roll=0/.25/.5/.75/1 对应系数 0.8/0.9/1.0/1.1/1.2
    const cases: Array<[number, number, number]> = [
      [1, 0, 4_000],
      [1, 0.25, 4_500],
      [1, 0.5, 5_000],
      [1, 0.75, 5_500],
      [1, 1, 6_000],
      [2, 0.25, 9_000],
      [2, 0.75, 11_000],
      [3, 0.25, 18_000],
      [3, 0.75, 22_000],
      [4, 0.25, 36_000],
      [4, 0.75, 44_000],
      [5, 0.25, 72_000],
      [5, 0.75, 88_000],
      [6, 0.25, 144_000],
      [6, 0.75, 176_000],
      [7, 0, 240_000],
      [7, 0.25, 270_000],
      [7, 0.5, 300_000],
      [7, 0.75, 300_000],
      [7, 1, 300_000],
      [50, 0.25, 270_000],
      [50, 1, 300_000],
      [1e9, 0.5, 300_000],
    ]
    for (const [failures, roll, expected] of cases) {
      const delay = backoffDelay(failures, () => roll)
      expect(delay, `${failures}/${roll}`).toBe(expected)
      expect(delay, `${failures}/${roll}`).toBeLessThanOrEqual(300_000)
    }
    expect(backoffDelay(1, () => 1)).toBe(6_000)
    expect(backoffDelay(7, () => 0)).toBe(240_000)
    expect(backoffDelay(7, () => 1)).toBe(300_000)
    expect(backoffDelay(0, () => 0.5)).toBe(5_000)
    expect(backoffDelay(-3, () => 0.5)).toBe(5_000)
    expect(backoffDelay(Number.NaN, () => 0.5)).toBe(5_000)
  })

  it('只有认证/加密/协议/设备身份/限速错误不可恢复，超时/不可达/未知/HTTP 状态仍可重试', () => {
    for (const code of ['unauthorized', 'encryption-failed', 'protocol-mismatch', 'device-mismatch', 'too-many-attempts']) {
      expect(isUnrecoverableCode(code), code).toBe(true)
    }
    for (const code of ['timeout', 'unreachable', 'unknown', 'address-invalid', 'http-401', 'http-502', 'not-bz-sync', 'pair-code-wrong', undefined, '']) {
      expect(isUnrecoverableCode(code), String(code)).toBe(false)
    }
  })
})
