import { describe, expect, it } from 'vitest'

import { createT } from '../src/i18n/strings'
import { diagnosisText, peerFailureLines, syncErrorReason } from '../src/ui/common'

import {
  classifyFailure,
  isValidAddress,
  normalizeAddress,
  normalizeErrorCode,
  peerConnectionState,
  recordPeerDiagnosis,
  type PeerDiagnosisState,
} from '../src/core/diagnosis'

describe('diagnosis codes', () => {
  it('把传输/HTTP/配对错误归到稳定分类码，HTTP 状态码保留', () => {
    expect(normalizeErrorCode('timeout')).toBe('timeout')
    expect(normalizeErrorCode('network')).toBe('unreachable')
    expect(normalizeErrorCode('closed')).toBe('unreachable')
    expect(normalizeErrorCode('http-404')).toBe('http-404')
    expect(normalizeErrorCode('http-502')).toBe('http-502')
    expect(normalizeErrorCode('not-bz-sync')).toBe('not-bz-sync')
    expect(normalizeErrorCode('protocol-mismatch')).toBe('protocol-mismatch')
    expect(normalizeErrorCode('pair-protocol-mismatch')).toBe('protocol-mismatch')
    expect(normalizeErrorCode('device-mismatch')).toBe('device-mismatch')
    expect(normalizeErrorCode('pair-device-mismatch')).toBe('device-mismatch')
    expect(normalizeErrorCode('pair-code-wrong')).toBe('pair-code-wrong')
    expect(normalizeErrorCode('pair-code-expired')).toBe('pair-code-expired')
    expect(normalizeErrorCode('pair-session-expired')).toBe('pair-code-expired')
    expect(normalizeErrorCode('too-many-attempts')).toBe('too-many-attempts')
    expect(normalizeErrorCode('unauthorized')).toBe('unauthorized')
    expect(normalizeErrorCode('bad-envelope')).toBe('encryption-failed')
    expect(normalizeErrorCode('encryption-mismatch')).toBe('encryption-failed')
    expect(normalizeErrorCode(new Error('timeout'))).toBe('timeout')
    expect(classifyFailure({ code: 'http-405', message: 'whatever' })).toBe('http-405')
    expect(classifyFailure(new Error('EACCES /private/note.md'))).toBe('unknown')
    expect(classifyFailure('token-abc-secret /Users/me/note.md')).toBe('unknown')
  })

  it('地址必须是 host:port（IPv4 严格 / 主机名兼容），去掉协议头与尾斜杠后归一', () => {
    for (const good of ['192.168.1.5:8747', '10.0.0.1:1024', '127.0.0.1:8747', 'example.local:8747', 'my-pc:8747', 'http://192.168.1.5:8747/', ' 192.168.1.5:8747 ']) {
      expect(isValidAddress(good), good).toBe(true)
    }
    for (const bad of ['', '192.168.1.5', ':8747', '192.168.1.5:', '192.168.1.5:0', '192.168.1.5:65536', '192.168.1.5:abc', '192.168.1.256:8747', '192.168.1.05:8747', '192.168.1.5:8747/api', 'http://[::1]:8747', '::1:8747', 'example..local:8747', '-bad.local:8747']) {
      expect(isValidAddress(bad), bad).toBe(false)
    }
    expect(normalizeAddress(' http://192.168.1.5:8747/ ')).toBe('192.168.1.5:8747')
    expect(normalizeAddress('not an address')).toBe('')
  })

  it('逐设备成功/失败互不覆盖，设备行状态按最新时间与同步中优先', () => {
    const peer: PeerDiagnosisState = {}
    expect(peerConnectionState(peer)).toBe('never')
    recordPeerDiagnosis(peer, { ok: true, code: 'ok', at: 100 })
    expect(peer).toEqual({ lastSuccessAt: 100 })
    expect(peerConnectionState(peer)).toBe('ok')
    recordPeerDiagnosis(peer, { ok: false, code: 'timeout', at: 200 })
    expect(peer).toEqual({ lastSuccessAt: 100, lastFailure: { code: 'timeout', at: 200 } })
    expect(peerConnectionState(peer)).toBe('failed')
    expect(peerConnectionState(peer, true)).toBe('syncing')
    recordPeerDiagnosis(peer, { ok: true, code: 'ok', at: 300 })
    expect(peer).toEqual({ lastSuccessAt: 300, lastFailure: { code: 'timeout', at: 200 } })
    expect(peerConnectionState(peer)).toBe('ok')
    recordPeerDiagnosis(peer, { ok: false, code: 'http-502', at: 300 })
    expect(peerConnectionState(peer)).toBe('failed')
    const other: PeerDiagnosisState = {}
    recordPeerDiagnosis(other, { ok: false, code: 'address-invalid', at: 5 })
    expect(peerConnectionState(other)).toBe('failed')
    expect(other.lastSuccessAt).toBeUndefined()
  })

  it('所有静态规范分类码 normalize 往返幂等（包含 encryption-failed）', () => {
    const codes = [
      'ok',
      'address-invalid',
      'timeout',
      'unreachable',
      'not-bz-sync',
      'protocol-mismatch',
      'device-mismatch',
      'pair-code-wrong',
      'pair-code-expired',
      'too-many-attempts',
      'unauthorized',
      'encryption-failed',
      'unknown',
    ] as const
    for (const code of codes) {
      expect(normalizeErrorCode(code), code).toBe(code)
      expect(normalizeErrorCode(normalizeErrorCode(code)), code).toBe(code)
    }
    // 原始错误仍归一到规范码，且二次归一不再降级
    expect(normalizeErrorCode('bad-envelope')).toBe('encryption-failed')
    expect(normalizeErrorCode(normalizeErrorCode('bad-envelope'))).toBe('encryption-failed')
    expect(normalizeErrorCode(normalizeErrorCode('encryption-mismatch'))).toBe('encryption-failed')
    expect(normalizeErrorCode('http-405')).toBe('http-405')
    expect(normalizeErrorCode(normalizeErrorCode('http-405'))).toBe('http-405')
  })

  it('诊断文案不裸出内部错误码，HTTP 状态码带进用户文案', () => {
    const t = createT('zh')
    const unreachable = diagnosisText(t, classifyFailure(new Error('network')))
    expect(unreachable).toContain('连不上')
    expect(unreachable).not.toContain('network')
    expect(diagnosisText(t, 'http-405')).toContain('405')
    expect(diagnosisText(t, 'encryption-failed')).toContain('加密')
    expect(diagnosisText(t, 'pair-code-expired')).toContain('过期')
  })

  it('锁忙在同步错误文案里用独立「另一场同步正在进行」中英文案，不显示连接失败/原因未知', () => {
    const zh = createT('zh')
    const en = createT('en')
    for (const code of ['busy', 'peer-busy']) {
      expect(syncErrorReason(zh, code)).toBe('另一场同步正在进行')
      expect(syncErrorReason(en, code)).toBe('Another sync is running')
    }
    expect(syncErrorReason(zh, 'unauthorized')).toContain('令牌失效')
    expect(syncErrorReason(en, 'unauthorized')).toContain('Token')
    expect(syncErrorReason(zh, 'http-502')).toContain('502')
  })

  it('设备行选择：本次结果不早于旧失败时只显示本次；新失败晚于旧本次结果时显示新失败', () => {
    const old = { code: 'timeout' as const, at: 100 }
    expect(peerFailureLines({ lastFailure: old })).toEqual({ persisted: old })
    expect(peerFailureLines({})).toEqual({})
    expect(peerFailureLines({ lastFailure: old }, { ok: false, code: 'timeout', at: 100 })).toEqual({
      current: { ok: false, code: 'timeout', at: 100 },
    })
    expect(peerFailureLines({ lastFailure: old }, { ok: true, code: 'ok', at: 120 })).toEqual({
      current: { ok: true, code: 'ok', at: 120 },
    })
    // 测试成功后自动同步又失败：新失败的时间更晚，不能被旧的“本次成功”遮住
    expect(peerFailureLines({ lastFailure: { code: 'unreachable', at: 200 } }, { ok: true, code: 'ok', at: 120 })).toEqual({
      persisted: { code: 'unreachable', at: 200 },
    })
    // 同毫秒内旧失败也不早于本次结果 → 本次优先；更早的本次结果不抑制更新的失败
    expect(peerFailureLines({ lastFailure: old }, { ok: true, code: 'ok', at: 99 })).toEqual({ persisted: old })
  })
})
