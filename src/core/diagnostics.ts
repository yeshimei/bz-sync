/** 脱敏诊断导出：只输出白名单字段，错误只保留分类码，不含 token/配对码/secret/笔记正文/敏感路径。 */
import { normalizeErrorCode, type DiagnosisCode } from './diagnosis'
import type { Platform } from './types'

export const DIAGNOSTICS_FORMAT = 'bz-sync-diagnostics'
export const DIAGNOSTICS_SCHEMA_VERSION = 1
export const MAX_ERROR_SUMMARIES = 50
export const MAX_NAME_LENGTH = 64

export interface DiagnosticAddress {
  name: string
  address: string
  usable: boolean
  reason?: string
}

export interface DiagnosticPeer {
  name: string
  platform?: Platform
  address?: string
  transport?: string
  lastSyncAt?: number
  lastSuccessAt?: number
  lastFailure?: { code: string; at: number }
}

export interface DiagnosticErrorInput {
  at: number
  peerName?: string
  detail?: string
  code?: string
}

export interface DiagnosticsInput {
  generatedAt: number
  version: string
  platform: Platform
  os?: string
  port: number
  serverEnabled: boolean
  serverRunning: boolean
  wsEnabled: boolean
  discoveryEnabled: boolean
  encryption: boolean
  autoSync: boolean
  syncIntervalSec: number
  deviceName?: string
  addresses: DiagnosticAddress[]
  peers: DiagnosticPeer[]
  errors: DiagnosticErrorInput[]
  serverError?: string
}

export interface DiagnosticsOutput {
  markdown: string
  json: string
}

export interface DiagnosticsPeerSnapshot {
  name: string
  platform?: Platform
  address?: string
  transport?: string
  lastSyncAt?: number
  lastSuccessAt?: number
  lastFailure?: { code: DiagnosisCode; at: number }
}

export interface DiagnosticsSnapshot {
  format: typeof DIAGNOSTICS_FORMAT
  schemaVersion: number
  generatedAt: number
  plugin: { version: string; platform: Platform; os?: string; deviceName?: string }
  server: {
    serverEnabled: boolean
    serverRunning: boolean
    port: number
    wsEnabled: boolean
    discoveryEnabled: boolean
    encryption: boolean
    autoSync: boolean
    syncIntervalSec: number
  }
  addresses: DiagnosticAddress[]
  peers: DiagnosticsPeerSnapshot[]
  recentErrors: Array<{ at: number; peer?: string; code: DiagnosisCode }>
  serverError?: DiagnosisCode
}

/** 只接受字符串/数字/布尔，避免任意对象被 [object Object] 字符串化。 */
function rawText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** 把控制字符换成空格（不用含控制字符的正则，避免 lint 报 no-control-regex）。 */
function stripControls(text: string): string {
  let out = ''
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    out += code < 32 || code === 127 ? ' ' : char
  }
  return out
}

export function sanitizeText(value: unknown, max = MAX_NAME_LENGTH): string {
  return stripControls(rawText(value)).replace(/\s+/g, ' ').trim().slice(0, max)
}

/** bz-sync-diagnostics-YYYYMMDD-HHMMSS-mmm（本地时间；md/json 共用） */
export function diagnosticsBaseName(ts: number): string {
  const date = new Date(ts)
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `bz-sync-diagnostics-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
}

const ALLOWED_REASONS = new Set(['loopback', 'link-local', 'not-private', 'virtual', 'not-ipv4'])

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 错误摘要只保留分类码；具体错误长文（可能含路径/正文）不进入导出。 */
function safeErrorCode(value: unknown): DiagnosisCode {
  const code = normalizeErrorCode(value)
  return code === 'ok' ? 'unknown' : code
}

/** 地址只保留 host:port 形状；带空白/控制字符/路径/杂项的整条丢弃，避免夹带 token。 */
function safeAddress(value: unknown): string {
  const raw = stripControls(rawText(value)).trim()
  if (!raw || raw.length > 80) return ''
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?:\d{1,5}$/.test(raw) ? raw : ''
}

function stamp(ts: number | undefined): string {
  return typeof ts === 'number' ? new Date(ts).toISOString() : '—'
}

function renderMarkdown(snapshot: DiagnosticsSnapshot): string {
  const lines: string[] = []
  const { server, plugin } = snapshot
  lines.push('# bz sync diagnostics', '')
  lines.push(`- Generated: ${stamp(snapshot.generatedAt)}`)
  lines.push(`- Plugin version: ${plugin.version}`)
  lines.push(`- Platform: ${plugin.platform}`)
  if (plugin.os) lines.push(`- OS: ${plugin.os}`)
  if (plugin.deviceName) lines.push(`- Device name: ${plugin.deviceName}`)
  lines.push('', '## Server', '')
  lines.push(`- Server enabled: ${server.serverEnabled ? 'yes' : 'no'}`)
  lines.push(`- Server running: ${server.serverRunning ? 'yes' : 'no'}`)
  lines.push(`- Port: ${server.port}`)
  lines.push(`- WebSocket: ${server.wsEnabled ? 'on' : 'off'}`)
  lines.push(`- Discovery: ${server.discoveryEnabled ? 'on' : 'off'}`)
  lines.push(`- Encrypted transport: ${server.encryption ? 'on' : 'off'}`)
  lines.push(`- Auto sync: ${server.autoSync ? 'on' : 'off'}`)
  lines.push(`- Sync interval (seconds): ${server.syncIntervalSec}`)
  if (snapshot.serverError) lines.push(`- Server error: ${snapshot.serverError}`)
  lines.push('', '## LAN addresses', '')
  if (snapshot.addresses.length === 0) lines.push('- None')
  for (const address of snapshot.addresses) {
    lines.push(`- ${address.name} · ${address.address}${address.usable ? '' : ` (excluded: ${address.reason ?? 'unknown'})`}`)
  }
  lines.push('', '## Devices', '')
  if (snapshot.peers.length === 0) lines.push('- None')
  for (const peer of snapshot.peers) {
    lines.push(`### ${peer.name}`)
    lines.push(`- Platform: ${peer.platform ?? 'unknown'}`)
    if (peer.address) lines.push(`- Address: ${peer.address}`)
    if (peer.transport) lines.push(`- Transport: ${peer.transport}`)
    if (typeof peer.lastSuccessAt === 'number') lines.push(`- Last success: ${stamp(peer.lastSuccessAt)}`)
    if (peer.lastFailure) lines.push(`- Last failure: ${peer.lastFailure.code} (${stamp(peer.lastFailure.at)})`)
    if (typeof peer.lastSyncAt === 'number') lines.push(`- Last sync: ${stamp(peer.lastSyncAt)}`)
    lines.push('')
  }
  lines.push('## Recent errors', '')
  if (snapshot.recentErrors.length === 0) lines.push('- None')
  for (const error of snapshot.recentErrors) {
    lines.push(`- ${stamp(error.at)} · ${error.peer ?? 'unknown'} · ${error.code}`)
  }
  return lines.join('\n') + '\n'
}

