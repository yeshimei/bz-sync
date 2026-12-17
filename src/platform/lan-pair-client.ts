/**
 * 发现一键配对的请求端流程：
 * hello 校验发现记录身份 → 生成 requestId/ECDH 密钥发起请求（请求体不含确认码）
 * → 目标设备本机生成 12 位 Crockford Base32 确认码（约 60 bit 熵）只显示在其屏幕
 * → 目标用户允许 + 请求端用户读取对端屏幕码并输入（去连字符/空白、转大写归一化）
 * → 用新协议独立 KDF 派生 auth key，计算 ECDH/HMAC proof（只发送 proof，不上网确认码）
 * → 恒定时间验证响应 serverProof 后才解密 token 并绑定校验身份。
 * 请求端不持有/不显示目标确认码原文；确认码只在本机输入内存中用于本地 KDF/HMAC 计算，不写日志/错误/存储。
 */
import { randomHex, openValue } from '../core/crypto'
import type { PairLanCompleteReply, PairLanCompleteResponse, PairResponse } from '../core/protocol'
import type { Platform } from '../core/types'
import {
  createPairKeyPair,
  derivePairSecret,
  makePairProof,
  makePairServerProof,
  normalizePairLanCode,
  pairLanAuthKeyForCode,
  verifyPairServerProof,
  pairSessionKey,
  pairTranscript,
} from '../core/pair-crypto'
import { SyncHttpError, helloPeer, type HttpFn } from './client'
import { LAN_PAIR_WAIT_TIMEOUT_MS } from './lan-pairing'

export interface LanPairHooks {
  /** 请求端 UI：提示用户读取目标设备屏幕上的 12 位确认码并输入；只在本地内存返回，不随请求发送 */
  requestCode?: (context: { expiresAt: number }) => Promise<string> | string
  onStatus?: (status: 'waiting' | 'allowed') => void
  signal?: AbortSignal
}

export interface PairWithPeerLanOptions extends LanPairHooks {
  /** 仅直接调用客户端/测试时直接提供码；生产 host/UI 路径只传 requestCode，不暴露该快捷口 */
  code?: string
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

interface CodeState {
  done: boolean
  value?: string
  error?: unknown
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

/** 等用户输入目标屏幕上的确认码，同时遵守整体等待截止/取消信号（不读取/不推断任何远程码）。 */
function waitForUserCode(
  state: CodeState,
  deadline: number,
  now: () => number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let timer: number | null = null
    const cleanup = (): void => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (): void => {
      if (state.done) {
        cleanup()
        if (state.error) {
          reject(state.error instanceof Error ? state.error : new SyncHttpError('pair-failed'))
        } else {
          resolve(String(state.value ?? '').trim())
        }
        return
      }
      cleanup()
      reject(new SyncHttpError('pair-code-required'))
    }
    const onAbort = (): void => {
      cleanup()
      reject(abortError())
    }
    const poll = (): void => {
      if (signal?.aborted) {
        onAbort()
        return
      }
      if (state.done) {
        finish()
        return
      }
      if (now() >= deadline) {
        cleanup()
        reject(new SyncHttpError('pair-timeout'))
        return
      }
      timer = window.setTimeout(poll, 15)
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    poll()
  })
}

/** 发现一键配对请求端：hello 核对 discovered deviceId → 等待目标本机确认码由用户输入 → 允许后兑换 token。 */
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

  const verifiedDeviceId = hello.deviceId
  const requestId = randomHex(16)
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

  // H2：请求体不包含确认码；码由目标本机生成并只显示在目标屏幕
  let requestRes: { status: number; text: string }
  try {
    requestRes = await postLan(opts.http, opts.address, {
      op: 'pair-lan-request',
      protocol: 1,
      requestId,
      deviceId: opts.deviceId,
      deviceName: opts.deviceName,
      platform: opts.platform,
      publicKey: keys.publicKey,
    })
  } catch (error) {
    // 请求可能已在目标创建但响应超时/丢包：best-effort 取消，随后原样报错
    await cancelRequest()
    throw error
  }
  if (requestRes.status !== 200) {
    // R6：非 200 也可能发生在代理/异常服务已落 pending 后；best-effort 取消，再由调用方报原错误
    await cancelRequest()
    throw codeError(requestRes, 'pair-failed')
  }
  // M2：对端已创建 pending 后，任何解析/字段失败都必须 best-effort 取消，别把待确认请求留 10 分钟
  let serverPublicKey = ''
  let salt = ''
  let expiresAt = 0
  try {
    let created: { ok?: unknown; requestId?: unknown; serverPublicKey?: unknown; salt?: unknown; expiresAt?: unknown }
    try {
      created = JSON.parse(requestRes.text) as typeof created
    } catch {
      throw new SyncHttpError('pair-failed')
    }
    if (!created || created.ok !== true) throw new SyncHttpError('pair-failed')
    serverPublicKey = typeof created.serverPublicKey === 'string' ? created.serverPublicKey : ''
    salt = typeof created.salt === 'string' ? created.salt : ''
    expiresAt = typeof created.expiresAt === 'number' ? created.expiresAt : 0
    if (!serverPublicKey || !salt || !expiresAt) throw new SyncHttpError('pair-failed')
  } catch (error) {
    await cancelRequest()
    throw error
  }

