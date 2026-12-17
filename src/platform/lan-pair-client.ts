/**
 * 发现一键配对的请求端流程：
 * hello 校验发现记录身份 → 生成 6 位确认码/ECDH 密钥发起请求 → 显示/等待对端用户允许（可取消/60s 超时）
 * → 允许后用确认码作 auth key 计算既有 ECDH/HMAC 证明并解密一次性 token。
 * 确认码只在内存与本机 UI 展示，不写日志、不进错误文本。
 */
import { randomBytes, randomHex, openValue } from '../core/crypto'
import type { PairResponse } from '../core/protocol'
import type { Platform } from '../core/types'
import {
  createPairKeyPair,
  derivePairSecret,
  makePairProof,
  pairAuthKeyForCode,
  pairSessionKey,
  pairTranscript,
} from '../core/pair-crypto'
import { SyncHttpError, helloPeer, type HttpFn } from './client'
import { LAN_PAIR_WAIT_TIMEOUT_MS } from './lan-pairing'

export interface LanPairHooks {
  onCode?: (code: string, expiresAt: number) => void
  onStatus?: (status: 'waiting' | 'allowed') => void
  signal?: AbortSignal
}

export interface PairWithPeerLanOptions extends LanPairHooks {
  address: string
  http: HttpFn
  deviceId: string
  deviceName: string
  platform: Platform
  expectedDeviceId?: string
  pollIntervalMs?: number
  timeoutMs?: number
  helloTimeoutMs?: number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface LanPairClientResult {
  token: string
  peerId: string
  deviceId: string
  deviceName: string
  platform: Platform
}

function endpoint(address: string): string {
  const base = address.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')
  return `http://${base}/api`
}

function codeError(res: { status: number; text: string }, fallback: string): SyncHttpError {
  let code = ''
  try {
    const parsed = JSON.parse(res.text) as { error?: unknown }
    if (typeof parsed.error === 'string' && parsed.error) code = parsed.error
  } catch {
    /* 非 JSON 按 HTTP 状态 */
  }
  if (!code) code = res.status === 403 ? fallback : `http-${res.status}`
  return new SyncHttpError(code, res.status)
}

function randomSixDigitCode(): string {
  const bytes = randomBytes(4)
  const n = (((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)) >>> 0
  return String(n % 1_000_000).padStart(6, '0')
}

function abortError(): SyncHttpError {
  return new SyncHttpError('pair-cancelled')
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(1, ms))
    const onAbort = (): void => {
      window.clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function postLan(
  http: HttpFn,
  address: string,
  payload: Record<string, unknown>,
  timeoutMs = 5_000,
): Promise<{ status: number; text: string }> {
  let timer: number | null = null
  try {
    const result = await Promise.race([
      http({
        url: endpoint(address),
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify(payload),
      }),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new SyncHttpError('timeout')), timeoutMs)
      }),
    ])
    return { status: result.status, text: result.text }
  } finally {
    if (timer) window.clearTimeout(timer)
  }
}

