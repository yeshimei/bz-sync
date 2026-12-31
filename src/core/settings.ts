/** 设置默认值与归一：坏值不炸插件，全部落回安全默认。 */
import { randomHex } from './crypto'
import { normalizeAddress, normalizeErrorCode } from './diagnosis'
import type { PeerConfig, Platform, Settings } from './types'

export const DEFAULT_PORT = 8747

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
    maxFileMB: 64,
    showStatusBar: true,
    syncBillData: true,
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

function normalizePeer(raw: unknown): PeerConfig | null {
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
  return {
    id: String(peer.id),
    name: String(peer.name || peer.address || '设备'),
    address,
    token: String(peer.token),
    platform,
    hasServer: peer.hasServer !== false,
    autoSync: peer.autoSync !== false,
    transport,
    lastSyncAt: typeof peer.lastSyncAt === 'number' ? peer.lastSyncAt : undefined,
    lastSeenAt: typeof peer.lastSeenAt === 'number' ? peer.lastSeenAt : undefined,
    lastFailure,
    // 旧配置只有 lastSyncAt（成功时写的），迁移成上次成功时间，避免升级后一律显示「从未连上」
    lastSuccessAt:
      typeof peer.lastSuccessAt === 'number' && Number.isFinite(peer.lastSuccessAt)
        ? peer.lastSuccessAt
        : typeof peer.lastSyncAt === 'number' && Number.isFinite(peer.lastSyncAt)
          ? peer.lastSyncAt
          : undefined,
    lastGoodAddress,
    lastDiscoveredAddress,
  }
}

export function normalizeSettings(raw: unknown, platformName = 'bz sync'): Settings {
  const base = defaultSettings(platformName)
  if (!raw || typeof raw !== 'object') return base
  const value = raw as Partial<Settings>
  const peers = Array.isArray(value.peers)
    ? value.peers.map(normalizePeer).filter((peer): peer is PeerConfig => Boolean(peer))
    : []
  const port = Number(value.port)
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
    showStatusBar: value.showStatusBar !== false,
    syncBillData: value.syncBillData !== false,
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
  }
}
