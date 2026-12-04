/**
 * 配对载荷：二维码与 obsidian:// 深链共用同一份结构。
 * 只做纯解析/校验，不碰 DOM、不碰网络，便于测试。
 */
import { fromBase64 } from './bytes'
import type { Platform } from './types'

export const PAIR_PROTOCOL = 2
export const PAIR_ACTION = 'bz-sync-pair'

export interface PairingPayload {
  v: number
  address: string
  code: string
  /** 二维码里的 32 字节高熵秘密；手输六位码时为空 */
  secret?: string
  deviceId: string
  deviceName: string
  platform: Platform
  expiresAt: number
}

function isPlatform(value: unknown): value is Platform {
  return value === 'desktop' || value === 'mobile'
}

/** 生成给系统相机/扫码器看的深链；扫完直接跳回 Obsidian。 */
export function buildPairingLink(payload: PairingPayload): string {
  const params = new URLSearchParams()
  params.set('v', String(payload.v))
  params.set('a', payload.address)
  params.set('c', payload.code)
  params.set('d', payload.deviceId)
  params.set('n', payload.deviceName)
  params.set('p', payload.platform)
  params.set('e', String(payload.expiresAt))
  if (payload.secret) params.set('s', payload.secret)
  return `obsidian://${PAIR_ACTION}?${params.toString()}`
}

/** 接受 obsidian:// 深链，也接受直接粘贴的 JSON（调试/旧二维码）。 */
export function parsePairingLink(input: string): PairingPayload | null {
  const text = input.trim()
  if (!text) return null
  if (text.startsWith('{')) {
    try {
      return normalizePayload(JSON.parse(text) as Record<string, unknown>)
    } catch {
      return null
    }
  }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'obsidian:' || url.hostname !== PAIR_ACTION) return null
  const get = (key: string): string => url.searchParams.get(key) ?? ''
  return normalizePayload({
    v: get('v'),
    address: get('a'),
    code: get('c'),
    deviceId: get('d'),
    deviceName: get('n'),
    platform: get('p'),
    expiresAt: get('e'),
    secret: get('s'),
  })
}

function textOf(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

export function normalizePayload(raw: Record<string, unknown>): PairingPayload | null {
  const address = textOf(raw.address ?? raw.a)
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/^wss?:\/\//, '')
    .replace(/\/+$/, '')
  const code = textOf(raw.code ?? raw.c).replace(/\D/g, '')
  const deviceId = textOf(raw.deviceId ?? raw.d).slice(0, 128)
  const deviceName = textOf(raw.deviceName ?? raw.n).slice(0, 128)
  const platform = raw.platform ?? raw.p
  const expiresAt = Number(raw.expiresAt ?? raw.e ?? 0)
  const v = Number(raw.v ?? PAIR_PROTOCOL)
  const rawSecret = textOf(raw.secret ?? raw.s)
  let secret: string | undefined
  if (rawSecret) {
    try {
      if (fromBase64(rawSecret).length !== 32) return null
      secret = rawSecret
    } catch {
      return null
    }
  }
  if (!address || !/:\d{1,5}$/.test(address)) return null
  if (!/^\d{6}$/.test(code)) return null
  if (!deviceId) return null
  if (!isPlatform(platform)) return null
  return {
    v: Number.isFinite(v) ? v : PAIR_PROTOCOL,
    address,
    code,
    secret,
    deviceId,
    deviceName: deviceName || 'device',
    platform,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
  }
}

export type PairingCheck = 'ok' | 'expired' | 'self' | 'version'

/** 扫码方在真正发配对请求前先做一次本地判断，省得白跑一趟网络。 */
export function checkPairing(
  payload: PairingPayload,
  opts: { now: number; selfDeviceId: string; protocol?: number },
): PairingCheck {
  if (payload.v !== (opts.protocol ?? PAIR_PROTOCOL)) return 'version'
  if (payload.expiresAt && opts.now > payload.expiresAt) return 'expired'
  if (payload.deviceId === opts.selfDeviceId) return 'self'
  return 'ok'
}
