/** 连接诊断的分类码与地址校验：纯函数，不碰 IO，不把原始错误长文带进持久化或导出。 */
import type { Platform } from './types'

export type DiagnosisCode =
  | 'ok'
  | 'address-invalid'
  | 'timeout'
  | 'unreachable'
  | 'not-bz-sync'
  | 'protocol-mismatch'
  | 'device-mismatch'
  | 'pair-code-wrong'
  | 'pair-code-expired'
  | 'too-many-attempts'
  | 'unauthorized'
  | 'encryption-failed'
  | 'unknown'
  | `http-${number}`

export interface Diagnosis {
  ok: boolean
  code: DiagnosisCode
  at: number
  /** 成功时对端的设备名与平台 */
  deviceName?: string
  platform?: Platform
}

function trimAddress(raw: string): string {
  return raw.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')
}

function validHostname(host: string): boolean {
  if (!host || host.length > 253) return false
  const labels = host.split('.')
  return labels.every((label) => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))
}

export function isValidAddress(raw: string): boolean {
  const value = trimAddress(raw)
  const colon = value.lastIndexOf(':')
  if (colon <= 0) return false
  const host = value.slice(0, colon)
  const portText = value.slice(colon + 1)
  if (!/^\d{1,5}$/.test(portText)) return false
  const port = Number(portText)
  if (port < 1 || port > 65535) return false
  if (host.includes(':')) return false
  const parts = host.split('.')
  if (parts.every((part) => /^\d+$/.test(part))) {
    if (parts.length !== 4) return false
    return parts.every((part) => {
      if (!/^\d{1,3}$/.test(part)) return false
      if (part.length > 1 && part.startsWith('0')) return false
      return Number(part) <= 255
    })
  }
  if (/^[\d.]+$/.test(host)) return false
  return validHostname(host)
}

export function normalizeAddress(raw: string): string {
  const value = trimAddress(raw)
  return isValidAddress(value) ? value : ''
}

const CODE_MAP: Record<string, DiagnosisCode> = {
  ok: 'ok',
  timeout: 'timeout',
  network: 'unreachable',
  unreachable: 'unreachable',
  closed: 'unreachable',
  'not-connected': 'unreachable',
  'ws-unavailable': 'unreachable',
  'not-bz-sync': 'not-bz-sync',
  'bad-json': 'not-bz-sync',
  'not-json': 'not-bz-sync',
  'bad-hello': 'not-bz-sync',
  'protocol-mismatch': 'protocol-mismatch',
  'pair-protocol-mismatch': 'protocol-mismatch',
  'device-mismatch': 'device-mismatch',
  'pair-device-mismatch': 'device-mismatch',
  'pair-code-wrong': 'pair-code-wrong',
  'pair-code-expired': 'pair-code-expired',
  'pair-session-expired': 'pair-code-expired',
  'too-many-attempts': 'too-many-attempts',
  unauthorized: 'unauthorized',
  'token-invalid': 'unauthorized',
  'bad-envelope': 'encryption-failed',
  'encryption-mismatch': 'encryption-failed',
  'encryption-failed': 'encryption-failed',
  'decrypt-failed': 'encryption-failed',
  'crypto-failed': 'encryption-failed',
  'address-invalid': 'address-invalid',
  unknown: 'unknown',
}

function exactConnectionCode(raw: unknown): DiagnosisCode | 'unknown' {
  if (typeof raw === 'number') {
    return raw >= 100 && raw <= 599 ? `http-${Math.trunc(raw)}` : 'unknown'
  }
  if (typeof raw !== 'string') return 'unknown'
  const text = raw.trim()
  const direct = CODE_MAP[text.toLowerCase()]
  if (direct) return direct
  const httpMatch = /^http[-_ ]?(\d{3})$/.exec(text.toLowerCase())
  if (httpMatch?.[1]) return `http-${Number(httpMatch[1])}`
  return 'unknown'
}

/** 只接受 CODE_MAP 精确码或 HTTP 状态码；不对任意 5xx 错误文本做子串关键词启发式。 */
export function classifyExactErrorCode(raw: unknown): DiagnosisCode {
  return exactConnectionCode(raw)
}

/** 任何错误对象/字符串 → 有限分类码；不把原始错误文本当分类返回。 */
export function normalizeErrorCode(raw: unknown): DiagnosisCode {
  if (typeof raw === 'number') {
    return raw >= 100 && raw <= 599 ? `http-${Math.trunc(raw)}` : 'unknown'
  }
  if (typeof raw === 'string') {
    const text = raw.trim()
    const direct = CODE_MAP[text.toLowerCase()]
    if (direct) return direct
    const httpMatch = /^http[-_ ]?(\d{3})$/.exec(text.toLowerCase())
    if (httpMatch?.[1]) return `http-${Number(httpMatch[1])}`
    const lower = text.toLowerCase()
    if (lower === 'unauthorized' || lower.includes('invalid token')) return 'unauthorized'
    if (lower.includes('timed out') || lower.includes('timeout')) return 'timeout'
    if (
      lower.includes('fetch failed') ||
      lower.includes('network') ||
      lower.includes('econnrefused') ||
      lower.includes('econnreset') ||
      lower.includes('enotfound') ||
      lower.includes('ehostunreach') ||
      lower.includes('enetunreach') ||
      lower.includes('socket')
    ) {
      return 'unreachable'
    }
    return 'unknown'
  }
  if (raw && typeof raw === 'object') {
    const value = raw as { code?: unknown; message?: unknown; status?: unknown }
    if (value.code !== undefined) {
      const mapped = normalizeErrorCode(value.code)
      if (mapped !== 'unknown') return mapped
    }
    if (typeof value.status === 'number' && value.status >= 400) return normalizeErrorCode(value.status)
    if (typeof value.message === 'string') return normalizeErrorCode(value.message)
  }
  return 'unknown'
}

export function classifyFailure(error: unknown): DiagnosisCode {
  return normalizeErrorCode(error)
}

export interface PeerDiagnosisState {
  lastFailure?: { code: DiagnosisCode; at: number }
  lastSuccessAt?: number
}

export type PeerConnectionState = 'never' | 'ok' | 'failed' | 'syncing'

/** 设备行状态：同步中 > 最新一次失败 > 有成功记录 > 从未连上。 */
export function peerConnectionState(peer: PeerDiagnosisState, syncing = false): PeerConnectionState {
  if (syncing) return 'syncing'
  if (peer.lastFailure && (peer.lastSuccessAt === undefined || peer.lastFailure.at >= peer.lastSuccessAt)) return 'failed'
  if (peer.lastSuccessAt !== undefined) return 'ok'
  return 'never'
}

/** 成功只更新成功时间，失败只更新失败分类与时间：两份记录互不覆盖。 */
export function recordPeerDiagnosis(
  peer: PeerDiagnosisState,
  result: { ok: boolean; code: DiagnosisCode; at: number },
): void {
  if (result.ok) {
    peer.lastSuccessAt = result.at
    return
  }
  peer.lastFailure = { code: result.code === 'ok' ? 'unknown' : result.code, at: result.at }
}
