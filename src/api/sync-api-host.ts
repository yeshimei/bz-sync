/**
 * syncApi 门面的宿主接口。
 *
 * 门面（sync-api.ts）只通过这个形状取引擎 / 存储 / 授权 / 界面能力，
 * 不直接 import 插件实例、引擎或 obsidian；main.ts 在接线时把这些适配成
 * 下面的方法。接口方法可以是同步或异步，门面统一 await 收口。
 */

import type { SnapshotSource } from './snapshot'
import type { TranslateFn } from '../i18n/strings'

/** 本机在同步里的角色：host 服务端 / client 客户端 / null 未配对 */
export type SyncRole = 'host' | 'client' | null

export interface SyncStatusView {
  role: SyncRole
  online: boolean
  lastSyncAt: number | null
  syncing: boolean
  pendingConflicts: number
  paused: boolean
}

export interface DeviceView {
  id: string
  name: string
  online: boolean
  lastSeenAt: number | null
  transport: 'http' | 'ws' | 'p2p'
  platform: 'desktop' | 'mobile'
}

export interface ConflictView {
  id: string
  path: string
  kind: string
  createdAt: number
  summary?: string
}

export interface ConflictDetailView {
  id: string
  kind: 'file' | 'record'
  path: string
  reason: string
  createdAt: number
  peerId: string
  peerName: string
  localSize?: number
  remoteSize?: number
  localMtime?: number
  remoteMtime?: number
  fields?: string[]
  summary?: string
}

export interface LicenseView {
  tier: 'free' | 'pro' | 'patron'
  status: string
  exp: number
  patron: boolean
}

export type SyncLinkKind = 'github' | 'tutorial' | 'changelog' | 'support' | 'qq'

export interface SyncApiHost {
  /** 插件版本号（manifest.version） */
  version: string
  /** 文案翻译注入；缺省回退中文兜底 */
  translate?: TranslateFn
  /** 插件 manifest 原样返回（id / name / version / …） */
  manifest(): Record<string, unknown>
  /** 已注册命令清单（完整 id + 名称） */
  listCommands(): Array<{ id: string; name: string }>
  /** 按完整 id 执行命令；返回是否存在并执行 */
  executeCommand(id: string): boolean

  /* ---------------- 状态 / 快照 ---------------- */

  getStatus(): SyncStatusView | Promise<SyncStatusView>
  /** 收集快照碎片；门面再交给 buildSyncSnap 收口 */
  collectSnapshot(): SnapshotSource | Promise<SnapshotSource>

  /* ---------------- 设备 ---------------- */

  listDevices(): DeviceView[] | Promise<DeviceView[]>
  unpairDevice(id: string): void | Promise<void>

  /* ---------------- 冲突 ---------------- */

  listConflicts(): ConflictView[] | Promise<ConflictView[]>
  conflictDetail(id: string): ConflictDetailView | null | Promise<ConflictDetailView | null>
  resolveConflict(id: string, choice: 'local' | 'remote' | 'merge'): void | Promise<void>

  /* ---------------- 同步动作 ---------------- */

  syncNow(): void | Promise<void>
  pause(): void | Promise<void>
  resume(): void | Promise<void>

  /* ---------------- 界面入口 ---------------- */

  openCenter(page?: string): void | Promise<void>
  openSettings(): void | Promise<void>
  openConflicts(): void | Promise<void>
  openVersions(path?: string): void | Promise<void>
  openLedger(): void | Promise<void>
  openPatrons(): void | Promise<void>
  openChangelog(): void | Promise<void>
  /** 打开支持作者弹窗；旧宿主缺省时 SyncApi 回落到 openCenter('support')。 */
  openSupport?(): void | Promise<void>
  /** 打开设置并定位到指定分组；旧宿主缺省时回落到 openCenter('settings')。 */
  openSettingsGroup?(groupId: string): void | Promise<void>
  openLink(kind: SyncLinkKind): void | Promise<void>
  links(): Record<SyncLinkKind, string>

  /* ---------------- 维护 ---------------- */

  backupNow(): Promise<{ file: string; bytes: number }>
  restoreBackup(file?: string): Promise<{ restored: number }>
  exportDiagnostics(): Promise<{ path: string }>
  changeDataRoot(root: string): Promise<{ root: string; moved: number }>
  clearCache(): void | Promise<void>

  /* ---------------- 授权 ---------------- */

  licenseInfo(): LicenseView | Promise<LicenseView>
  activate(code: string): Promise<{ tier: 'pro' | 'patron'; exp: number }>
  deactivate(): void | Promise<void>
  checkLicense(): Promise<{ status: string; checkedAt: number }>
}
