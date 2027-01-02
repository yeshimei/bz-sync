/** 设置默认值与归一：坏值不炸插件，全部落回安全默认。 */
import { randomHex } from './crypto'
import { normalizeAddress, normalizeErrorCode } from './diagnosis'
import { parseSpaceCode } from '../platform/storage-crypto'
import { fromBase64Url, isHubVaultId, normalizeHubUrl } from './hub-protocol'
import { normalizeTlsConfig } from './transport-security'
import { normalizeCustomSegments } from '../platform/discovery-memory'
import { normalizeWsLimits } from '../platform/ws-limits'
import type { HubSettings, PeerConfig, Platform, PluginDataId, PluginDataSyncMap, Settings, StorageConfig } from './types'
import type { TranslateFn } from '../i18n/strings'


export const DEFAULT_PORT = 8747
/** 单文件上限默认值（MB）与硬上限（与平台 MAX_FILE_BYTES=64MiB 对齐） */
export const DEFAULT_MAX_FILE_MB = 64
export const MAX_FILE_LIMIT_MB = 64
/** 存储容量预算允许的最大值（MB，1 TiB） */
export const MAX_STORAGE_QUOTA_MB = 1024 * 1024

/** 单文件上限归一：只接受 1..64 的有限数，其余回落默认值（非法输入不炸插件） */
export function normalizeMaxFileMB(raw: unknown, fallback = DEFAULT_MAX_FILE_MB): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) return fallback
  return Math.min(MAX_FILE_LIMIT_MB, Math.floor(raw))
}

/** 容量预算归一：有限正数 → 1..1TiB 的整数 MB；其余（含 0/空）→ undefined（不设限） */
export function normalizeQuotaMB(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) return undefined
  return Math.min(MAX_STORAGE_QUOTA_MB, Math.floor(raw))
}

/** 插件数据同步条目（界面顺序即此顺序：bz 置顶，其后保险库独立一项；本表只列插件数据） */
export const PLUGIN_DATA_IDS: readonly PluginDataId[] = ['bz', 'bz-reader', 'bz-review', 'bz-bill', 'bz-home']

export function defaultPluginDataSync(): PluginDataSyncMap {
  return { bz: true, 'bz-reader': true, 'bz-review': true, 'bz-bill': true, 'bz-home': true }
}

/** 某插件数据是否参与同步：受总开关 syncBillData 与分插件开关共同控制（缺省都是开） */
export function isPluginDataSyncEnabled(settings: Pick<Settings, 'syncBillData' | 'pluginDataSync'>, id: PluginDataId): boolean {
  if (settings.syncBillData === false) return false
  return settings.pluginDataSync?.[id] !== false
}

/** 集合 key（`<插件id>:<记录id>`）对应的插件 id */
export function collectionPluginId(key: string): PluginDataId | null {
  const idx = key.indexOf(':')
  if (idx <= 0) return null
  const prefix = key.slice(0, idx)
  return (PLUGIN_DATA_IDS as readonly string[]).includes(prefix) ? (prefix as PluginDataId) : null
}

export function defaultSettings(platformName: string = 'bz sync'): Settings {
  return {
    deviceName: platformName,
    serverEnabled: true,
    wsEnabled: true,
    discoveryEnabled: true,
    port: DEFAULT_PORT,
    peers: [],
    autoSync: true,
    syncIntervalSec: 30,
    excludeFolders: [],
    maxFileMB: DEFAULT_MAX_FILE_MB,
    hubMaxFileMB: DEFAULT_MAX_FILE_MB,
    showStatusBar: true,
    syncBillData: true,
    pluginDataSync: defaultPluginDataSync(),
    syncSafeVault: false,
    autoReloadBill: true,
    encryption: true,
    notifyOnConflict: true,
    deleteGuardPercent: 30,
    deleteGuardMin: 5,
    versionRetentionDays: 30,
    versionRetentionCount: 100,
    conflictRetentionDays: 30,
    trashRetentionDays: 30,
    backupKeep: 20,
    backupAuto: true,
    dataRoot: '',
    p2pAutoReconnect: true,
    p2pRelayUrls: [],
    storages: [],

  }
}

export function newDeviceId(): string {
  return randomHex(8)
}

/**
 * 设置/配对签名：任何用户设置变化都算（可解除不可恢复停止）；
 * 只忽略引擎自己写入设备的诊断时间戳，避免失败记录保存时反过来清掉退避/停止。
 */