export function buildDiagnostics(input: DiagnosticsInput): DiagnosticsOutput {
  const snapshot: DiagnosticsSnapshot = {
    format: DIAGNOSTICS_FORMAT,
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    generatedAt: input.generatedAt,
    plugin: {
      version: sanitizeText(input.version, 32),
      platform: input.platform === 'mobile' ? 'mobile' : 'desktop',
      ...(input.os ? { os: sanitizeText(input.os, 24) } : {}),
      ...(input.deviceName ? { deviceName: sanitizeText(input.deviceName, MAX_NAME_LENGTH) } : {}),
    },
    server: {
      serverEnabled: input.serverEnabled,
      serverRunning: input.serverRunning,
      port: Number.isFinite(input.port) ? input.port : 0,
      wsEnabled: input.wsEnabled,
      discoveryEnabled: input.discoveryEnabled,
      encryption: input.encryption,
      autoSync: input.autoSync,
      syncIntervalSec: Number.isFinite(input.syncIntervalSec) ? input.syncIntervalSec : 0,
    },
    addresses: input.addresses.map((address) => {
      const entry: DiagnosticAddress = {
        name: sanitizeText(address.name, MAX_NAME_LENGTH),
        address: sanitizeText(address.address, 80),
        usable: Boolean(address.usable),
      }
      if (!entry.usable && address.reason && ALLOWED_REASONS.has(address.reason)) entry.reason = address.reason
      return entry
    }),
    peers: input.peers.map((peer) => {
      const entry: DiagnosticsPeerSnapshot = { name: sanitizeText(peer.name, MAX_NAME_LENGTH) }
      if (peer.platform === 'desktop' || peer.platform === 'mobile') entry.platform = peer.platform
      const address = safeAddress(peer.address)
      if (address) entry.address = address
      const transport = sanitizeText(peer.transport, 16)
      if (transport) entry.transport = transport
      const lastSyncAt = finiteOrUndefined(peer.lastSyncAt)
      if (lastSyncAt !== undefined) entry.lastSyncAt = lastSyncAt
      const lastSuccessAt = finiteOrUndefined(peer.lastSuccessAt)
      if (lastSuccessAt !== undefined) entry.lastSuccessAt = lastSuccessAt
      if (peer.lastFailure) {
        const at = finiteOrUndefined(peer.lastFailure.at)
        if (at !== undefined) entry.lastFailure = { code: safeErrorCode(peer.lastFailure.code), at }
      }
      return entry
    }),
    recentErrors: input.errors
      .map((error, index) => ({
        at: finiteOrUndefined(error.at) ?? 0,
        index,
        peer: sanitizeText(error.peerName, MAX_NAME_LENGTH),
        code: safeErrorCode(error.code ?? error.detail),
      }))
      .sort((a, b) => b.at - a.at || b.index - a.index)
      .slice(0, MAX_ERROR_SUMMARIES)
      .map(({ at, peer, code }) => (peer ? { at, peer, code } : { at, code })),
    ...(input.serverError ? { serverError: safeErrorCode(input.serverError) } : {}),
  }
  return { markdown: renderMarkdown(snapshot), json: JSON.stringify(snapshot, null, 2) }
}
