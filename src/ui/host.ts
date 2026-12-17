/** UI 对主插件的最小依赖面：模态框和设置页都只认这个接口。 */
import type { App } from 'obsidian'

import type { Diagnosis } from '../core/diagnosis'
import type { SyncEngine } from '../core/engine'
import type { ConflictRecord, PeerConfig, Settings, StorageConfig, VersionEntry } from '../core/types'
import type { VersionPreview } from '../core/version-preview'
import type { DiscoveredPeer } from '../platform/discovery'
import type { LanPairHooks } from '../platform/lan-pair-client'
import type { LanPairPendingView } from '../platform/lan-pairing'
import type { LanAddressView } from '../platform/lan-address'
import type { T } from './common'

export interface StorageTestResult {
  ok: boolean
  /** 失败分类码（安全短码；不展示原始 message） */
  code?: string
}

export interface StorageSpaceInfo {
  spaceCode: string
  fingerprint: string
}

export interface StorageJoinPreview {
  ok: boolean
  spaceCode?: string
  /** 远端已有设备数（含本机存储身份之外的） */
  devices?: number
  /** 远端所有设备的存活文件路径并集数 */
  files?: number
  /** 失败时的安全短码 */
  code?: string
}

export interface SyncHost {
  app: App
  settings: Settings
  engine: SyncEngine
  t: T
  version: string
  isMobile: boolean
  server: { port: number } | null
  serverError?: string
  saveSettings(): Promise<void>
  restartServer(): Promise<void>
  ensurePairCode(): { code: string; expiresAt: number; secret?: string }
  refreshPairCode(): { code: string; expiresAt: number; secret?: string }
  addresses(): string[]
  /** 全部网卡地址（含被排除的）及原因，供「查看全部地址」使用 */
  addressViews(): LanAddressView[]
  pairLink(address?: string): string
  showPairQr(): void
  discoveredPeers(): DiscoveredPeer[]
  /** S7 发现一键配对（hello 核对 deviceId → 确认码等待 → 允许后落 peer 默认 WS 并触发首次同步） */
  pairDiscovered(peer: DiscoveredPeer, hooks?: LanPairHooks): Promise<void>
  /** 对端桌面待确认的发现配对请求（仅在内存，含 UI 展示的一次性确认码） */
  pendingPairRequests(): LanPairPendingView[]
  respondPairRequest(id: string, allow: boolean): Promise<{ ok: boolean; error?: string }>
  addPeer(peer: PeerConfig): Promise<void>
  removePeer(id: string): Promise<void>
  syncPeer(id: string): Promise<void>
  /** 测试已配对设备的连接并持久化成功/失败记录 */
  testPeer(id: string): Promise<Diagnosis>
  /** 校验新地址、保存并立即测试；成功才刷新 lastGoodAddress */
  changePeerAddress(id: string, rawAddress: string): Promise<Diagnosis>
  syncAll(): Promise<void>
  rescan(): Promise<void>
  /** 导出脱敏 markdown + json 诊断到插件目录 */
  exportDiagnostics(): Promise<void>
  cleanResolved(): Promise<void>
  gc(): Promise<void>
  openCenter(): void
  openConflicts(): void
  openLogs(): void
  openResolver(conflict: ConflictRecord): void
  fileVersions(path: string): VersionEntry[]
  allVersions(): VersionEntry[]
  versionUsage(): { count: number; bytes: number }
  previewVersion(hash: string): Promise<VersionPreview>
  restoreVersion(path: string, hash: string): Promise<void>
  restoreVersions(items: Array<{ path: string; hash: string }>): Promise<Array<{ path: string; hash: string; ok: boolean; error?: string }>>
  openVersions(path: string): void
  openRestoreCenter(): void
  notify(message: string, timeout?: number): void
  openSettings(): void
  /** 可选：让 Obsidian 在插件卸载时自动清理 UI 定时器（设置页附近设备刷新） */
  registerWindowInterval?(handle: number): void
  /** 可选：设备列表/配置变更（配对添加、移除等）时通知已打开的设置页刷新；返回取消订阅。 */
  subscribePeersChanged?(listener: () => void): () => void
  // ── 直连存储（WebDAV）；可选以兼容旧测试 stub ──
  /** 新增或更新一个直连存储（内部 normalizeStorages；密码留空=沿用旧值）；无效返回 null */
  saveStorage?(input: Partial<StorageConfig>): Promise<StorageConfig | null>
  removeStorage?(id: string): Promise<void>
  /** 用已保存的配置测试连接（WebdavStore.testConnection：MKCOL→PUT→GET→DELETE 探针） */
  testStorage?(id: string): Promise<StorageTestResult>
  /** 用草稿配置测试连接（不保存；编辑弹层用） */
  testStorageConfig?(config: StorageConfig): Promise<StorageTestResult>
  /** 立即同步一个直连存储（含所有远端设备 + 发布本机 manifest） */
  syncStorage?(id: string): Promise<void>
  /** 生成并保存新的空间码（覆盖旧空间码；旧空间远端数据不删除）；返回新空间码与指纹 */
  createStorageSpace?(id: string): Promise<StorageSpaceInfo | null>
  /** 只读预览：解析空间码、列远端设备并统计文件数；不写本地状态/不保存 */
  previewStorageJoin?(id: string, rawCode: string): Promise<StorageJoinPreview>
  /** 保存空间码并开始同步（加入/更换空间；不清空本库） */
  joinStorageSpace?(id: string, rawCode: string): Promise<boolean>
  /** 接受某台远端设备的回退（清 observed + 重置该设备本地基线） */
  acceptStorageRollback?(storageId: string, deviceId: string): Promise<boolean>
}