export function connectionSignature(settings: Settings): string {
  return JSON.stringify({
    ...settings,
    peers: settings.peers.map((peer) => ({
      id: peer.id,
      name: peer.name,
      address: peer.address,
      token: peer.token,
      platform: peer.platform,
      hasServer: peer.hasServer,
      autoSync: peer.autoSync,
      transport: peer.transport ?? 'http',
    })),
  })
}

/** 数据根设置：空值回默认容器；绝对路径 / 上跳 / 点目录一律洗空，落到库内默认目录 */
function normalizeDataRootSetting(raw: unknown): string {
  const source = typeof raw === 'string' ? raw.trim() : ''
  if (source === '') return ''
  if (source.startsWith('/') || source.startsWith('\\') || /^[A-Za-z]:/.test(source)) return ''
  const text = source
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim()
  const parts = text.split('/')
  if (parts.some((part) => part === '..' || part === '.' || part.startsWith('.') || part === '')) return ''
  return parts.join('/')
}

/** 天数类裁剪口径：0=不限，坏值回落默认；上限 36500 天 */
function normalizeRetentionDays(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.min(36500, Math.floor(raw))
  }
  return fallback
}


function normalizePeer(raw: unknown, translate?: TranslateFn): PeerConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const peer = raw as Partial<PeerConfig>
  if (!peer.id || !peer.token) return null
  const platform: Platform = peer.platform === 'mobile' ? 'mobile' : 'desktop'
  let lastFailure: PeerConfig['lastFailure']
  if (peer.lastFailure && typeof peer.lastFailure === 'object') {
    const code = typeof peer.lastFailure.code === 'string' ? normalizeErrorCode(peer.lastFailure.code) : 'unknown'
    const at = typeof peer.lastFailure.at === 'number' && Number.isFinite(peer.lastFailure.at) ? peer.lastFailure.at : null
    if (at !== null) lastFailure = { code: code === 'ok' ? 'unknown' : code, at }
  }
  const transport: NonNullable<PeerConfig['transport']> =
    peer.transport === 'ws' || peer.transport === 'p2p' ? peer.transport : 'http'
  // p2p 设备地址是逻辑地址 p2p:<deviceId>，不走 host:port 归一；旧数据被洗空或写坏时按设备 id 补回
  const isP2p = transport === 'p2p'
  const address = isP2p ? `p2p:${String(peer.id)}` : normalizeAddress(String(peer.address || ''))
  // 旧配置没有 lastGoodAddress → 从合法 address 迁移；显式存在但非法的坏值丢弃，不回退成别的值
  // p2p 设备没有「上次可用 / 发现候补」概念，历史残留的候补地址一律清掉
  let lastGoodAddress: string | undefined
  if (!isP2p) {
    if (peer.lastGoodAddress === undefined || peer.lastGoodAddress === null) {
      if (address) lastGoodAddress = address
    } else if (typeof peer.lastGoodAddress === 'string') {
      const good = normalizeAddress(peer.lastGoodAddress)
      if (good) lastGoodAddress = good
    }
  }
  const lastDiscoveredAddress =
    !isP2p && typeof peer.lastDiscoveredAddress === 'string'

      ? normalizeAddress(peer.lastDiscoveredAddress) || undefined
      : undefined
  const hasServer = peer.hasServer !== false
  // 纯客户端设备本来就没有可拨的地址：清掉旧版对其「测试连接」留下的 address-invalid，避免重载后残留误导性失败记录
  if (!hasServer && transport !== 'p2p' && !address && lastFailure?.code === 'address-invalid') lastFailure = undefined
  return {
    id: String(peer.id),
    name: String(peer.name || peer.address || translate?.('settings.deviceFallback') || '设备'),
    address,
    token: String(peer.token),
    platform,
    hasServer,
    autoSync: peer.autoSync !== false,
    transport,
    lastSyncAt: typeof peer.lastSyncAt === 'number' ? peer.lastSyncAt : undefined,
    lastSeenAt: typeof peer.lastSeenAt === 'number' ? peer.lastSeenAt : undefined,
    lastFailure,
    // lastSyncAt 是成功同步时写的：旧配置只有 lastSyncAt 时迁移，已有 lastSuccessAt 时取较新值，
    // 避免入站同步只写了 lastSyncAt 却因旧 lastSuccessAt 早于最近失败而显示离线
    lastSuccessAt: (() => {
      const success = typeof peer.lastSuccessAt === 'number' && Number.isFinite(peer.lastSuccessAt) ? peer.lastSuccessAt : undefined
      const sync = typeof peer.lastSyncAt === 'number' && Number.isFinite(peer.lastSyncAt) ? peer.lastSyncAt : undefined
      if (success === undefined) return sync
      if (sync === undefined) return success
      return Math.max(success, sync)
    })(),
    lastGoodAddress,
    lastDiscoveredAddress,
  }
}

