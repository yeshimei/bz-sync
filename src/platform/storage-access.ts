/**
 * 直连存储「接入码」：把网盘配置 + 空间码打包、用 6 位口令派生密钥（PBKDF2-SHA256）加密，
 * 生成可放进二维码 / 深链的一次性接入令牌，让另一台设备扫码 + 输口令即可一次完成
 * 「添加存储配置 + 加入空间」。
 *
 * 口径：
 * - 令牌 `BZA1.<b64url(salt 16B)>.<b64url(iv 12B + AES-GCM 密文+tag)>`；
 * - 明文 = deflate(JSON `{v:2, profile, spaceCode, issuedAt}`)；解压带上限（防 zip bomb）；
 * - 密钥 = PBKDF2-SHA256(pin, salt, 200000, 32B)；口令固定 6 位数字；
 * - 深链 `obsidian://bz-sync-space?v=2&a=<token>`；旧的 `?c=<空间码>` 仍按原逻辑解析。
 * - 只做格式与加解密，不落盘、不写日志、不打印任何凭据。
 */
import { deflateSync, inflateSync } from 'fflate'

import { fromBase64, toBase64, utf8Decode, utf8Encode } from '../core/bytes'
import { aesGcmDecrypt, aesGcmEncrypt, randomBytes, sixDigitCode } from '../core/crypto'
import type { StorageConfig } from '../core/types'
import { parseSpaceCode } from './storage-crypto'

export const ACCESS_TOKEN_PREFIX = 'BZA1'
export const ACCESS_LINK_ACTION = 'bz-sync-space'
export const ACCESS_PIN_LENGTH = 6
/** PBKDF2 迭代次数（一次性操作，桌面/手机约几十到几百毫秒） */
export const ACCESS_PIN_ITERATIONS = 200_000
/** 令牌长度上限（防异常超长输入） */
export const ACCESS_TOKEN_MAX_CHARS = 4096
const SALT_BYTES = 16
const MAX_PAYLOAD_BYTES = 8192

export type StorageAccessErrorCode = 'access-invalid' | 'access-pin' | 'access-version' | 'crypto-unavailable'

export class StorageAccessError extends Error {
  readonly code: StorageAccessErrorCode

  constructor(code: StorageAccessErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'StorageAccessError'
    this.code = code
  }
}

/** 可随接入码迁移的存储配置（白名单字段，不含本机状态） */
export interface StorageAccessProfile {
  kind: 'webdav' | 's3'
  name?: string
  endpoint: string
  prefix?: string
  username?: string
  password?: string
  bucket?: string
  region?: string
  urlStyle?: 'path' | 'virtual'
  accessKeyId?: string
  secretAccessKey?: string
  sessionToken?: string
  allowInsecureHttp?: boolean
  maxFileMB?: number
  quotaMB?: number
}

export interface StorageAccessPayload {
  v: 2
  profile: StorageAccessProfile
  spaceCode: string
  issuedAt: number
}

export type ParsedStorageInput =
  | { kind: 'access'; token: string }
  | { kind: 'space'; spaceCode: string }

const PIN_RE = new RegExp(`^\\d{${ACCESS_PIN_LENGTH}}$`)
const TOKEN_RE = new RegExp(`^${ACCESS_TOKEN_PREFIX}\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]+$`)

function encodeB64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeB64Url(text: string): Uint8Array | null {
  if (typeof text !== 'string' || text.length === 0 || !/^[A-Za-z0-9_-]+$/.test(text)) return null
  if (text.length % 4 === 1) return null
  const standard = text.replace(/-/g, '+').replace(/_/g, '/')
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4)
  try {
    return fromBase64(padded)
  } catch {
    return null
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return copy.buffer
}

/** 生成 6 位数字接入口令 */
export function generateAccessPin(): string {
  return sixDigitCode()
}

export function isValidAccessPin(pin: unknown): pin is string {
  return typeof pin === 'string' && PIN_RE.test(pin)
}

