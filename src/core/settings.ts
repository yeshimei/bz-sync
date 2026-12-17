/** 设置默认值与归一：坏值不炸插件，全部落回安全默认。 */
import { randomHex } from './crypto'
import { normalizeErrorCode } from './diagnosis'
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
  }
}

export function newDeviceId(): string {
  return randomHex(8)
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
  return {
    id: String(peer.id),
    name: String(peer.name || peer.address || '设备'),
    address: String(peer.address || '').replace(/^https?:\/\//, '').replace(/\/+$/, ''),
    token: String(peer.token),
    platform,
    hasServer: peer.hasServer !== false,
    autoSync: peer.autoSync !== false,
    transport: peer.transport === 'ws' ? 'ws' : 'http',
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
  }
}
