/**
 * Hub 协议 `bz-hub/1` 的纯契约：常量、类型、校验与邀请深链解析。
 * 不碰 IO、不引 obsidian；H1+ 的 hub 进程与设备端 transport 共用这一份。
 *
 * 版本：格式标签 `bz-hub/1`，API 前缀 `/bz/v1`；邀请深链
 * `obsidian://bz-sync-hub?v=1&hub=<https URL>&vaultId=<16B b64url>&inviteId=<id>&inviteSecret=<32B b64url>&vk=<32B b64url>&expiresAt=<ms>`。
 * 深链与 LAN 的 `obsidian://bz-sync-pair` 完全独立（见 hub-design §5.5/§6.8）。
 */
import { fromBase64, toBase64, utf8Encode } from './bytes'
import { sha256Text } from './hash'
import { MAX_FILE_BYTES, type Platform } from './types'

/** `/bz/v1` 的主版本号（healthz.protocol） */
export const HUB_PROTOCOL = 1
/** API 前缀；破坏性变更才升 `/bz/v2` */
export const HUB_API_PREFIX = '/bz/v1'
/** 加密格式/库信息里的格式标签 */
export const HUB_FORMAT = 'bz-hub/1'
/** 邀请深链的 obsidian action */
export const HUB_INVITE_ACTION = 'bz-sync-hub'
/** 邀请深链版本 */
export const HUB_INVITE_VERSION = 1
/** vaultId = 随机 16 字节 base64url（无填充，22 字符） */
export const HUB_VAULT_ID_BYTES = 16
/** inviteSecret / VK / blobId 原像都是 32 字节 */
export const HUB_SECRET_BYTES = 32
/** 条目伪名伪装的 HMAC 输出取前 22 个 base64url 字符（约 128 bit） */
export const HUB_ENTRY_KEY_LENGTH = 22
/** `_vaultmeta` 是唯一保留的固定条目 key */
export const HUB_VAULT_META_KEY = '_vaultmeta'
/** 默认单 blob 明文上限（与插件 MAX_FILE_BYTES 对齐） */
export const HUB_MAX_PLAIN_BYTES = MAX_FILE_BYTES
/** BZB1 envelope 固定开销：`"BZB1"`(4) + flags(1) + nonce(12) + GCM tag(16) = 33 字节 */
export const HUB_BLOB_OVERHEAD_BYTES = 4 + 1 + 12 + 16
/** 合法 BZB1 envelope 的字节上限（明文上限 + 固定开销） */
export const HUB_MAX_ENVELOPE_BYTES = HUB_MAX_PLAIN_BYTES + HUB_BLOB_OVERHEAD_BYTES
/** 单条 entry metaC（base64url 字符串）上限 16 KiB（hub-design §4.5） */
export const HUB_MAX_META_BYTES = 16 * 1024
/** 邀请深链总长度上限（防超长输入） */
export const HUB_MAX_INVITE_LINK_LENGTH = 4096
/** hub 基址（含反代前缀）长度上限 */
export const HUB_MAX_HUB_URL_LENGTH = 2048
/** hub 基址 pathname 长度上限（含前导 `/`；路径内容最多 1023 个字符） */
export const HUB_MAX_HUB_PATH_LENGTH = 1024

// ---------------------------------------------------------------------------
// 深链
// ---------------------------------------------------------------------------

/** 一次性邀请深链的载荷（链接内含 VK，等同入网后可读全库的钥匙）。 */
export interface HubInvitePayload {
  v: typeof HUB_INVITE_VERSION
  /** https hub 基址（可含反代路径前缀，无尾斜杠） */
  hubUrl: string
  vaultId: string
  inviteId: string
  /** 32B base64url */
  inviteSecret: string
  /** 32B base64url Vault Key（恢复码） */
  vk: string
  /** 过期时刻（毫秒时间戳）；`now >= expiresAt` 即过期 */
  expiresAt: number
}