/** 发现一键配对请求端：hello 核对 discovered deviceId，然后等待对端桌面允许并兑换 token（只落本机）。 */
export async function pairWithPeerLan(opts: PairWithPeerLanOptions): Promise<LanPairClientResult> {
  if (opts.expectedDeviceId && opts.expectedDeviceId === opts.deviceId) throw new SyncHttpError('pair-self')
  const hello = await helloPeer({
    address: opts.address,
    http: opts.http,
    timeoutMs: opts.helloTimeoutMs,
    expectedDeviceId: opts.expectedDeviceId,
  })
  if (hello.deviceId === opts.deviceId) throw new SyncHttpError('pair-self')
  if (opts.expectedDeviceId && hello.deviceId !== opts.expectedDeviceId) {
    throw new SyncHttpError('pair-device-mismatch')
  }
  if (opts.signal?.aborted) throw abortError()

  const requestId = randomHex(16)
  const code = randomSixDigitCode()
  const keys = await createPairKeyPair()
  const sleep = opts.sleep ?? defaultSleep
  const now = opts.now ?? (() => Date.now())
  const pollIntervalMs = opts.pollIntervalMs ?? 800
  const timeoutMs = opts.timeoutMs ?? LAN_PAIR_WAIT_TIMEOUT_MS

  const cancelRequest = async (): Promise<void> => {
    try {
      await postLan(opts.http, opts.address, { op: 'pair-lan-cancel', protocol: 1, requestId }, 1_500)
    } catch {
      /* 取消失败不影响本机超时/取消清理 */
    }
  }

  const requestRes = await postLan(opts.http, opts.address, {
    op: 'pair-lan-request',
    protocol: 1,
    requestId,
    code,
    deviceId: opts.deviceId,
    deviceName: opts.deviceName,
    platform: opts.platform,
    publicKey: keys.publicKey,
  })
  if (requestRes.status !== 200) throw codeError(requestRes, 'pair-failed')
  let created: { ok?: unknown; requestId?: unknown; serverPublicKey?: unknown; salt?: unknown; expiresAt?: unknown }
  try {
    created = JSON.parse(requestRes.text) as typeof created
  } catch {
    throw new SyncHttpError('pair-failed')
  }
  if (!created || created.ok !== true) throw new SyncHttpError('pair-failed')
  const serverPublicKey = typeof created.serverPublicKey === 'string' ? created.serverPublicKey : ''
  const salt = typeof created.salt === 'string' ? created.salt : ''
  const expiresAt = typeof created.expiresAt === 'number' ? created.expiresAt : 0
  if (!serverPublicKey || !salt || !expiresAt) throw new SyncHttpError('pair-failed')
  opts.onCode?.(code, expiresAt)

  let allowed = false
  try {
    const deadline = now() + timeoutMs
    while (!allowed) {
      if (opts.signal?.aborted) throw abortError()
      if (now() >= deadline) throw new SyncHttpError('pair-timeout')
      const statusRes = await postLan(opts.http, opts.address, { op: 'pair-lan-status', protocol: 1, requestId }, 5_000)
      if (statusRes.status !== 200) throw codeError(statusRes, 'pair-failed')
      let state: { ok?: unknown; status?: unknown; error?: unknown }
      try {
        state = JSON.parse(statusRes.text) as typeof state
      } catch {
        throw new SyncHttpError('pair-failed')
      }
      if (!state || state.ok !== true) {
        throw new SyncHttpError(typeof state?.error === 'string' ? state.error : 'pair-failed')
      }
      switch (state.status) {
        case 'pending':
          await sleep(pollIntervalMs, opts.signal)
          break
        case 'allowed':
          allowed = true
          break
        case 'rejected':
          throw new SyncHttpError('pair-rejected')
        case 'cancelled':
          throw new SyncHttpError('pair-cancelled')
        case 'expired':
          throw new SyncHttpError('pair-expired')
        case 'completed':
          throw new SyncHttpError('pair-request-used')
        default:
          throw new SyncHttpError('pair-failed')
      }
    }
    opts.onStatus?.('allowed')

    const transcript = pairTranscript({
      pairId: requestId,
      salt,
      serverPublicKey,
      clientPublicKey: keys.publicKey,
      authMode: 'code',
    })
    const authKey = await pairAuthKeyForCode(code)
    const proof = await makePairProof(authKey, transcript)
    const completeRes = await postLan(opts.http, opts.address, {
      op: 'pair-lan-complete',
      protocol: 1,
      requestId,
      proof,
    }, 10_000)
    if (completeRes.status !== 200) throw codeError(completeRes, 'pair-failed')
    const shared = await derivePairSecret(keys.privateKey, serverPublicKey)
    const sessionKey = await pairSessionKey(shared, transcript)
    const parsed = await openValue<PairResponse>(completeRes.text, sessionKey)
    if (!parsed.ok || !parsed.token) throw new SyncHttpError('pair-rejected')
    return {
      token: parsed.token,
      peerId: parsed.peerId,
      deviceId: parsed.deviceId,
      deviceName: parsed.deviceName,
      platform: parsed.platform,
    }
  } catch (error) {
    const codeName = error instanceof SyncHttpError ? error.code : ''
    if (codeName === 'pair-cancelled' || codeName === 'pair-timeout') await cancelRequest()
    throw error
  }
}