/** 存储配置各字段的长度上限（归一与接入码校验共用这一份） */
export const STORAGE_LIMITS = {
  name: 128,
  endpoint: 2048,
  prefix: 256,
  username: 256,
  password: 1024,
  bucket: 256,
  region: 64,
  key: 512,
  secret: 1024,
  token: 2048,
  spaceCode: 256,
  error: 64,
} as const
const STORAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const STORAGE_ERROR_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
/** 不能用作 storage id 的保留键（否则 `file.remotes[id] = …` / 对象键会撞原型 setter 或内建方法） */
const RESERVED_STORAGE_IDS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'toString',
  'toLocaleString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
])

/** storage 配置 id 是否合法（安全字符集 + 非保留键）；手写/导入的保留键会被归一重新生成 */
export function isValidStorageConfigId(id: unknown): id is string {
  return typeof id === 'string' && STORAGE_ID_RE.test(id) && !RESERVED_STORAGE_IDS.has(id)
}

function normalizeStorageEndpoint(raw: unknown, allowInsecureHttp: boolean): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text || text.length > STORAGE_LIMITS.endpoint) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password) return null
  if (url.search || url.hash) return null
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    const local = host === 'localhost' || host === '127.0.0.1' || host === '::1'
    if (!local && !allowInsecureHttp) return null
  }
  return text
}

/** 前缀：去首尾 `/`；拒绝 `..`/空段/反斜杠/控制字符/超长 → null；空或缺省 → undefined */
function normalizeStoragePrefix(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return null
  const text = raw.trim().replace(/^\/+|\/+$/g, '')
  if (text === '') return undefined
  if (text.length > STORAGE_LIMITS.prefix || text.includes('\\')) return null
  for (const segment of text.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return null
    for (let i = 0; i < segment.length; i += 1) {
      const code = segment.charCodeAt(i)
      if (code < 0x20 || code === 0x7f) return null
    }
  }
  return text
}

function optionalText(raw: unknown, max: number, trim = true): string | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return null
  const text = trim ? raw.trim() : raw
  if (text.length > max) return null
  return text
}

/** 凭据：缺省/空串 → 沿用旧值（编辑时留空=不改）；超长/非字符串 → null（丢弃该条） */
function inheritCredential(raw: unknown, previous: string | undefined, max: number): string | undefined | null {
  if (raw === undefined || raw === null) return previous
  if (typeof raw !== 'string') return null
  if (raw === '') return previous
  if (raw.length > max) return null
  return raw
}

