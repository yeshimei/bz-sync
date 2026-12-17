import { describe, expect, it } from 'vitest'

import { failureKindOfCode, syncFailureKind } from '../src/core/failure-kind'

function coded(code: string, message = code) {
  return { code, message }
}

describe('sync failure kinds (N1)', () => {
  it('locks busy is never a connection failure', () => {
    expect(syncFailureKind(coded('busy'))).toBe('busy')
    expect(syncFailureKind(coded('peer-busy'))).toBe('busy')
    expect(syncFailureKind(new Error('busy'))).toBe('busy')
    expect(syncFailureKind(new Error('peer-busy'))).toBe('busy')
    expect(failureKindOfCode('busy')).toBe('busy')
    expect(failureKindOfCode('peer-busy')).toBe('busy')
  })

  it('data-plane and local apply/write errors are data kind, not connection failures', () => {
    for (const code of [
      'offset-mismatch',
      'size-mismatch',
      'invalid-total',
      'hash-mismatch',
      'file-too-large',
      'bad-path',
      'path-not-syncable',
      'collection-unknown',
      'server-error',
      'disk-full',
      'ENOSPC: disk full',
    ]) {
      expect(syncFailureKind(coded(code)), code).toBe('data')
      expect(syncFailureKind(new Error(code)), code).toBe('data')
      // 同步错误带 HTTP status 不应把数据面码改判成 http-5xx 连接失败
      expect(syncFailureKind({ code, status: 500, message: code }), code).toBe('data')
      expect(failureKindOfCode(code), code).toBe('data')
    }
  })

  it('connection/authentication errors remain connection kind', () => {
    for (const code of [
      'timeout',
      'network',
      'unreachable',
      'unauthorized',
      'encryption-failed',
      'protocol-mismatch',
      'device-mismatch',
      'too-many-attempts',
      'address-invalid',
      'not-bz-sync',
      'http-401',
      'http-429',
      'http-502',
      'pair-code-wrong',
      'pair-code-expired',
    ]) {
      expect(syncFailureKind(coded(code)), code).toBe('connection')
      expect(syncFailureKind(new Error(code)), code).toBe('connection')
      expect(failureKindOfCode(code), code).toBe('connection')
    }
  })
})
