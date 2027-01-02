/** 直连存储 UI 的纯辅助（不依赖 DOM，可单测）：空间码/深链/掩码/指纹、错误码→文案键、地址显示。 */
import type { I18nKey } from '../i18n/strings'
import type { StorageConfig } from '../core/types'
import { parseSpaceCode } from '../platform/storage-crypto'
import type { T } from './common'

export const SPACE_LINK_PREFIX = 'obsidian://bz-sync-space'

/** 空间码深链：`obsidian://bz-sync-space?c=<encodeURIComponent(spaceCode)>` */
export function storageSpaceLink(spaceCode: string): string {
  return `${SPACE_LINK_PREFIX}?c=${encodeURIComponent(spaceCode)}`
}

/**
 * 解析用户粘贴的空间码：支持纯空间码（允许首尾空白）、`obsidian://bz-sync-space?c=…` 链接、
 * `c=…`/`code=…` 参数串。非法返回 null；不打印输入内容。
 */
export function parseSpaceCodeInput(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  if (/^obsidian:\/\//i.test(text)) {
    try {
      const url = new URL(text)
      if (url.hostname.toLowerCase() !== 'bz-sync-space') return null
      const candidate = url.searchParams.get('c') ?? url.searchParams.get('code') ?? ''
      return parseSpaceCodeInput(candidate)
    } catch {
      return null
    }
  }
  if (/^(c|code)=/i.test(text)) {
    try {
      return parseSpaceCodeInput(decodeURIComponent(text.slice(text.indexOf('=') + 1)))
    } catch {
      return null
    }
  }
  try {
    parseSpaceCode(text)
    return text
  } catch {
    return null
  }
}

/** 6 位指纹 = spaceId 前 6 位 hex 大写（与设计一致；用于人工核对对端） */
export function spaceFingerprint(spaceCode: string): string {
  try {
    return parseSpaceCode(spaceCode).spaceId.slice(0, 6).toUpperCase()
  } catch {
    return '------'
  }
}

/** 空间码默认掩码显示（不暴露完整 key）；点击「显示」才展示全文。 */
export function maskSpaceCode(spaceCode: string): string {
  const parts = spaceCode.split('.')
  if (parts.length !== 3) return '••••••'
  const [head, id, key] = parts
  return `${head}.${id!.slice(0, 4)}…${id!.slice(-4)}.${key!.slice(0, 2)}…${key!.slice(-2)}`
}

/** 列表里显示的地址：host + path（去掉末尾斜杠）；解析失败原样返回 */
export function storageHostLabel(endpoint: string): string {
  try {
    const url = new URL(endpoint)
    const path = url.pathname.replace(/\/+$/, '')
    return `${url.host}${path === '' ? '' : path}`
  } catch {
    return endpoint
  }
}

/** 端点是否是明文 http（UI 显示警告用） */
export function isInsecureHttpEndpoint(endpoint: string): boolean {
  try {
    return new URL(endpoint).protocol === 'http:'
  } catch {
    return false
  }
}

const STORAGE_ERROR_KEYS: Record<string, I18nKey> = {
  unauthorized: 'storage.err.auth',
  forbidden: 'storage.err.forbidden',
  'not-found': 'storage.err.notFound',
  'not-writable': 'storage.err.notWritable',
  'rate-limited': 'storage.err.rateLimited',
  'server-error': 'storage.err.server',
  timeout: 'storage.err.timeout',
  tls: 'storage.err.tls',
  network: 'storage.err.network',
  'xml-parse': 'storage.err.badResponse',
  'bad-response': 'storage.err.badResponse',
  'remote-too-large': 'storage.err.tooLarge',
  'bad-url': 'storage.err.badUrl',
  'bad-key': 'storage.err.badUrl',
  'space-code-invalid': 'storage.err.space',
  'space-not-configured': 'storage.err.space',
  'access-pin': 'storage.err.accessPin',
  'access-invalid': 'storage.err.accessInvalid',
  'access-version': 'storage.err.accessVersion',
  'crypto-unavailable': 'storage.err.crypto',
  'blob-missing': 'storage.err.corrupt',
  'blob-id-missing': 'storage.err.corrupt',
  'blob-id-mismatch': 'storage.err.corrupt',
  'blob-format': 'storage.err.corrupt',
  'blob-too-large': 'storage.err.corrupt',
  'blob-decrypt': 'storage.err.corrupt',
  'blob-hash-mismatch': 'storage.err.corrupt',
  'blob-source-missing': 'storage.err.corrupt',
  'blob-source-mismatch': 'storage.err.corrupt',
  'hash-mismatch': 'storage.err.corrupt',
  'manifest-format': 'storage.err.corrupt',
  'manifest-name-invalid': 'storage.err.corrupt',
  'manifest-rev-mismatch': 'storage.err.corrupt',
  'manifest-decrypt': 'storage.err.corrupt',
  'manifest-invalid': 'storage.err.corrupt',
  'manifest-too-large': 'storage.err.corrupt',
  'manifest-entry-rejected': 'storage.err.corrupt',
  'record-invalid': 'storage.err.corrupt',
  'remote-file-missing': 'storage.err.corrupt',
  'storage-state-invalid': 'storage.err.corrupt',
  'raw-http-unavailable': 'storage.err.rawHttp',
  'unsupported-kind': 'storage.err.unsupported',
  'remote-rollback': 'storage.err.rollback',
  'delete-guard': 'storage.err.deleteGuard',
  'quota-guard': 'storage.err.quotaGuard',
  busy: 'storage.err.busy',
  'peer-busy': 'storage.err.busy',
  'storage-missing': 'storage.err.storageMissing',
  'device-missing': 'storage.err.storageMissing',
  'bad-config': 'storage.err.invalidConfig',
  'signature-mismatch': 'storage.err.signature',
  'access-denied': 'storage.err.accessDenied',
  'clock-skew': 'storage.err.clockSkew',
  'slow-down': 'storage.err.slowDown',
  's3-list-truncated': 'storage.err.listTruncated',
  'bad-request': 'storage.err.badRequest',
  's3-bucket-missing': 'storage.err.s3Bucket',
  's3-credentials-missing': 'storage.err.s3Credentials',
  'storage-error': 'storage.err.unknown',
}