export function isValidAccessToken(token: unknown): token is string {
  return typeof token === 'string' && token.length <= ACCESS_TOKEN_MAX_CHARS && TOKEN_RE.test(token)
}

async function deriveKey(pin: string, salt: Uint8Array): Promise<Uint8Array> {
  const subtle = typeof window !== 'undefined' ? window.crypto?.subtle : undefined
  if (!subtle) throw new StorageAccessError('crypto-unavailable', 'WebCrypto subtle is unavailable')
  try {
    const base = await subtle.importKey('raw', toArrayBuffer(utf8Encode(pin)), 'PBKDF2', false, ['deriveBits'])
    const bits = await subtle.deriveBits(
      { name: 'PBKDF2', salt: toArrayBuffer(salt), iterations: ACCESS_PIN_ITERATIONS, hash: 'SHA-256' },
      base,
      256,
    )
    return new Uint8Array(bits)
  } catch {
    throw new StorageAccessError('crypto-unavailable', 'PBKDF2 is unavailable')
  }
}

/** 把一份存储配置摘成可迁移的白名单字段（不带动 synced/错误等本机状态） */
export function profileFromStorageConfig(cfg: StorageConfig): StorageAccessProfile {
  const profile: StorageAccessProfile = {
    kind: cfg.kind === 's3' ? 's3' : 'webdav',
    endpoint: cfg.endpoint,
  }
  if (cfg.name) profile.name = cfg.name
  if (cfg.prefix) profile.prefix = cfg.prefix
  if (cfg.username) profile.username = cfg.username
  if (cfg.password) profile.password = cfg.password
  if (cfg.bucket) profile.bucket = cfg.bucket
  if (cfg.region) profile.region = cfg.region
  if (cfg.urlStyle === 'virtual' || cfg.urlStyle === 'path') profile.urlStyle = cfg.urlStyle
  if (cfg.accessKeyId) profile.accessKeyId = cfg.accessKeyId
  if (cfg.secretAccessKey) profile.secretAccessKey = cfg.secretAccessKey
  if (cfg.sessionToken) profile.sessionToken = cfg.sessionToken
  if (cfg.allowInsecureHttp === true) profile.allowInsecureHttp = true
  if (typeof cfg.maxFileMB === 'number' && Number.isFinite(cfg.maxFileMB)) profile.maxFileMB = cfg.maxFileMB
  if (typeof cfg.quotaMB === 'number' && Number.isFinite(cfg.quotaMB)) profile.quotaMB = cfg.quotaMB
  return profile
}

/** 接入码载荷 → 可交给 normalizeStorages 归一/校验的原始配置草稿（不含 id / 空间状态） */
export function accessConfigDraft(payload: StorageAccessPayload): Record<string, unknown> {
  const p = payload.profile
  const raw: Record<string, unknown> = {
    kind: p.kind,
    name: p.name ?? '',
    endpoint: p.endpoint,
    autoSync: true,
    spaceCode: payload.spaceCode,
  }
  if (p.prefix !== undefined) raw.prefix = p.prefix
  if (p.username !== undefined) raw.username = p.username
  if (p.password !== undefined) raw.password = p.password
  if (p.bucket !== undefined) raw.bucket = p.bucket
  if (p.region !== undefined) raw.region = p.region
  if (p.urlStyle !== undefined) raw.urlStyle = p.urlStyle
  if (p.accessKeyId !== undefined) raw.accessKeyId = p.accessKeyId
  if (p.secretAccessKey !== undefined) raw.secretAccessKey = p.secretAccessKey
  if (p.sessionToken !== undefined) raw.sessionToken = p.sessionToken
  if (p.allowInsecureHttp === true) raw.allowInsecureHttp = true
  if (p.maxFileMB !== undefined) raw.maxFileMB = p.maxFileMB
  if (p.quotaMB !== undefined) raw.quotaMB = p.quotaMB
  return raw
}

