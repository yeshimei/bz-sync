/**
 * P2P 房间派生：纯函数，不依赖 Trystero 与 Obsidian。
 *
 * 注意：房间名/密码都不混入 vaultId——两台设备的库不一定相同；
 * 六位码只有约 20 bit 熵，仅作首次配对窗口，配对后固定房间改用 24 字节随机 token。
 */
import { sha256Text } from '../core/hash'

/** 首次配对：六位码 → 房间名（匿名可枚举，只在十分钟配对窗口内使用）。 */
export function p2pRoomId(code: string): string {
  return `bz-${sha256Text(`bz-sync-room:${code}`).slice(0, 32)}`
}

/** 首次配对：六位码 → 房间密码；Trystero 内部还会做 PBKDF2 派生。 */
export function p2pPassword(code: string): string {
  return `bz-sync:${code}:v1`
}

/** 已配对设备之间按 token + 双方 deviceId 派生固定房间；与设备顺序无关。 */
export function p2pPairRoomId(deviceA: string, deviceB: string, token: string): string {
  const pair = [deviceA, deviceB].sort().join(':')
  return `bz-${sha256Text(`bz-sync-pair:${pair}:${token}`).slice(0, 32)}`
}

/** 固定房间密码只用配对 token；只有两台已配对设备知道。 */
export function p2pPairPassword(token: string): string {
  return `bz-sync-pair:${token}:v1`
}
