/** 每设备地址记忆：候选构造 / 发现候补 / 成功地址刷新。纯函数，不读网络、不写设置。 */
import { normalizeAddress } from './diagnosis'
import type { PeerConfig } from './types'

export type PeerAddressSource = 'current' | 'last-good' | 'discovered'

export interface PeerAddressCandidate {
  /** 归一后的 host:port；p2p 设备为 `p2p:<deviceId>` */

  address: string
  source: PeerAddressSource
}

const P2P_ADDRESS_PATTERN = /^p2p:[A-Za-z0-9]{8,64}$/

/** P2P 设备的逻辑地址（`p2p:<deviceId>`）：不是 host:port，不走网络地址校验。 */
export function normalizeP2pAddress(raw: string | undefined): string {
  const value = String(raw ?? '').trim()
  return P2P_ADDRESS_PATTERN.test(value) ? value : ''
}

function normalizeCandidateAddress(raw: string | undefined): string {
  return normalizeP2pAddress(raw) || normalizeAddress(String(raw ?? ''))
}


/** 候选顺序：当前 address → 上次可用 lastGoodAddress → 最近发现且 deviceId 匹配的 lastDiscoveredAddress。
 *  非法值丢弃；归一后相同只留第一次出现的那项。 */
export function peerAddressCandidates(
  peer: Pick<PeerConfig, 'address' | 'lastGoodAddress' | 'lastDiscoveredAddress'>,
): PeerAddressCandidate[] {
  const out: PeerAddressCandidate[] = []
  const seen = new Set<string>()
  const add = (raw: string | undefined, source: PeerAddressSource): void => {
    if (!raw) return
    const address = normalizeCandidateAddress(raw)

    if (!address || seen.has(address)) return
    seen.add(address)
    out.push({ address, source })
  }
  add(peer.address, 'current')
  add(peer.lastGoodAddress, 'last-good')
  add(peer.lastDiscoveredAddress, 'discovered')
  return out
}

/** UDP 发现到已配对设备：只更新合法候补地址，绝不改当前 address。返回是否变化。 */
export function recordPeerDiscovery(peer: PeerConfig, address: string): boolean {
  const normalized = normalizeAddress(address)
  if (!normalized || peer.lastDiscoveredAddress === normalized) return false
  peer.lastDiscoveredAddress = normalized
  return true
}

/** main.testPeer 回写前核对：在飞测试结果只对发射时同一个（地址 + 令牌）有效，避免同地址换 token 误记成功。 */
export function isSamePeerTarget(
  current: Pick<PeerConfig, 'address' | 'token'> | undefined,
  launch: Pick<PeerConfig, 'address' | 'token'>,
): boolean {
  return current !== undefined && current.address === launch.address && current.token === launch.token
}

/** 纯客户端设备（如手机）：没有本地服务，本机无法主动连接/测试，只能等它发起同步。P2P 角色由 host 另行判定。 */
export function isClientOnlyPeer(peer: Pick<PeerConfig, 'hasServer' | 'transport'>): boolean {
  return peer.hasServer === false && peer.transport !== 'p2p'
}

/** 同步/测试连接成功：把验证通过的归一地址写为当前 address 与 lastGoodAddress。非法值不动。 */
export function markPeerAddressGood(peer: PeerConfig, address: string): boolean {
  const normalized = normalizeAddress(address)
  if (!normalized) return false
  peer.address = normalized
  peer.lastGoodAddress = normalized
  return true
}

/**
 * 候补地址的明文模式安全口径（S3 review R1）：加密关闭时 hello.deviceId 未鉴权，
 * 只允许用户当前配置的地址（current），绝不自动把明文 token 发给 lastGood/discovered 候补。
 */
export function selectPeerCandidateAddresses(
  peer: Pick<PeerConfig, 'address' | 'lastGoodAddress' | 'lastDiscoveredAddress'>,
  allowCandidates: boolean,
): string[] {
  const candidates = peerAddressCandidates(peer)
  return (allowCandidates ? candidates : candidates.filter((candidate) => candidate.source === 'current')).map(
    (candidate) => candidate.address,
  )
}