function sanitizeProfile(raw: unknown): StorageAccessProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  if (item.kind !== 'webdav' && item.kind !== 's3') return null
  if (typeof item.endpoint !== 'string' || item.endpoint.length === 0 || item.endpoint.length > 2048) return null
  const out: StorageAccessProfile = { kind: item.kind, endpoint: item.endpoint }
  const str = (key: keyof StorageAccessProfile, max: number): void => {
    const value = item[key]
    if (typeof value === 'string' && value.length > 0 && value.length <= max) {
      ;(out as unknown as Record<string, unknown>)[key] = value
    }
  }
  str('name', 128)
  str('prefix', 256)
  str('username', 256)
  str('password', 1024)
  str('bucket', 256)
  str('region', 64)
  str('accessKeyId', 512)
  str('secretAccessKey', 1024)
  str('sessionToken', 2048)
  if (item.urlStyle === 'path' || item.urlStyle === 'virtual') out.urlStyle = item.urlStyle
  if (item.allowInsecureHttp === true) out.allowInsecureHttp = true
  if (typeof item.maxFileMB === 'number' && Number.isFinite(item.maxFileMB)) out.maxFileMB = item.maxFileMB
  if (typeof item.quotaMB === 'number' && Number.isFinite(item.quotaMB)) out.quotaMB = item.quotaMB
  return out
}

/** 生成接入令牌：载荷 deflate 后 AES-GCM 加密，密钥由 6 位口令 + 随机盐经 PBKDF2 派生 */
export async function sealAccessToken(payload: StorageAccessPayload, pin: string): Promise<string> {
  if (!isValidAccessPin(pin)) throw new StorageAccessError('access-invalid', 'pin must be 6 digits')
  if (!payload || payload.v !== 2) throw new StorageAccessError('access-version', 'payload version must be 2')
  let compressed: Uint8Array
  try {
    compressed = deflateSync(utf8Encode(JSON.stringify(payload)), { level: 6 }) as Uint8Array
  } catch {
    throw new StorageAccessError('access-invalid', 'payload cannot be encoded')
  }
  if (compressed.length > MAX_PAYLOAD_BYTES) throw new StorageAccessError('access-invalid', 'payload too large')
  const salt = randomBytes(SALT_BYTES)
  const key = await deriveKey(pin, salt)
  let sealed: Uint8Array
  try {
    sealed = await aesGcmEncrypt(key, compressed)
  } catch {
    throw new StorageAccessError('crypto-unavailable', 'AES-GCM unavailable')
  }
  const token = `${ACCESS_TOKEN_PREFIX}.${encodeB64Url(salt)}.${encodeB64Url(sealed)}`
  if (token.length > ACCESS_TOKEN_MAX_CHARS) throw new StorageAccessError('access-invalid', 'token too large')
  return token
}

/** 解开接入令牌：口令错 → access-pin；格式/内容坏 → access-invalid；版本不认识 → access-version */
export async function openAccessToken(token: string, pin: string): Promise<StorageAccessPayload> {
  if (!isValidAccessToken(token)) throw new StorageAccessError('access-invalid', 'token shape is invalid')
  const parts = token.split('.')
  const salt = decodeB64Url(parts[1] ?? '')
  const sealed = decodeB64Url(parts[2] ?? '')
  if (!salt || salt.length !== SALT_BYTES || !sealed || sealed.length <= 12) {
    throw new StorageAccessError('access-invalid', 'token is malformed')
  }
  if (!isValidAccessPin(pin)) throw new StorageAccessError('access-pin', 'pin must be 6 digits')
  const key = await deriveKey(pin, salt)
  let compressed: Uint8Array
  try {
    compressed = await aesGcmDecrypt(key, sealed)
  } catch {
    // GCM 认证失败：口令不对（或密文被篡改）——不区分，统一按口令错误提示
    throw new StorageAccessError('access-pin', 'pin is incorrect')
  }
  let inflated: Uint8Array
  try {
    inflated = inflateSync(compressed, { out: new Uint8Array(MAX_PAYLOAD_BYTES + 1) }) as Uint8Array
  } catch {
    throw new StorageAccessError('access-invalid', 'payload is not valid deflate data')
  }
  if (inflated.length > MAX_PAYLOAD_BYTES) throw new StorageAccessError('access-invalid', 'payload too large')
  let parsed: unknown
  try {
    parsed = JSON.parse(utf8Decode(inflated))
  } catch {
    throw new StorageAccessError('access-invalid', 'payload is not valid json')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StorageAccessError('access-invalid', 'payload shape is invalid')
  }
  const raw = parsed as Record<string, unknown>
  if (raw.v !== 2) throw new StorageAccessError('access-version', 'unsupported payload version')
  const profile = sanitizeProfile(raw.profile)
  if (!profile) throw new StorageAccessError('access-invalid', 'profile is invalid')
  if (typeof raw.spaceCode !== 'string') throw new StorageAccessError('access-invalid', 'space code is missing')
  try {
    parseSpaceCode(raw.spaceCode)
  } catch {
    throw new StorageAccessError('access-invalid', 'space code is invalid')
  }
  return {
    v: 2,
    profile,
    spaceCode: raw.spaceCode,
    issuedAt: typeof raw.issuedAt === 'number' && Number.isFinite(raw.issuedAt) ? raw.issuedAt : 0,
  }
}

