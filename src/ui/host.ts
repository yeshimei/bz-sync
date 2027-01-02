/** UI 对主插件的最小依赖面：模态框和设置页都只认这个接口。 */
import type { App } from 'obsidian'

import type { Announcement, AnnouncementTier, ChangelogRelease, ChangelogStatus } from '../data/changelog'
import type { BackupFile } from '../platform/backup-archive'
import type { Patron } from '../data/patrons'
import type { Diagnosis } from '../core/diagnosis'
import type { SyncEngine } from '../core/engine'
import type { ConflictRecord, PeerConfig, Settings, StorageConfig, UploadPreview, VersionEntry } from '../core/types'
import type { VersionPreview } from '../core/version-preview'
import type { ActivateResult, EntitlementSnapshot } from '../license/entitlement'

import type { DiscoveredPeer } from '../platform/discovery'
import type { LanPairHooks } from '../platform/lan-pair-client'
import type { LanPairPendingView } from '../platform/lan-pairing'
import type { LanAddressView } from '../platform/lan-address'
import type { T } from './common'
import type { PageId } from './contract'

/** 插件更新提醒条状态（壳 / 总览读取）。 */
export interface UpdateState {
  /** 最近一次核对时间戳（0 = 未核对） */
  checkedAt: number
  /** 远端最新版本号 */
  latest: string
  /** 已告知过用户的版本号（忽略态比对用） */
  notified: string
  /** 是否有可更新版本 */
  hasUpdate: boolean
}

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

/** 接入码（含网盘配置 + 空间码）解密后的只读预览：不返回任何凭据 */
export interface StorageAccessPreview {
  ok: boolean
  /** 存储类型 webdav / s3 */
  kind?: 'webdav' | 's3'
  /** 存储显示名（多为主机名） */
  name?: string
  endpoint?: string
  bucket?: string
  /** 空间指纹/空间码（用于显示指纹与核对；不含密钥以外的信息） */
  spaceCode?: string
  devices?: number
  files?: number
  code?: string
}

export interface StorageAccessJoinResult {
  ok: boolean
  storageId?: string
  code?: string
}

export interface StorageUploadPreview extends UploadPreview {
  /** 最近一次估算的云端已用字节 */
  usedBytes?: number
  /** 已保存的容量预算（字节） */
  quotaBytes?: number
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
  /** 手动触发一次局域网 HTTP 设备发现（手机端无 UDP 广播/本地 server 时的主发现通道） */
  refreshDiscovered?(): Promise<void>
  /** 通过二维码链接（obsidian://bz-sync-pair?... 或 JSON）完成配对，返回结果供 UI 展示 */
  pairFromLink?(link: string): Promise<{ ok: boolean; error?: string }>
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
  openCenter(page?: string): void
  /** 当前持久化界面语言偏好（auto 跟随 Obsidian）。 */
  uiLang?(): 'auto' | 'zh' | 'en'
  /** 切换界面语言并立即应用到已打开的同步壳与弹窗。 */
  setUiLang?(lang: 'auto' | 'zh' | 'en'): Promise<void>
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
  p2pState(): { role: 'host' | 'client' | null; code: string; connected: boolean; peers: string[]; error?: string }
  startP2PHost(): Promise<void>
  joinP2P(code: string): Promise<void>
  stopP2P(): void

  notify(message: string, timeout?: number): void
  openSettings(): void
  /** 可选：让 Obsidian 在插件卸载时自动清理 UI 定时器（设置页附近设备刷新） */
  registerWindowInterval?(handle: number): void
  /** 可选：设备列表/配置变更（配对添加、移除等）时通知已打开的设置页刷新；返回取消订阅。 */
  subscribePeersChanged?(listener: () => void): () => void

  // ────────────────────────── 新界面壳读取面（主线程接线） ──────────────────────────

  /** 当前授权快照（档位 / 设备数 / 有效期 / 离线宽限…） */
  getLicenseState(): EntitlementSnapshot
  /** 用激活码激活；返回 ok 与失败原因（接线到 entitlement.activateLicense） */
  activateLicense(code: string): Promise<ActivateResult>
  /** 解绑当前激活码（清掉落盘记录与内存态） */
  deactivateLicense(): Promise<void>
  /** 立即在线核对授权；返回是否成功与失败原因 */
  checkLicenseNow(): Promise<{ ok: boolean; error?: string }>

  /** 更新提醒条状态；无更新时 hasUpdate=false */
  updateState(): UpdateState
  /** 忽略当前版本提醒（落 notified 版本号） */
  dismissUpdate(): void

  /** 更新日志条目（远程 / 缓存 / 内置兜底，已按版本倒序） */
  changelog(): ChangelogRelease[]
  /** 服务端公告（无则 null） */
  announcement(): Announcement | null
  /** 当前公告档位（basic / pro / sponsor；拿不到授权信息按 basic） */
  getAnnouncementTier(): AnnouncementTier
  /** 本插件自己的已读兜底 id（data.json announcementSeenId） */
  announcementSeenId(): string
  /** 记录本次已读 id（兜底落 data.json） */
  recordAnnouncementSeen(id: string): void
  /** 支持者名单（远程 / 缓存 / 内置快照） */
  patrons(): Patron[]