export type HubInviteParseError =
  | 'malformed'
  | 'action'
  | 'version'
  | 'missing'
  | 'hub-url'
  | 'vault-id'
  | 'invite-id'
  | 'invite-secret'
  | 'vk'
  | 'expires-at'
  | 'expired'

export type HubInviteParse =
  | { ok: true; invite: HubInvitePayload }
  | { ok: false; reason: HubInviteParseError }

// ---------------------------------------------------------------------------
// 数据契约（hub-design §4 / §6）
// ---------------------------------------------------------------------------

/** 文件条目 meta 明文（只在设备内存里出现；`t` 为删除时间，墓碑时带） */
export interface HubFileMeta {
  k: 'f'
  p: string
  /** 明文 sha256（64 位小写 hex） */
  h: string
  s: number
  m: number
  t?: number
}

/** 记录条目 meta 明文 */
export interface HubRecordMeta {
  k: 'd'
  c: string
  i: string
  /** canonical(record) 的 sha256（64 位小写 hex） */
  h: string
  t?: number
}

/**
 * `_vaultmeta` 条目的 metaC 明文（第三种、也是唯一合法的 `_vaultmeta` meta 形状，H0 M-2 定稿）。
 * 只允许 key = HUB_VAULT_META_KEY；它绑定 `sealHubVaultMeta` 的库信息 blob：
 *  - `h` = sha256(utf8(canonicalHubVaultMetaJson(meta)))（64 位小写 hex）
 *  - `s` = 上面 canonical JSON 的 UTF-8 字节数
 *  - `m` = 该条目的更新时间（毫秒）
 * 新设备：openHubMeta(..., key:'_vaultmeta') → 取 h/s 下载并解 blob → 校验 h/s → openHubVaultMeta。
 */
export interface HubVaultMetaEntryMeta {
  k: 'v'
  h: string
  s: number
  m: number
  t?: number
}

export type HubEntryMeta = HubFileMeta | HubRecordMeta | HubVaultMetaEntryMeta

/** `_vaultmeta` 的 AEAD 明文（库名只在这里出现） */
export interface HubVaultMeta {
  name: string
  createdAt: number
  format: typeof HUB_FORMAT
  minClient: string
}

/** 服务器 head 里的一条 entry（`metaC` 为 base64url 密文） */
export interface HubEntry {
  key: string
  rev: number
  v: number
  deleted: boolean
  blobId: string | null
  ctSize: number
  metaC: string
}

export interface HubHeadResponse {
  ok: true
  seq: number
  entries: HubEntry[]
  hasMore: boolean
  nextSince: number
  tombstoneFloor: number
}

export interface HubPutOp {
  op: 'put'
  key: string
  expectRev: number
  v: number
  blobId: string
  metaC: string
  ctSize: number
}

export interface HubDelOp {
  op: 'del'
  key: string
  expectRev: number
  v: number
  metaC: string
}

export type HubCommitOp = HubPutOp | HubDelOp

export interface HubCommitRequest {
  commitId: string
  ops: HubCommitOp[]
}

export interface HubCommitResponse {
  ok: true
  seq: number
  applied: number
}

export interface HubStaleConflict {
  key: string
  rev: number
  v: number
  deleted: boolean
  blobId: string | null
  ctSize: number
  metaC: string
}

// ---------------------------------------------------------------------------
// 管理 / 入网契约（§6.2）
// ---------------------------------------------------------------------------

export interface HubDeviceInfo {
  deviceId: string
  platform: Platform
}

export interface HubCreateVaultRequest {
  vaultId: string
  device: HubDeviceInfo
}

export interface HubCreateVaultResponse {
  ok: true
  vaultId: string
  seq: number
  deviceToken: string
}

export interface HubRegisterDeviceRequest {
  deviceId: string
  platform: Platform
}

export interface HubRegisterDeviceResponse {
  ok: true
  deviceToken: string
}

export interface HubCreateInviteRequest {
  ttlSec?: number
  maxUses?: 1
}

export interface HubCreateInviteResponse {
  ok: true
  inviteId: string
  secret: string
  expiresAt: number
}