/** 由存储配置 + 口令一步生成接入深链 */
export async function accessLinkForConfig(cfg: StorageConfig, pin: string, now = Date.now()): Promise<string> {
  if (!cfg.spaceCode) throw new StorageAccessError('access-invalid', 'storage has no space code')
  const payload: StorageAccessPayload = {
    v: 2,
    profile: profileFromStorageConfig(cfg),
    spaceCode: cfg.spaceCode,
    issuedAt: now,
  }
  const token = await sealAccessToken(payload, pin)
  return buildAccessLink(token)
}

export function buildAccessLink(token: string): string {
  return `obsidian://${ACCESS_LINK_ACTION}?v=2&a=${encodeURIComponent(token)}`
}

/**
 * 解析用户粘贴/深链带来的输入：
 * - 接入令牌（BZA1.…）、`obsidian://bz-sync-space?v=2&a=…` 链接、`a=…`/`token=…` 参数串 → access
 * - 旧空间码 BZS1.…、`obsidian://bz-sync-space?c=…` 链接、`c=…`/`code=…` 参数串 → space
 * - 非法返回 null
 */
export function parseStorageInput(raw: string): ParsedStorageInput | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return null
  if (/^obsidian:\/\//i.test(text)) {
    try {
      const url = new URL(text)
      if (url.hostname.toLowerCase() !== ACCESS_LINK_ACTION) return null
      const a = url.searchParams.get('a') ?? url.searchParams.get('token')
      if (a !== null) return isValidAccessToken(a.trim()) ? { kind: 'access', token: a.trim() } : null
      const c = url.searchParams.get('c') ?? url.searchParams.get('code')
      if (c !== null) return parseSpaceInput(c)
      return null
    } catch {
      return null
    }
  }
  if (/^(a|token)=/i.test(text)) {
    try {
      const token = decodeURIComponent(text.slice(text.indexOf('=') + 1)).trim()
      return isValidAccessToken(token) ? { kind: 'access', token } : null
    } catch {
      return null
    }
  }
  if (/^(c|code)=/i.test(text)) {
    try {
      return parseSpaceInput(decodeURIComponent(text.slice(text.indexOf('=') + 1)))
    } catch {
      return null
    }
  }
  if (isValidAccessToken(text)) return { kind: 'access', token: text }
  return parseSpaceInput(text)
}

function parseSpaceInput(candidate: string): ParsedStorageInput | null {
  const text = candidate.trim()
  if (!text) return null
  try {
    parseSpaceCode(text)
    return { kind: 'space', spaceCode: text }
  } catch {
    return null
  }
}

/** 接入令牌是否等价（用于判断预览结果是否还对应当前输入） */
export function accessPreviewKey(token: string, pin: string): string {
  return `${token}|${pin}`
}
