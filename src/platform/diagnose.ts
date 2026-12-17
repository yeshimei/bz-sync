/** 每设备「测试连接」与配对预检：走注入的 http 做 hello + 鉴权 ping，输出纯分类。 */
import { classifyFailure, normalizeAddress, type Diagnosis } from '../core/diagnosis'
import type { Platform } from '../core/types'
import { helloPeer, PeerClient, type HttpFn } from './client'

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
