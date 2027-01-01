import { describe, expect, it } from 'vitest'

import {
  assessTransport,
  assertCredentialTransport,
  isLoopbackHost,
  normalizeTlsConfig,
  tlsReadiness,
  TransportSecurityError,
} from '../src/core/transport-security'

describe('传输安全评估（审计项 7）', () => {
  it('TLS 方案视为安全', () => {
    expect(assessTransport('wss://hub.example.com').secure).toBe(true)
    expect(assessTransport('https://hub.example.com').secure).toBe(true)
  })

  it('非回环明文标记不安全；requireTls 时阻止', () => {
    const plain = assessTransport('ws://192.168.1.20')
    expect(plain.secure).toBe(false)
    expect(plain.loopback).toBe(false)
    expect(plain.reason).toBe('plaintext-non-loopback')
    expect(assessTransport('http://192.168.1.20', { requireTls: true }).block).toBe(true)
  })

  it('回环明文仅在显式开发例外下放行', () => {
    const loop = assessTransport('ws://127.0.0.1:8747')
    expect(loop.loopback).toBe(true)
    expect(loop.reason).toBe('loopback-plaintext')
    expect(assessTransport('ws://localhost:8747', { allowLoopbackHttp: true }).block).toBe(false)
  })

  it('未知方案直接阻止', () => {
    expect(assessTransport('ftp://x').block).toBe(true)
    expect(assessTransport('not a url').reason).toBe('unknown-scheme')
  })

  it('回环识别：127/8、::1、localhost', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('127.9.9.9')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('192.168.1.1')).toBe(false)
  })
})

describe('凭据禁明文非回环（审计项 14）', () => {
  it('明文非回环传凭据抛 insecure-credential-transport', () => {
    const check = (url: string): string => {
      try {
        assertCredentialTransport(url)
        return 'no-throw'
      } catch (error) {
        return (error as TransportSecurityError).code
      }
    }
    expect(check('http://192.168.1.20')).toBe('insecure-credential-transport')
    expect(check('ws://192.168.1.20')).toBe('insecure-credential-transport')
  })

  it('TLS 与显式回环开发例外放行', () => {
    expect(() => assertCredentialTransport('wss://hub.example.com')).not.toThrow()
    expect(() => assertCredentialTransport('http://127.0.0.1:8747', { allowLoopbackHttp: true })).not.toThrow()
  })

  it('回环明文未开例外时不抛凭据异常（本机/测试口径）', () => {
    expect(() => assertCredentialTransport('http://127.0.0.1:8747')).not.toThrow()
  })
})

describe('TLS 就绪判断（审计项 7）', () => {
  it('证书与私钥配齐才就绪；缺一侧给出原因', () => {
    expect(tlsReadiness(undefined).ready).toBe(false)
    expect(tlsReadiness({ cert: 'CERT' }).reason).toBe('missing-tls-key')
    expect(tlsReadiness({ key: 'KEY' }).reason).toBe('missing-tls-cert')
    expect(tlsReadiness({ cert: 'CERT', key: 'KEY' }).ready).toBe(true)
  })

  it('归一化剥离空白；半配不产出可用配置', () => {
    expect(normalizeTlsConfig({ cert: '  ', key: '  ' })).toBeUndefined()
    const normalized = normalizeTlsConfig({ cert: ' CERT ', key: ' KEY ', passphrase: ' pw ' })
    expect(normalized?.cert).toBe('CERT')
    expect(normalized?.passphrase).toBe('pw')
  })
})