function normalizeStorage(raw: unknown, previous: StorageConfig | undefined, usedIds: Set<string>): StorageConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<StorageConfig> & Record<string, unknown>
  if (item.kind !== 'webdav' && item.kind !== 's3') return null
  const allowInsecureHttp = item.allowInsecureHttp === true
  const endpoint = normalizeStorageEndpoint(item.endpoint, allowInsecureHttp)
  if (!endpoint) return null
  const prefix = normalizeStoragePrefix(item.prefix)
  if (prefix === null) return null
  let id = isValidStorageConfigId(item.id) ? item.id : ''
  if (!id || usedIds.has(id)) {
    do {
      id = randomHex(8)
    } while (usedIds.has(id))
  }
  usedIds.add(id)
  const prev = previous && previous.id === id ? previous : undefined
  const nameRaw = optionalText(item.name, STORAGE_LIMITS.name)
  if (nameRaw === null) return null
  let host = ''
  try {
    host = new URL(endpoint).hostname
  } catch {
    host = ''
  }
  const name = (nameRaw ?? '').trim() || host || (item.kind === 's3' ? 'S3' : 'WebDAV')
  const usernameRaw = optionalText(item.username, STORAGE_LIMITS.username)
  if (usernameRaw === null) return null
  const password = inheritCredential(item.password, prev?.password, STORAGE_LIMITS.password)
  if (password === null) return null
  const bucketRaw = optionalText(item.bucket, STORAGE_LIMITS.bucket)
  const regionRaw = optionalText(item.region, STORAGE_LIMITS.region)
  const accessKeyId = inheritCredential(item.accessKeyId, prev?.accessKeyId, STORAGE_LIMITS.key)
  const secretAccessKey = inheritCredential(item.secretAccessKey, prev?.secretAccessKey, STORAGE_LIMITS.secret)
  const sessionToken = inheritCredential(item.sessionToken, prev?.sessionToken, STORAGE_LIMITS.token)
  if (bucketRaw === null || regionRaw === null || accessKeyId === null || secretAccessKey === null || sessionToken === null) {
    return null
  }
  // S3：bucket 非法 → 省略字段（引擎报 s3-bucket-missing；UI 保存前会拦）；region 非法/缺省 → 默认 us-east-1；
  // urlStyle 缺省 path。WebDAV 条目的这些字段原样保留（兼容旧数据）。
  let bucket = bucketRaw
  let region = regionRaw
  let urlStyle: StorageConfig['urlStyle']
  if (item.urlStyle === 'path' || item.urlStyle === 'virtual') urlStyle = item.urlStyle
  if (item.kind === 's3') {
    if (bucket !== undefined && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) bucket = undefined
    if (region === undefined || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(region)) region = 'us-east-1'
    urlStyle = item.urlStyle === 'virtual' ? 'virtual' : 'path'
  }
  let spaceCode: string | undefined
  if (typeof item.spaceCode === 'string') {
    const trimmed = item.spaceCode.trim()
    if (trimmed.length > 0 && trimmed.length <= STORAGE_LIMITS.spaceCode) {
      try {
        parseSpaceCode(trimmed)
        spaceCode = trimmed
      } catch {
        // 非法空间码按安全策略清空（保留存储配置，让用户重新加入空间）
        spaceCode = undefined
      }
    }
  }
  const lastSyncAt =
    typeof item.lastSyncAt === 'number' && Number.isFinite(item.lastSyncAt) && item.lastSyncAt >= 0
      ? Math.floor(item.lastSyncAt)
      : undefined
  const lastError =
    typeof item.lastError === 'string' && STORAGE_ERROR_RE.test(item.lastError) && item.lastError.length <= STORAGE_LIMITS.error
      ? item.lastError
      : undefined
  const maxFileMB = normalizeMaxFileMB(item.maxFileMB, DEFAULT_MAX_FILE_MB)
  const quotaMB = normalizeQuotaMB(item.quotaMB)
  const preflightAt =
    typeof item.preflightAt === 'number' && Number.isFinite(item.preflightAt) && item.preflightAt > 0
      ? Math.floor(item.preflightAt)
      : undefined
  const result: StorageConfig = {
    id,
    name,
    kind: item.kind,
    autoSync: item.autoSync !== false,
    endpoint,
    maxFileMB,
  }
  if (prefix !== undefined) result.prefix = prefix
  if (quotaMB !== undefined) result.quotaMB = quotaMB
  if (preflightAt !== undefined) result.preflightAt = preflightAt
  if (usernameRaw !== undefined && usernameRaw !== '') result.username = usernameRaw
  if (password !== undefined) result.password = password
  if (bucket !== undefined && bucket !== '') result.bucket = bucket
  if (region !== undefined && region !== '') result.region = region
  if (urlStyle !== undefined) result.urlStyle = urlStyle
  if (accessKeyId !== undefined && accessKeyId !== '') result.accessKeyId = accessKeyId
  if (secretAccessKey !== undefined && secretAccessKey !== '') result.secretAccessKey = secretAccessKey
  if (sessionToken !== undefined && sessionToken !== '') result.sessionToken = sessionToken
  if (spaceCode !== undefined) result.spaceCode = spaceCode
  if (allowInsecureHttp) result.allowInsecureHttp = true
  if (lastSyncAt !== undefined) result.lastSyncAt = lastSyncAt
  if (lastError !== undefined) result.lastError = lastError
  return result
}

/**
 * 直连存储设置归一：非数组 → []；坏条目安全丢弃；`password/accessKeyId/secretAccessKey/sessionToken`
 * 留空或缺失时沿用 previous 同 id 的值；非法 spaceCode 清空（保留条目）；id 重复时重新生成。
 */