export interface HubEnrollRequest {
  vaultId: string
  inviteId: string
  deviceId: string
  platform: Platform
  /** base64url(HMAC-SHA256(inviteSecret, "bz-sync/hub/enroll/v1|" || vaultId || "|" || inviteId || "|" || deviceId)) */
  proof: string
}

export interface HubEnrollResponse {
  ok: true
  deviceId: string
  token: string
}

export interface HubHealthResponse {
  ok: true
  version: string
  protocol: number
  minClient: string
}

export type HubErrorCode =
  | 'bad-request'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'device-revoked'
  | 'device-exists'
  | 'vault-exists'
  | 'method-not-allowed'
  | 'internal-error'
  | 'invite-invalid'
  | 'invite-expired'
  | 'invite-used'
  | 'stale'
  | 'commit-replay-mismatch'
  | 'conflict-key'
  | 'unknown-key'
  | 'not-staged'
  | 'blob-missing'
  | 'blob-mismatch'
  | 'offset-mismatch'
  | 'size-mismatch'
  | 'quota-exceeded'
  | 'too-large'
  | 'too-many-ops'
  | 'version-unsupported'
  | 'rate-limited'
  | 'unavailable'

/** 统一错误体：`{ok:false,error:{code,message?,retryAfterSec?}}`；stale 时顶层另带 `conflicts`。 */
export interface HubErrorBody {
  ok: false
  error: {
    code: HubErrorCode
    message?: string
    retryAfterSec?: number
  }
  conflicts?: HubStaleConflict[]
}

// ---------------------------------------------------------------------------
// base64url 与 id 校验
// ---------------------------------------------------------------------------

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 严格 base64url（无填充、规范尾位）；非法返回 null */
export function fromBase64Url(text: string): Uint8Array | null {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null
  const std = text.replace(/-/g, '+').replace(/_/g, '/')
  const padded = std + '='.repeat((4 - (std.length % 4)) % 4)
  const bytes = fromBase64(padded)
  // 重编码必须逐字相等：拒绝非规范尾位、多余填充与位翻转。
  return toBase64Url(bytes) === text ? bytes : null
}

export function isHubVaultId(value: string): boolean {
  return fromBase64Url(value)?.length === HUB_VAULT_ID_BYTES
}

export function isHubVaultKey(value: string): boolean {
  return fromBase64Url(value)?.length === HUB_SECRET_BYTES
}

export function isHubInviteSecret(value: string): boolean {
  return fromBase64Url(value)?.length === HUB_SECRET_BYTES
}

export function isHubBlobId(value: string): boolean {
  return fromBase64Url(value)?.length === HUB_SECRET_BYTES
}

/** hub 生成的 inviteId：1–128 个 base64url 字符（UUID 的 `-` 也合法）。 */
export function isHubInviteId(value: string): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

/** 条目伪名：`_vaultmeta` 或 22 个 base64url 字符（不要求规范 16B 解码：伪名是完整 MAC 编码的前缀） */
export function isHubEntryKey(value: string): boolean {
  return (
    typeof value === 'string' &&
    (value === HUB_VAULT_META_KEY || /^[A-Za-z0-9_-]{22}$/.test(value))
  )
}

/** 逻辑 key 的一段：必须是非空字符串且不含 NUL（否则 `\0` 拼接可碰撞，H0 L-2）。 */
function assertLogicalPart(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new Error('bad-logical-key')
  }
}

/** 文件 / 记录的逻辑 key（§4.2）：伪名由它经 HMAC 派生。空段或含 `\0` 抛 `bad-logical-key`。 */
export function hubFileLogicalKey(path: string): string {
  assertLogicalPart(path)
  return `f\0${path}`
}

export function hubRecordLogicalKey(collection: string, recordId: string): string {
  assertLogicalPart(collection)
  assertLogicalPart(recordId)
  return `d\0${collection}\0${recordId}`
}

