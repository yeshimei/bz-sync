import { describe, expect, it } from 'vitest'

import {
  RelayFallback,
  classifyRelayError,
  normalizeSignalUrls,
  normalizeTurnUrls,
  planRelayCandidates,
  toIceServers,
} from '../src/platform/relay-fallback'

describe('多中继候选规划（审计项 6）', () => {
  it('信号 broker 在前，TURN 兜底在后，凭据只挂 TURN 候选', () => {
    const candidates = planRelayCandidates(
      ['wss://relay.a.example', 'ws://relay.b.example'],
      { urls: ['turns://turn.example:3478'], username: 'u1', credential: 'secret' },
    )
    expect(candidates.map((c) => c.kind)).toEqual(['signal', 'signal', 'turn'])
    const turn = candidates.find((c) => c.kind === 'turn')!
    expect(turn.username).toBe('u1')
    expect(turn.credential).toBe('secret')
    expect(candidates[0]!.credential).toBeUndefined()
  })

  it('归一化丢弃非法 scheme 并去重', () => {
    expect(normalizeSignalUrls(['wss://a.example', 'http://b.example', 'wss://a.example'])).toEqual(['wss://a.example'])
    expect(normalizeTurnUrls(['turns://t.example', 'ws://bad.example'])).toEqual(['turns://t.example'])
  })
})

describe('失败分类（审计项 6）', () => {
  it('按错误码/名归类到稳定失败码', () => {
    expect(classifyRelayError({ code: 'ETIMEDOUT' })).toBe('timeout')
    expect(classifyRelayError({ name: 'Unauthorized' })).toBe('auth')
    expect(classifyRelayError({ code: '403' })).toBe('auth')
    expect(classifyRelayError({ code: 'Rejected' })).toBe('rejected')
    expect(classifyRelayError({ code: 'ECONNREFUSED' })).toBe('unreachable')
    expect(classifyRelayError(new Error('weird'))).toBe('unknown')
  })
})

describe('中继回退调度（审计项 6）', () => {
  it('按顺序回退，失败记录后推进；全部失败判定 allFailed', () => {
    const candidates = planRelayCandidates(['wss://a.example', 'wss://b.example'], { urls: ['turns://t.example'] })
    const fb = new RelayFallback(candidates)
    expect(fb.current()!.url).toBe('wss://a.example')
    expect(fb.recordCurrentFailure('unreachable')!.url).toBe('wss://b.example')
    expect(fb.recordCurrentFailure('timeout')!.url).toBe('turns://t.example')
    expect(fb.recordCurrentFailure('auth')).toBeNull()
    expect(fb.allFailed()).toBe(true)
  })

  it('成功后游标回到成功候选，清除失败记录', () => {
    const fb = new RelayFallback(planRelayCandidates(['wss://a.example', 'wss://b.example'], undefined))
    fb.recordFailure(0, 'unreachable')
    fb.success(1)
    expect(fb.current()!.url).toBe('wss://b.example')
    expect(fb.failureOf(1)).toBeUndefined()
  })
})

describe('ICE 配置导出（审计项 6）', () => {
  it('只导出 TURN 候选并携带凭据，信号 broker 不进 iceServers', () => {
    const candidates = planRelayCandidates(['wss://a.example'], {
      urls: ['turns://t.example:3478'],
      username: 'u',
      credential: 'secret',
    })
    const ice = toIceServers(candidates)
    expect(ice).toEqual([{ urls: 'turns://t.example:3478', username: 'u', credential: 'secret' }])
  })
})