/** 错误码 → i18n 文案键；未知码返回 null（调用方可回退到通用诊断文案）。绝不回显原始 message。 */
export function storageErrorKey(code: string | undefined | null): I18nKey | null {
  if (!code) return null
  const raw = code.trim().toLowerCase()
  if (!raw) return null
  const http = /^http-(\d+)$/.exec(raw)
  if (http) {
    const status = Number(http[1])
    if (status === 401) return 'storage.err.auth'
    if (status === 403) return 'storage.err.forbidden'
    if (status === 404) return 'storage.err.notFound'
    if (status === 405 || status === 409 || status === 507) return 'storage.err.notWritable'
    if (status === 429) return 'storage.err.rateLimited'
    if (status >= 500) return 'storage.err.server'
    return null
  }
  return STORAGE_ERROR_KEYS[raw] ?? null
}

/** 错误码 → 本地化文案；未知码显示通用「同步失败（未知错误）」 */
export function storageErrorText(t: T, code: string | undefined | null): string {
  const key = storageErrorKey(code)
  return t(key ?? 'storage.err.unknown')
}

export function storageKindLabel(t: T, kind: string): string {
  if (kind === 'webdav') return t('storage.kindWebdav')
  if (kind === 's3') return t('storage.kindS3')
  return kind.toUpperCase()
}

/** 添加/编辑存储弹层的按种类文案键（纯映射，便于单测；WebDAV 旧的通用键保持不变）。 */
export interface StorageEditCopy {
  title: I18nKey
  desc: I18nKey
  nameDesc: I18nKey
  namePlaceholder: I18nKey
  endpointLabel: I18nKey
  endpointDesc: I18nKey
  endpointPlaceholder: I18nKey
  prefixLabel: I18nKey
  prefixDesc: I18nKey
  insecureDesc: I18nKey
  insecureWarn: I18nKey
}

export function storageEditCopy(kind: 'webdav' | 's3', editing: boolean): StorageEditCopy {
  if (kind === 's3') {
    return {
      title: editing ? 'storage.editS3' : 'storage.addS3',
      desc: 'storage.descS3',
      nameDesc: 'storage.field.nameDescS3',
      namePlaceholder: 'storage.field.namePlaceholderS3',
      endpointLabel: 'storage.field.endpointS3',
      endpointDesc: 'storage.field.endpointDescS3',
      endpointPlaceholder: 'storage.field.endpointPlaceholderS3',
      prefixLabel: 'storage.field.prefixS3',
      prefixDesc: 'storage.field.prefixDescS3',
      insecureDesc: 'storage.field.allowInsecureHttpDescS3',
      insecureWarn: 'storage.field.allowInsecureHttpWarnS3',
    }
  }
  return {
    title: editing ? 'storage.editWebdav' : 'storage.addWebdav',
    desc: 'storage.descWebdav',
    nameDesc: 'storage.field.nameDesc',
    namePlaceholder: 'storage.field.namePlaceholder',
    endpointLabel: 'storage.field.endpoint',
    endpointDesc: 'storage.field.endpointDesc',
    endpointPlaceholder: 'storage.field.endpointPlaceholder',
    prefixLabel: 'storage.field.prefix',
    prefixDesc: 'storage.field.prefixDesc',
    insecureDesc: 'storage.field.allowInsecureHttpDesc',
    insecureWarn: 'storage.field.allowInsecureHttpWarn',
  }
}

/** 列表/中心显示的地址：WebDAV = host+path；S3 = host + bucket（bucket 为空时只显示 host） */
export function storageEndpointLabel(cfg: Pick<StorageConfig, 'kind' | 'endpoint' | 'bucket'>): string {
  const host = storageHostLabel(cfg.endpoint)
  if (cfg.kind === 's3' && cfg.bucket) return `${host} · ${cfg.bucket}`
  return host
}
