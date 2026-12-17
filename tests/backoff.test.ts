import { describe, expect, it } from 'vitest'

import { backoffDelay, isUnrecoverableCode } from '../src/core/backoff'

describe('backoffDelay', () => {
  it('中位随机数下按 5s→10s→20s… 增长，封顶 5min', () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((failures) => backoffDelay(failures, () => 0.5))
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000])
  })

  it('随机数落在 ±20% 内，最终值绝不超过 5min；非法档位归到第一档', () => {
    for (const [failures, base] of [[1, 5_000], [2, 10_000], [3, 20_000], [4, 40_000], [5, 80_000], [6, 160_000], [7, 300_000], [50, 300_000], [1e9, 300_000]] as const) {
      for (const roll of [0, 0.25, 0.5, 0.75, 1]) {
        const delay = backoffDelay(failures, () => roll)
        const expected = Math.min(Math.round(base * (0.8 + roll * 0.4)), 300_000)
        // 未封顶时在 ±20% 区间内；封顶时停在 5min，仍不低于该档的 -20%
        expect(delay, `${failures}/${roll}`).toBe(expected)
        expect(delay, `${failures}/${roll}`).toBeLessThanOrEqual(300_000)
        if (roll === 0) expect(delay).toBe(Math.round(base * 0.8))
      }
    }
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
