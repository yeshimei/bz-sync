/** UI 对主插件的最小依赖面：模态框和设置页都只认这个接口。 */
import type { App } from 'obsidian'

import type { SyncEngine } from '../core/engine'
import type { ConflictRecord, PeerConfig, Settings } from '../core/types'
import type { T } from './common'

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
  ensurePairCode(): { code: string; expiresAt: number }
  refreshPairCode(): { code: string; expiresAt: number }
  addresses(): string[]
  addPeer(peer: PeerConfig): Promise<void>
  removePeer(id: string): Promise<void>
  syncPeer(id: string): Promise<void>
  syncAll(): Promise<void>
  rescan(): Promise<void>
  cleanResolved(): Promise<void>
  gc(): Promise<void>
  openCenter(): void
  openConflicts(): void
  openLogs(): void
  openResolver(conflict: ConflictRecord): void
  notify(message: string, timeout?: number): void
  openSettings(): void
}
