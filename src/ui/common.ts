/** UI 公共小件：按钮、卡片、时间格式。 */
import { normalizeErrorCode, type DiagnosisCode, type PeerConnectionState } from '../core/diagnosis'
import type { I18nKey } from '../i18n/strings'
import type { LanAddressReason, LanAddressView } from '../platform/lan-address'

export type T = (key: I18nKey, vars?: Record<string, string | number>) => string

/** 删除批次操作返回 false 后的提示分类：批次仍在（远端不可达/身份协议不符/已裁剪）提示可重试，不存在才是已失效。 */
export function deleteBatchNoticeKey(batchStillPending: boolean): I18nKey {
  return batchStillPending ? 'center.deleteBatch.pending' : 'center.deleteBatch.stale'
}

const ADDRESS_REASON_KEYS: Record<LanAddressReason, I18nKey> = {
  loopback: 'address.reason.loopback',
  'link-local': 'address.reason.link-local',
  'not-private': 'address.reason.not-private',
  virtual: 'address.reason.virtual',
  'not-ipv4': 'address.reason.not-ipv4',
}

/** 「网卡名 · 地址:端口」：地址列表和二维码下拉共用。 */
export function formatLanAddress(view: LanAddressView, port: number): string {
  return `${view.name} · ${view.address}:${port}`
}

export function addressReasonText(t: T, reason: LanAddressReason): string {
  return t(ADDRESS_REASON_KEYS[reason])
}

const DIAGNOSIS_KEYS: Record<string, I18nKey> = {
  ok: 'diag.code.ok',
  'address-invalid': 'diag.code.address-invalid',
  timeout: 'diag.code.timeout',
  unreachable: 'diag.code.unreachable',
  'not-bz-sync': 'diag.code.not-bz-sync',
  'protocol-mismatch': 'diag.code.protocol-mismatch',
  'device-mismatch': 'diag.code.device-mismatch',
  'pair-code-wrong': 'diag.code.pair-code-wrong',
  'pair-code-expired': 'diag.code.pair-code-expired',
  'too-many-attempts': 'diag.code.too-many-attempts',
  unauthorized: 'diag.code.unauthorized',
  'encryption-failed': 'diag.code.encryption-failed',
  unknown: 'diag.code.unknown',
}

/** 诊断分类码 → 中文/英文文案；HTTP 非 200 把状态码带进文案。 */
export function diagnosisText(t: T, code: DiagnosisCode): string {
  if (code.startsWith('http-')) return t('diag.code.http', { status: code.slice(5) })
  return t(DIAGNOSIS_KEYS[code] ?? 'diag.code.unknown')
}

/** 同步失败原始码 → 文案：锁忙用独立「另一场同步正在进行」，其余沿用诊断分类。 */
export function syncErrorReason(t: T, raw: string): string {
  const code = raw.trim()
  if (code === 'busy' || code === 'peer-busy') return t('center.busy')
  return diagnosisText(t, normalizeErrorCode(code))
}

export function peerStateText(t: T, state: PeerConnectionState): string {
  if (state === 'syncing') return t('center.state.syncing')
  if (state === 'failed') return t('center.state.failed')
  if (state === 'ok') return t('center.state.ok')
  return t('center.state.never')
}

export function platformLabel(t: T, platform: string | undefined): string {
  return t(platform === 'mobile' ? 'platform.mobile' : 'platform.desktop')
}

export interface PeerFailureLines {
  /** 持久化的上次失败：仅在没有更晚的本次测试结果时显示，避免同一错误并排重复 */
  persisted?: { code: DiagnosisCode; at: number }
  /** 本次测试结果（成功或失败都代表「本次」；带时间用于与新发生的失败比较） */
  current?: { ok: boolean; code: DiagnosisCode; at: number }
}

export function peerFailureLines(
  peer: { lastFailure?: { code: DiagnosisCode; at: number } },
  current?: { ok: boolean; code: DiagnosisCode; at: number },
): PeerFailureLines {
  if (!current) return peer.lastFailure ? { persisted: peer.lastFailure } : {}
  // 本次结果早于持久化失败（例如测试成功后自动同步又失败）时不抑制新失败，也不再显示过期的本次结果
  if (peer.lastFailure && current.at < peer.lastFailure.at) return { persisted: peer.lastFailure }
  return { current: { ok: current.ok, code: current.code, at: current.at } }
}

export function makeButton(
  parent: HTMLElement,
  text: string,
  onClick: () => void,
  cls = 'bz-sync-btn',
): HTMLButtonElement {
  const button = parent.createEl('button', { text, cls })
  button.addEventListener('click', (event) => {
    event.preventDefault()
    onClick()
  })
  return button
}

export function makeCard(parent: HTMLElement, cls = ''): HTMLElement {
  return parent.createDiv(`bz-sync-card${cls ? ' ' + cls : ''}`)
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.floor(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function formatRelative(ts: number | undefined, t: T): string {
  if (!ts) return t('time.never')
  const diff = Date.now() - ts
  if (diff < 60_000) return t('time.justNow')
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return t('time.minutes', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('time.hours', { n: hours })
  return t('time.days', { n: Math.floor(hours / 24) })
}

export function formatDateTime(ts: number): string {
  const date = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function dot(parent: HTMLElement, state: 'on' | 'off' | 'busy' | 'warn'): HTMLElement {
  return parent.createSpan({ cls: `bz-sync-dot bz-sync-dot-${state}` })
}
