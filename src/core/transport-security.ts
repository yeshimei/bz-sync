/**
 * 传输安全策略（审计项 7：TLS 或强告警；审计项 14：禁 http 传凭据）。
 *
 * 纯策略判断，不发起网络请求：
 * - 明文方案（http / ws）在非回环地址上一律视为不安全；回环明文仅在显式开发例外下放行；
 * - 携带敏感凭据时，明文非回环直接拒绝（insecure-credential-transport）；
 * - TLS 就绪判断：证书与私钥同时配齐才认为可启用 wss/https；缺一侧给出强告警原因；
 * - 所有判定结果只含稳定码与固定文案，不含 URL 凭据 / 令牌 / 路径。
 */

export type TransportScheme = 'http' | 'https' | 'ws' | 'wss' | 'unknown'

export type SecurityReason =
  | 'secure-tls'
  | 'loopback-plaintext'
  | 'plaintext-non-loopback'
  | 'unknown-scheme'
  | 'missing-tls-cert'
  | 'missing-tls-key'

export class TransportSecurityError extends Error {
  readonly code: string
  constructor(code: string, message?: string) {
    super(message ?? code)
    this.name = 'TransportSecurityError'
    this.code = code
  }
}

export interface TransportAssessment {
  scheme: TransportScheme
  secure: boolean
  loopback: boolean
  /** 是否应阻止建立连接 / 发送凭据。 */
  block: boolean
  reason: SecurityReason
  /** 面向 UI 的强告警文案 key（走 i18n；这里只给稳定标识）。 */
  warningKey: string
}

export interface TransportSecurityOptions {
  /** 显式允许回环明文（仅可信开发环境）；默认 false。 */
  allowLoopbackHttp?: boolean
  /** 强制 TLS：非 TLS 一律阻止（默认 false，保持本机/已有测试可用）。 */
  requireTls?: boolean
}

export interface TlsConfig {
  cert?: string
  key?: string
  passphrase?: string
}

/** 解析出 scheme 与 host（不依赖 URL 构造器，容忍 host:port 裸地址）。 */
export function parseSchemeHost(rawUrl: string): { scheme: TransportScheme; host: string } {
  const text = String(rawUrl ?? '').trim()
  const match = /^([a-z][a-z0-9+.]*):\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(text)
  if (!match) return { scheme: 'unknown', host: '' }
  const scheme = match[1]!.toLowerCase()
  const host = (match[2] ?? '').toLowerCase()
  const known: TransportScheme[] = ['http', 'https', 'ws', 'wss']
  return { scheme: (known.includes(scheme as TransportScheme) ? scheme : 'unknown') as TransportScheme, host }
}

/** 回环判断：127.0.0.0/8、::1、localhost。 */
export function isLoopbackHost(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (clean === 'localhost' || clean === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean)
}

function schemeIsSecure(scheme: TransportScheme): boolean {
  return scheme === 'https' || scheme === 'wss'
}

function schemeIsPlaintext(scheme: TransportScheme): boolean {
  return scheme === 'http' || scheme === 'ws'
}

/**
 * 评估一条传输地址的安全级别。
 * 不抛错，返回评估结果；是否阻止由 `block` 与调用场景（是否带凭据）决定。
 */
export function assessTransport(rawUrl: string, opts: TransportSecurityOptions = {}): TransportAssessment {
  const { scheme, host } = parseSchemeHost(rawUrl)
  if (scheme === 'unknown') {
    return { scheme, secure: false, loopback: false, block: true, reason: 'unknown-scheme', warningKey: 'security.unknownScheme' }
  }
  const loopback = isLoopbackHost(host)
  if (schemeIsSecure(scheme)) {
    return { scheme, secure: true, loopback, block: false, reason: 'secure-tls', warningKey: '' }
  }
  if (schemeIsPlaintext(scheme)) {
    if (loopback) {
      const allowed = opts.allowLoopbackHttp === true
      return {
        scheme,
        secure: false,
        loopback: true,
        block: !allowed && opts.requireTls === true,
        reason: 'loopback-plaintext',
        warningKey: 'security.loopbackPlaintext',
      }
    }
    // 非回环明文：不安全；requireTls 时阻止，否则交由凭据场景强校验。
    return {
      scheme,
      secure: false,
      loopback: false,
      block: opts.requireTls === true,
      reason: 'plaintext-non-loopback',
      warningKey: 'security.plaintextNonLoopback',
    }
  }
  return { scheme, secure: false, loopback, block: true, reason: 'unknown-scheme', warningKey: 'security.unknownScheme' }
}

/**
 * 凭据传输强校验：明文非回环且未显式开发例外 → 抛 insecure-credential-transport。
 * 回环明文即使带凭据也放行（本机配对/测试口径）；TLS 直接放行。
 */
export function assertCredentialTransport(rawUrl: string, opts: TransportSecurityOptions = {}): void {
  const assessment = assessTransport(rawUrl, opts)
  if (assessment.secure) return
  if (assessment.loopback && opts.allowLoopbackHttp === true) return
  if (assessment.reason === 'plaintext-non-loopback') {
    throw new TransportSecurityError('insecure-credential-transport', 'credentials must not travel over plaintext non-loopback')
  }
  if (assessment.block) {
    throw new TransportSecurityError(assessment.reason, assessment.reason)
  }
}

/** TLS 就绪：证书与私钥同时配齐（passphrase 可选）。缺一侧返回原因。 */
export function tlsReadiness(config: TlsConfig | undefined): { ready: boolean; reason: SecurityReason | null } {
  const cert = String(config?.cert ?? '').trim()
  const key = String(config?.key ?? '').trim()
  if (!cert && !key) return { ready: false, reason: null }
  if (!cert) return { ready: false, reason: 'missing-tls-cert' }
  if (!key) return { ready: false, reason: 'missing-tls-key' }
  return { ready: true, reason: null }
}

/** 归一 TLS 配置：去除空白；证书与私钥缺一即整体视为未配齐（避免半配启用）。 */
export function normalizeTlsConfig(raw: unknown): TlsConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  const cert = typeof value.cert === 'string' ? value.cert.trim() : ''
  const key = typeof value.key === 'string' ? value.key.trim() : ''
  const passphrase = typeof value.passphrase === 'string' ? value.passphrase.trim() : ''
  if (!cert || !key) return undefined
  return {
    cert,
    key,
    ...(passphrase ? { passphrase } : {}),
  }
}