  /** 数据根目录（空串 = 库内默认目录） */
  getDataRoot(): string
  /** 对应插件是否已安装（bz / bz-reader / bz-review / bz-bill / bz-home）；缺省实现视为已安装 */
  isPluginInstalled?(id: string): boolean
  /** 写入数据根目录并落盘 */
  setDataRoot(root: string): Promise<void>
  /** 立即整库备份；返回备份文件与字节数 */
  backupNow(): Promise<{ file: string; bytes: number }>
  /** 从备份恢复；返回恢复条目数 */
  restoreBackup(file?: string): Promise<{ restored: number }>

  /** 壳内跳转（页面批次通过 ctx.go 调用；宿主负责切换视图） */
  go(page: PageId): void
  /** 轻提示（壳内 Toast，区别于状态栏 Notify） */
  toast(message: string, icon?: string): void
  /** 外链打开（系统浏览器 / Electron shell） */
  openLink(url: string): void

  /** 可选：手动暂停态（总览页 paused 态判定） */
  isPaused?(): boolean
  /** 可选：暂停 / 恢复 */
  pause?(): void
  resume?(): void
  /** 可选：同步进度；无进度源返回 null */
  progress?(): { done: number; total: number; bytesDone?: number; bytesTotal?: number } | null
  /** 可选：停止本轮同步（在文件/对象边界生效） */
  stopSync?(): void
  /** 可选：是否已请求停止（显示「正在停止…」） */
  isStopping?(): boolean
  /** 可选：数据占用汇总（版本 + 备份等） */
  storageUsage?(): { bytes: number; versions: number; backups: number }
  /** 可选：备份清单（备份与恢复弹窗） */
  listBackups?(): Promise<BackupFile[]>
  /** 可选：更新日志加载态与重试（四态弹窗） */
  changelogStatus?(): ChangelogStatus
  refreshChangelog?(): Promise<boolean>
  /** 可选：设置恢复出厂默认（保留本机身份与已配对设备） */
  resetSettings?(): Promise<void>
  /** 可选：在文件管理器里定位数据根 */
  openDataRootFolder?(): void


  // ── 直连存储（WebDAV / S3）──
  saveStorage?(input: Partial<StorageConfig>): Promise<StorageConfig | null>
  removeStorage?(id: string): Promise<void>
  testStorage?(id: string): Promise<StorageTestResult>
  testStorageConfig?(config: StorageConfig): Promise<StorageTestResult>
  syncStorage?(id: string): Promise<void>
  createStorageSpace?(id: string): Promise<StorageSpaceInfo | null>
  previewStorageJoin?(id: string, rawCode: string): Promise<StorageJoinPreview>
  joinStorageSpace?(id: string, rawCode: string): Promise<boolean>
  /** 接入码只读预览：解密 token（口令 pin）并读取远端设备/文件数，不写设置、不保存凭据 */
  previewStorageAccess?(token: string, pin: string): Promise<StorageAccessPreview>
  /** 接入码加入：解密后保存存储配置 + 空间码并开始同步 */
  joinStorageAccess?(token: string, pin: string): Promise<StorageAccessJoinResult>
  acceptStorageRollback?(storageId: string, deviceId: string): Promise<boolean>
  /** 可选：首次同步前只读体积预检（文件数 / 字节 / 最大文件 / 前 5 大目录） */
  previewStorageUpload?(id: string): Promise<StorageUploadPreview | null>
  /** 可选：确认首次同步前预检并保存容量预算（MB，缺省/0 = 不设限） */
  confirmStoragePreflight?(id: string, quotaMB?: number): Promise<boolean>

  // ── Hub 中继（配置与凭据仅存 data.json）──
  openHubModal?(prefillLink?: string): void
  hubStatus?(): HubStatusView
  testHub?(hubUrl?: string): Promise<{ ok: boolean; version?: string; code?: string }>
  saveHubServerUrl?(hubUrl: string): Promise<{ ok: boolean; code?: string }>
  joinHubInvite?(link: string): Promise<{ ok: boolean; code?: string }>
  createHubVault?(opts: { hubUrl: string; adminToken: string }): Promise<{ ok: boolean; code?: string }>
  connectHubWithToken?(opts: {
    hubUrl: string
    vaultId: string
    token: string
    vk: string
    deviceId?: string
  }): Promise<{ ok: boolean; code?: string }>
  inviteToHub?(ttlSec?: number): Promise<{ ok: boolean; code?: string; link?: string; expiresAt?: number }>
  syncHubNow?(): Promise<{ ok: boolean; code?: string }>
  disconnectHub?(): Promise<void>

}

export interface HubStatusView {
  configured: boolean
  hubUrl: string
  vaultId: string
  deviceId: string
  autoSync: boolean
  syncing: boolean
  lastSyncAt?: number
  lastError?: string
}