  const codeState: CodeState =
    typeof opts.code === 'string'
      ? { done: true, value: opts.code }
      : { done: false }
  if (!codeState.done && opts.requestCode) {
    const requestCode = opts.requestCode
    Promise.resolve()
      .then(() => requestCode({ expiresAt }))
      .then(
        (value) => {
          codeState.value = String(value ?? '')
          codeState.done = true
        },
        (error: unknown) => {
          codeState.error = error
          codeState.done = true
        },
      )
  }
  opts.onStatus?.('waiting')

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
        case 'completing':
          throw new SyncHttpError('pair-request-busy')
        default:
          throw new SyncHttpError('pair-failed')
      }
    }
    opts.onStatus?.('allowed')

    if (!codeState.done && !opts.requestCode) throw new SyncHttpError('pair-code-required')
    const rawCode = await waitForUserCode(codeState, deadline, now, opts.signal)
    // 归一化去连字符/空白并转大写；旧 6 位数字、含 I/L/O/U 或长度不符一律视为错码
    const code = normalizePairLanCode(rawCode)
    if (!code) throw new SyncHttpError('pair-code-wrong')

    const transcript = pairTranscript({
      pairId: requestId,
      salt,
      serverPublicKey,
      clientPublicKey: keys.publicKey,
      authMode: 'code',
    })
    const authKey = await pairLanAuthKeyForCode(code)
    const proof = await makePairProof(authKey, transcript)
    const completeRes = await postLan(opts.http, opts.address, {
      op: 'pair-lan-complete',
      protocol: 1,
      requestId,
      proof,
    }, 10_000)
    if (completeRes.status !== 200) throw codeError(completeRes, 'pair-failed')
    // R1：先解析明文包装并恒定时间验证应答方 serverProof，验证通过前绝不解密/接受 token
    let reply: PairLanCompleteReply
    try {
      reply = JSON.parse(completeRes.text) as PairLanCompleteReply
    } catch {
      throw new SyncHttpError('pair-server-unverified')
    }
    if (
      !reply ||
      reply.ok !== true ||
      typeof reply.serverProof !== 'string' ||
      !reply.serverProof ||
      typeof reply.sealed !== 'string' ||
      !reply.sealed
    ) {
      throw new SyncHttpError('pair-server-unverified')
    }
    const envelope: PairLanCompleteResponse = reply
    const expectedServerProof = await makePairServerProof(authKey, transcript)
    if (!verifyPairServerProof(expectedServerProof, envelope.serverProof)) {
      throw new SyncHttpError('pair-server-unverified')
    }
    const shared = await derivePairSecret(keys.privateKey, serverPublicKey)
    const sessionKey = await pairSessionKey(shared, transcript)
    const parsed = await openValue<PairResponse>(envelope.sealed, sessionKey)
    // H2：绑定校验——解密响应的 peerId/deviceId 必须都是 hello 已验证的目标身份，否则不返回/不落 peer
    if (
      !parsed.ok ||
      !parsed.token ||
      parsed.peerId !== verifiedDeviceId ||
      parsed.deviceId !== verifiedDeviceId
    ) {
      throw new SyncHttpError('pair-device-mismatch')
    }
    return {
      token: parsed.token,
      peerId: verifiedDeviceId,
      deviceId: verifiedDeviceId,
      deviceName: parsed.deviceName || hello.deviceName,
      platform: parsed.platform,
    }
  } catch (error) {
    // M2：请求已创建后任何失败/取消/超时都 best-effort 取消对端 pending，避免占用/遗留弹层
    await cancelRequest()
    throw error
  }
}
