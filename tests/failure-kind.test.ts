import { describe, expect, it } from 'vitest'

import { failureKindOfCode, syncFailureKind } from '../src/core/failure-kind'
import { PeerClient, SyncHttpError } from '../src/platform/client'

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

  it('G2: arbitrary 5xx error text is data, never connection by substring heuristics; exact codes stay connection', () => {
    for (const text of [
      'disk full while writing to network share',
      'apply failed: upstream timeout',
      'EACCES: permission denied, write /network share/note.md',
      'ENOSPC: disk full',
    ]) {
      expect(syncFailureKind(new SyncHttpError(text, 500)), text).toBe('data')
      expect(syncFailureKind(coded(text)), text).toBe('data')
      expect(syncFailureKind({ code: text, message: text, status: 500 }), text).toBe('data')
      expect(failureKindOfCode(text), text).toBe('data')
    }
    for (const code of ['timeout', 'network', 'unauthorized', 'http-502', 'http-429', 'closed']) {
      expect(syncFailureKind(new SyncHttpError(code, 500)), code).toBe('connection')
      expect(failureKindOfCode(code), code).toBe('connection')
    }
    const marked = new SyncHttpError('timeout', 500)
    marked.dataPlane = true
    expect(syncFailureKind(marked)).toBe('data')
  })

  it('G2: client marks parsed 5xx JSON errors as dataPlane even when text contains timeout/network; non-JSON http-502 stays connection', async () => {
    const clientFor = (status: number, text: string): PeerClient =>
      new PeerClient({
        address: '127.0.0.1:8747',
        token: 'token',
        deviceId: 'device-a',
        deviceName: 'A',
        platform: 'desktop',
        encryption: false,
        http: async () => ({ status, text }),
      })
    const disk = await clientFor(500, JSON.stringify({ error: 'disk full while writing to network share' })).ping().catch((error: unknown) => error)
    expect(disk).toBeInstanceOf(SyncHttpError)
    expect((disk as SyncHttpError).code).toBe('disk full while writing to network share')
    expect((disk as SyncHttpError).dataPlane).toBe(true)
    expect(syncFailureKind(disk)).toBe('data')

    const timeout = await clientFor(500, JSON.stringify({ error: 'apply failed: upstream timeout' })).ping().catch((error: unknown) => error)
    expect((timeout as SyncHttpError).dataPlane).toBe(true)
    expect(syncFailureKind(timeout)).toBe('data')

    const literal = await clientFor(500, JSON.stringify({ error: 'timeout' })).ping().catch((error: unknown) => error)
    expect((literal as SyncHttpError).dataPlane).toBe(true)
    expect(syncFailureKind(literal)).toBe('data')

    const gateway = await clientFor(502, 'bad gateway').ping().catch((error: unknown) => error)
    expect((gateway as SyncHttpError).code).toBe('http-502')
    expect((gateway as SyncHttpError).dataPlane).toBe(false)
    expect(syncFailureKind(gateway)).toBe('connection')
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
