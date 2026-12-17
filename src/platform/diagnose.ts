/** 每设备「测试连接」与配对预检：走注入的 http 做 hello + 鉴权 ping，输出纯分类。 */
import { isUnrecoverableCode } from '../core/backoff'
import { classifyFailure, normalizeAddress, type Diagnosis } from '../core/diagnosis'
import type { Platform } from '../core/types'
import { helloPeer, PeerClient, type HttpFn } from './client'

/** 候补地址预检用的短超时（每个地址的 hello / ping 请求各自计时）。 */
export const CANDIDATE_PROBE_TIMEOUT_MS = 3_000

export interface TestPeerOptions {
  address: string
  http: HttpFn
  /** 已配对设备的 token；没有则只做 hello 预检 */
  token?: string
  /** 本机 deviceId（鉴权请求需要） */
  deviceId?: string
  deviceName?: string
  platform?: Platform
  encryption?: boolean
  /** 期望对端的 deviceId；用于设备身份不符判断 */
  expectedDeviceId?: string
  timeoutMs?: number
  now?: () => number
}

export async function testPeerConnection(opts: TestPeerOptions): Promise<Diagnosis> {
  const startedAt = opts.now?.() ?? Date.now()
  const doneAt = (): number => opts.now?.() ?? Date.now()
  const address = normalizeAddress(opts.address)
  if (!address) return { ok: false, code: 'address-invalid', at: startedAt }
  let hello: { deviceId: string; deviceName: string; platform: Platform }
  try {
    hello = await helloPeer({ address, http: opts.http, timeoutMs: opts.timeoutMs ?? 5000 })
  } catch (error) {
    return { ok: false, code: classifyFailure(error), at: doneAt() }
  }
  if (opts.expectedDeviceId && hello.deviceId !== opts.expectedDeviceId) {
    return { ok: false, code: 'device-mismatch', at: doneAt() }
  }
  if (!opts.token) return { ok: true, code: 'ok', at: doneAt(), deviceName: hello.deviceName, platform: hello.platform }
  try {
    const client = new PeerClient({
      address,
      token: opts.token,
      deviceId: opts.deviceId ?? '',
      deviceName: opts.deviceName ?? '',
      platform: opts.platform ?? 'desktop',
      encryption: opts.encryption !== false,
      timeoutMs: opts.timeoutMs ?? 5000,
      http: opts.http,
    })
    await client.ping()
  } catch (error) {
    return { ok: false, code: classifyFailure(error), at: doneAt() }
  }
  // 成功结果的时间戳取完成时刻，避免慢测试的开始时间被并发同步的失败记录压过
  return { ok: true, code: 'ok', at: doneAt(), deviceName: hello.deviceName, platform: hello.platform }
}

export interface PeerCandidateTestOptions extends Omit<TestPeerOptions, 'address'> {
  candidates: string[]
}

export interface PeerCandidateTestResult {
  /** 最后尝试的有效诊断；任一成功则为成功结果 */
  result: Diagnosis
  /** 成功时命中的归一地址 */
  address?: string
  /** 按序实际尝试过的归一地址（非法/重复剔除） */
  tried: string[]
}

/** 按候选顺序逐地址做 hello(deviceId 必须匹配) + 鉴权 ping；不可恢复分类立即停。 */
export async function testPeerCandidates(opts: PeerCandidateTestOptions): Promise<PeerCandidateTestResult> {
  const tried: string[] = []
  const seen = new Set<string>()
  let last: Diagnosis = { ok: false, code: 'address-invalid', at: opts.now?.() ?? Date.now() }
  for (const raw of opts.candidates) {
    const address = normalizeAddress(raw)
    if (!address || seen.has(address)) continue
    seen.add(address)
    tried.push(address)
    const result = await testPeerConnection({ ...opts, address })
    last = result
    if (result.ok) return { result, address, tried }
    if (isUnrecoverableCode(result.code)) break
  }
  return { result: last, tried }
}