export function normalizeHubSettings(value: unknown): HubSettings | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const hubUrl = normalizeHubUrl(typeof raw.hubUrl === 'string' ? raw.hubUrl : '')
  const vaultId = typeof raw.vaultId === 'string' && isHubVaultId(raw.vaultId) ? raw.vaultId : null
  const token = typeof raw.token === 'string' ? raw.token.trim() : ''
  const vkBytes = typeof raw.vk === 'string' ? fromBase64Url(raw.vk) : null
  const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId : ''
  if (!hubUrl || !vaultId || !token || !vkBytes || vkBytes.length !== 32) return undefined
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(deviceId) || deviceId === '__proto__') return undefined
  return {
    hubUrl,
    vaultId,
    token,
    vk: raw.vk as string,
    deviceId,
    autoSync: raw.autoSync !== false,
    ...(typeof raw.lastSyncAt === 'number' ? { lastSyncAt: raw.lastSyncAt } : {}),
    ...(typeof raw.lastError === 'string' && raw.lastError ? { lastError: raw.lastError } : {}),
    ...(typeof raw.bytes === 'number' ? { bytes: raw.bytes } : {}),
    ...(typeof raw.quota === 'number' ? { quota: raw.quota } : {}),
  }
}

/** TURN 中继归一：地址只认 turn:/turns:；用户名/凭据限长，坏值回落缺省。 */
function normalizeTurn(raw: unknown): Settings['turn'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as Record<string, unknown>
  const urls = Array.isArray(item.urls)
    ? item.urls
        .map((u) => String(u ?? '').trim())
        .filter((u) => /^turns?:\/\/\S+$/i.test(u))
        .slice(0, 8)
    : []
  const username = typeof item.username === 'string' && item.username.length <= 256 ? item.username.trim() : ''
  const credential = typeof item.credential === 'string' && item.credential.length <= 1024 ? item.credential : ''
  if (urls.length === 0 && !username && !credential) return undefined
  return {
    urls,
    ...(username ? { username } : {}),
    ...(credential ? { credential } : {}),
  }
}

/** 传输安全口径归一：默认全闭（不允许回环明文例外、不强制 TLS 以外的宽松）。 */
function normalizeTransportSecurity(raw: unknown): Settings['transportSecurity'] {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as Record<string, unknown>
  return {
    allowLoopbackHttp: item.allowLoopbackHttp === true,
    requireTls: item.requireTls === true,
  }
}

export function normalizeStorages(raw: unknown, previous: StorageConfig[] = []): StorageConfig[] {
  if (!Array.isArray(raw)) return []
  const prevById = new Map(previous.map((item) => [item.id, item] as const))
  const usedIds = new Set<string>()
  const out: StorageConfig[] = []
  for (const entry of raw) {
    const id = entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string' ? String((entry as { id?: unknown }).id) : ''
    const normalized = normalizeStorage(entry, prevById.get(id), usedIds)
    if (normalized) out.push(normalized)

  }
  return out
}

