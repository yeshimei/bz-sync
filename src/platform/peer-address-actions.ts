/** 设备行「修改地址」的地址状态迁移：校验→用户保存（设置变化）→只测新地址→成功才记 lastGood。 */
import { normalizeAddress, recordPeerDiagnosis, type Diagnosis } from '../core/diagnosis'
import { markPeerAddressGood } from '../core/peer-address'
import type { PeerConfig } from '../core/types'

export interface AddressChangeDeps {
  /** 只测试这一个新地址（不回退到旧候补） */
  testAddress(address: string): Promise<Diagnosis>
  /** 用户设置保存（地址变化触发 S2 解除停止/清退避） */
  saveUserSettings(): Promise<void>
  /** 引擎内部保存（诊断/自愈字段，不触发 S2 settingsChanged） */
  saveInternalSettings(): Promise<void>
  noteManualTest(result: Diagnosis): void
  now?: () => number
}

export async function changePeerAddress(
  peer: PeerConfig,
  rawAddress: string,
  deps: AddressChangeDeps,
): Promise<Diagnosis> {
  const address = normalizeAddress(rawAddress)
  if (!address) return { ok: false, code: 'address-invalid', at: deps.now?.() ?? Date.now() }
  peer.address = address
  await deps.saveUserSettings()
  const result = await deps.testAddress(address)
  if (result.ok) markPeerAddressGood(peer, address)
  recordPeerDiagnosis(peer, result)
  await deps.saveInternalSettings()
  deps.noteManualTest(result)
  return result
}