/** 规范化 hub 基址：只接受 https、无 userinfo/query/hash/空白，长度受限，去尾斜杠。 */
export function normalizeHubUrl(value: string): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > HUB_MAX_HUB_URL_LENGTH || /\s/.test(text)) return null
  if (!/^https:\/\//i.test(text)) return null
  // 裸 authority 里带 '@'（含 `https://@host` 这种空 userinfo）一律拒绝。
  const afterScheme = text.slice('https://'.length)
  const authorityEnd = afterScheme.search(/[/?#]/)
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd)
  if (!authority || authority.includes('@')) return null
  // 空 query（`?`）/ 空 fragment（`#`）也拒绝，不能靠 URL 解析器把它们吞掉。
  if (text.includes('?') || text.includes('#')) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !url.hostname) return null
  if (url.username || url.password) return null
  if (url.search || url.hash) return null
  if (url.pathname.length > HUB_MAX_HUB_PATH_LENGTH) return null
  const pathname = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${pathname}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function isOptionalTimestamp(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

export function isHubEntryMeta(value: unknown): value is HubEntryMeta {
  if (!isRecord(value)) return false
  if (!isSha256Hex(value.h)) return false
  if (!isOptionalTimestamp(value.t)) return false
  if (value.k === 'f') {
    return (
      typeof value.p === 'string' &&
      value.p.length > 0 &&
      typeof value.s === 'number' &&
      Number.isSafeInteger(value.s) &&
      value.s >= 0 &&
      typeof value.m === 'number' &&
      Number.isFinite(value.m)
    )
  }
  if (value.k === 'd') {
    return (
      typeof value.c === 'string' &&
      value.c.length > 0 &&
      typeof value.i === 'string' &&
      value.i.length > 0
    )
  }
  if (value.k === 'v') {
    return (
      typeof value.s === 'number' &&
      Number.isSafeInteger(value.s) &&
      value.s >= 0 &&
      typeof value.m === 'number' &&
      Number.isFinite(value.m)
    )
  }
  return false
}

export function isHubVaultMeta(value: unknown): value is HubVaultMeta {
  if (!isRecord(value)) return false
  return (
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    typeof value.createdAt === 'number' &&
    Number.isFinite(value.createdAt) &&
    value.createdAt > 0 &&
    value.format === HUB_FORMAT &&
    typeof value.minClient === 'string' &&
    value.minClient.length > 0
  )
}

/** `HubVaultMeta` 的规范 JSON（固定字段顺序；`sealHubVaultMeta` 的明文就是它，entry meta 的 h 绑定它）。 */
export function canonicalHubVaultMetaJson(meta: HubVaultMeta): string {
  return JSON.stringify({
    name: meta.name,
    createdAt: meta.createdAt,
    format: meta.format,
    minClient: meta.minClient,
  })
}

/**
 * 生成 `_vaultmeta` 条目的 `metaC` 明文（k:'v'）：h/s 绑定库信息 blob 的规范 JSON，m 为条目更新时间。
 * H3 用 `sealHubMeta(vk, { vaultId, key: HUB_VAULT_META_KEY, v, meta: hubVaultMetaEntryMeta(meta, now) })`。
 */
export function hubVaultMetaEntryMeta(meta: HubVaultMeta, mtime: number): HubVaultMetaEntryMeta {
  if (!isHubVaultMeta(meta)) throw new Error('bad-vault-meta')
  if (typeof mtime !== 'number' || !Number.isFinite(mtime)) throw new Error('bad-entry-mtime')
  const json = canonicalHubVaultMetaJson(meta)
  return { k: 'v', h: sha256Text(json), s: utf8Encode(json).length, m: mtime }
}

// ---------------------------------------------------------------------------
// 邀请深链构建 / 解析
// ---------------------------------------------------------------------------

/** 构建邀请深链；payload 非法时抛 `bad-hub-invite`（hubUrl 会被规范化）。 */
export function buildHubInviteLink(invite: HubInvitePayload): string {
  const hubUrl = normalizeHubUrl(invite.hubUrl)
  if (
    invite.v !== HUB_INVITE_VERSION ||
    !hubUrl ||
    !isHubVaultId(invite.vaultId) ||
    !isHubInviteId(invite.inviteId) ||
    !isHubInviteSecret(invite.inviteSecret) ||
    !isHubVaultKey(invite.vk) ||
    !Number.isSafeInteger(invite.expiresAt) ||
    invite.expiresAt <= 0
  ) {
    throw new Error('bad-hub-invite')
  }
  const params = new URLSearchParams()
  params.set('v', String(invite.v))
  params.set('hub', hubUrl)
  params.set('vaultId', invite.vaultId)
  params.set('inviteId', invite.inviteId)
  params.set('inviteSecret', invite.inviteSecret)
  params.set('vk', invite.vk)
  params.set('expiresAt', String(invite.expiresAt))
  return `obsidian://${HUB_INVITE_ACTION}?${params.toString()}`
}

const INVITE_PARAMS = ['v', 'hub', 'vaultId', 'inviteId', 'inviteSecret', 'vk', 'expiresAt'] as const

/**
 * 解析邀请深链；不抛异常。`opts.now` 给了才检查过期（毫秒）。
 * 未知参数忽略；已知参数重复出现 → `malformed`。
 */
export function parseHubInviteLink(input: string, opts?: { now?: number }): HubInviteParse {
  const fail = (reason: HubInviteParseError): HubInviteParse => ({ ok: false, reason })
  if (typeof input !== 'string') return fail('malformed')
  if (input.length > HUB_MAX_INVITE_LINK_LENGTH) return fail('malformed')
  const text = input.trim()
  if (!text) return fail('malformed')
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return fail('malformed')
  }
  if (url.protocol !== 'obsidian:' || url.hostname !== HUB_INVITE_ACTION) return fail('action')
  // 外层 URL 只接受裸 `obsidian://bz-sync-hub?...`（或单个 `/`）：拒绝 userinfo、端口、额外 path、fragment。
  if (url.username || url.password || url.port) return fail('malformed')
  if (url.pathname !== '' && url.pathname !== '/') return fail('malformed')
  if (url.hash || text.includes('#')) return fail('malformed')
  for (const name of INVITE_PARAMS) {
    if (url.searchParams.getAll(name).length > 1) return fail('malformed')
  }
  const raw: Record<(typeof INVITE_PARAMS)[number], string> = {
    v: '',
    hub: '',
    vaultId: '',
    inviteId: '',
    inviteSecret: '',
    vk: '',
    expiresAt: '',
  }
  for (const name of INVITE_PARAMS) {
    const value = url.searchParams.get(name)
    if (value === null || value === '') return fail('missing')
    raw[name] = value
  }
  if (raw.v !== String(HUB_INVITE_VERSION)) return fail('version')
  const hubUrl = normalizeHubUrl(raw.hub)
  if (!hubUrl) return fail('hub-url')
  if (!isHubVaultId(raw.vaultId)) return fail('vault-id')
  if (!isHubInviteId(raw.inviteId)) return fail('invite-id')
  if (!isHubInviteSecret(raw.inviteSecret)) return fail('invite-secret')
  if (!isHubVaultKey(raw.vk)) return fail('vk')
  if (!/^\d+$/.test(raw.expiresAt)) return fail('expires-at')
  const expiresAt = Number(raw.expiresAt)
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return fail('expires-at')
  // 给了 now 就按 fail-closed 判过期：非有限值（NaN/Infinity）也当过期，不静默跳过检查。
  if (opts?.now !== undefined && (!Number.isFinite(opts.now) || opts.now >= expiresAt)) {
    return fail('expired')
  }
  return {
    ok: true,
    invite: {
      v: HUB_INVITE_VERSION,
      hubUrl,
      vaultId: raw.vaultId,
      inviteId: raw.inviteId,
      inviteSecret: raw.inviteSecret,
      vk: raw.vk,
      expiresAt,
    },
  }
}