export function normalizeSettings(
  raw: unknown,
  platformName = 'bz sync',
  previous?: { storages?: StorageConfig[] },
  translate?: TranslateFn,
): Settings {
  const base = defaultSettings(platformName)
  if (!raw || typeof raw !== 'object') return base
  const value = raw as Partial<Settings>
  const peers = Array.isArray(value.peers)
    ? value.peers.map((p) => normalizePeer(p, translate)).filter((peer): peer is PeerConfig => Boolean(peer))
    : []
  const port = Number(value.port)
  const normalizedHubSetting = normalizeHubSettings(value.hub)
  const normalizedHubUrl = normalizeHubUrl(typeof value.hubServerUrl === 'string' ? value.hubServerUrl : '')
  return {
    deviceName: typeof value.deviceName === 'string' && value.deviceName.trim() ? value.deviceName.trim() : base.deviceName,
    serverEnabled: value.serverEnabled !== false,
    wsEnabled: value.wsEnabled !== false,
    discoveryEnabled: value.discoveryEnabled !== false,
    port: Number.isFinite(port) && port >= 1024 && port <= 65535 ? Math.floor(port) : DEFAULT_PORT,
    peers,
    autoSync: value.autoSync !== false,
    syncIntervalSec:
      typeof value.syncIntervalSec === 'number' && value.syncIntervalSec >= 10
        ? Math.min(3600, Math.floor(value.syncIntervalSec))
        : base.syncIntervalSec,
    excludeFolders: Array.isArray(value.excludeFolders)
      ? value.excludeFolders
          .map((item) => String(item).replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
          .filter(Boolean)
      : [],
    maxFileMB:
      typeof value.maxFileMB === 'number' && value.maxFileMB >= 1 && value.maxFileMB <= 512
        ? Math.floor(value.maxFileMB)
        : base.maxFileMB,
    // Hub 单文件上限：优先读新字段；旧配置只有全局 maxFileMB 时按它迁移（封顶 64）；坏值回落默认
    hubMaxFileMB: normalizeMaxFileMB(value.hubMaxFileMB, normalizeMaxFileMB(value.maxFileMB, base.hubMaxFileMB)),
    showStatusBar: value.showStatusBar !== false,
    syncBillData: value.syncBillData !== false,
    pluginDataSync: (() => {
      const raw = value.pluginDataSync
      const map = defaultPluginDataSync()
      if (raw && typeof raw === 'object') {
        for (const id of PLUGIN_DATA_IDS) {
          if (typeof (raw as Record<string, unknown>)[id] === 'boolean') map[id] = (raw as Record<string, unknown>)[id] as boolean
        }
        return map
      }
      // 旧配置没有分插件开关：沿用总开关（syncBillData）的状态
      if (value.syncBillData === false) {
        for (const id of PLUGIN_DATA_IDS) map[id] = false
      }
      return map
    })(),
    syncSafeVault: value.syncSafeVault === true,
    autoReloadBill: value.autoReloadBill !== false,
    encryption: value.encryption !== false,
    notifyOnConflict: value.notifyOnConflict !== false,
    deleteGuardPercent:
      typeof value.deleteGuardPercent === 'number' && value.deleteGuardPercent >= 0 && value.deleteGuardPercent <= 100
        ? Math.floor(value.deleteGuardPercent)
        : base.deleteGuardPercent,
    deleteGuardMin:
      typeof value.deleteGuardMin === 'number' && value.deleteGuardMin >= 1 && value.deleteGuardMin <= 1000
        ? Math.floor(value.deleteGuardMin)
        : base.deleteGuardMin,
    versionRetentionDays:
      typeof value.versionRetentionDays === 'number' &&
      Number.isFinite(value.versionRetentionDays) &&
      value.versionRetentionDays >= 0
        ? Math.min(36500, Math.floor(value.versionRetentionDays))
        : base.versionRetentionDays,
    versionRetentionCount:
      typeof value.versionRetentionCount === 'number' &&
      Number.isFinite(value.versionRetentionCount) &&
      value.versionRetentionCount >= 0
        ? Math.min(100000, Math.floor(value.versionRetentionCount))
        : base.versionRetentionCount,
    conflictRetentionDays: normalizeRetentionDays(value.conflictRetentionDays, base.conflictRetentionDays),
    trashRetentionDays: normalizeRetentionDays(value.trashRetentionDays, base.trashRetentionDays),
    backupKeep:
      typeof value.backupKeep === 'number' && Number.isFinite(value.backupKeep) && value.backupKeep >= 1
        ? Math.min(1000, Math.floor(value.backupKeep))
        : base.backupKeep,
    backupAuto: value.backupAuto !== false,
    dataRoot: normalizeDataRootSetting(value.dataRoot),
    p2pAutoReconnect: value.p2pAutoReconnect !== false,
    p2pRelayUrls: Array.isArray(value.p2pRelayUrls)
      ? value.p2pRelayUrls
          .map((item) => String(item || '').trim())
          .filter((item) => /^wss?:\/\/\S+$/.test(item))
      : [],
    storages: normalizeStorages(value.storages, previous?.storages ?? []),
    ...(normalizedHubSetting ? { hub: normalizedHubSetting } : {}),
    ...(normalizedHubUrl ? { hubServerUrl: normalizedHubUrl } : {}),
    ...(value.wsLimits && typeof value.wsLimits === 'object' ? { wsLimits: normalizeWsLimits(value.wsLimits) } : {}),
    ...(Array.isArray(value.discoverySegments) && normalizeCustomSegments(value.discoverySegments).length > 0
      ? { discoverySegments: normalizeCustomSegments(value.discoverySegments) }
      : {}),
    ...(normalizeTurn(value.turn) ? { turn: normalizeTurn(value.turn) } : {}),
    ...(normalizeTransportSecurity(value.transportSecurity)
      ? { transportSecurity: normalizeTransportSecurity(value.transportSecurity) }
      : {}),
    ...(normalizeTlsConfig(value.tls) ? { tls: normalizeTlsConfig(value.tls) } : {}),
  }
}
