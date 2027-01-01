import { describe, expect, it } from 'vitest'

import { ConnectionRegistry, normalizeWsLimits, DEFAULT_WS_LIMITS } from '../src/platform/ws-limits'

describe('WS 连接上限 / 空闲 / ping-pong（审计项 4）', () => {
  it('达到最大连接数后拒绝新连接', () => {
    const registry = new ConnectionRegistry({ ...DEFAULT_WS_LIMITS, maxConnections: 2 })
    expect(registry.add().accepted).toBe(true)
    expect(registry.add().accepted).toBe(true)
    expect(registry.add().accepted).toBe(false)
    expect(registry.size).toBe(2)
  })

  it('空闲超时回收：入站帧刷新活跃时间', () => {
    let now = 1_000
    const registry = new ConnectionRegistry(
      { ...DEFAULT_WS_LIMITS, idleTimeoutMs: 5_000 },
      () => now,
    )
    const a = registry.add().id
    now = 6_001
    expect(registry.idleTimedOut()).toEqual([a])
    now = 1_000
    registry.touch(a)
    now = 3_000
    expect(registry.idleTimedOut()).toEqual([])
  })

  it('ping 后未回 pong 判失联；收到 pong 清除等待', () => {
    let now = 0
    const registry = new ConnectionRegistry(
      { ...DEFAULT_WS_LIMITS, pongTimeoutMs: 10_000 },
      () => now,
    )
    const a = registry.add().id
    now = 5_000
    registry.markPing(a)
    now = 16_001
    expect(registry.pongTimedOut()).toEqual([a])
    now = 5_000
    registry.markPong(a)
    now = 16_001
    expect(registry.pongTimedOut()).toEqual([])
  })

  it('未鉴权连接超过鉴权超时回收', () => {
    let now = 0
    const registry = new ConnectionRegistry(
      { ...DEFAULT_WS_LIMITS, authTimeoutMs: 10_000 },
      () => now,
    )
    const a = registry.add().id
    const b = registry.add().id
    registry.markAuthed(b)
    now = 15_000
    expect(registry.authTimedOut()).toEqual([a])
  })

  it('remove / drain 清台账，不泄漏', () => {
    const registry = new ConnectionRegistry()
    const a = registry.add().id
    const b = registry.add().id
    registry.remove(a)
    expect(registry.size).toBe(1)
    expect(registry.drain()).toEqual([b])
    expect(registry.size).toBe(0)
  })

  it('归一策略：坏值回落默认并钳到安全区间', () => {
    const limits = normalizeWsLimits({ maxConnections: -1, pingIntervalMs: 999999999 })
    expect(limits.maxConnections).toBe(1)
    expect(limits.pingIntervalMs).toBeLessThanOrEqual(3_600_000)
    expect(normalizeWsLimits(undefined).maxConnections).toBe(DEFAULT_WS_LIMITS.maxConnections)
  })
})
