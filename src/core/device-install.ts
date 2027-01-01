/**
 * 本机安装身份：用来识别「整库被拷到 / 同步到另一台设备」。
 *
 * 本机安装 id 只存当前设备 App 的 localStorage（不随库同步）；data root 里的
 * state.json 会记录所属安装 id 与平台。当另一台设备打开带他人 installId 的
 * state.json（例如整个库经网盘 / Syncthing 一起同步过去）时，不覆盖共享的
 * state.json，而是在数据根里另起本安装专属的 state.<installId>.json，并生成
 * 自己的 deviceId —— 否则两台设备共用同一个设备身份，扫码配对会被判成「自己」。
 */
import { randomHex } from './crypto'
import { emptyState } from './state'
import type { Platform, SyncState } from './types'

export const INSTALL_ID_STORAGE_KEY = 'bz-sync:install-id'
export const STATE_FILE_OWN = 'state.json'

export interface InstallStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export function normalizeInstallId(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return /^[a-f0-9]{8,32}$/.test(value) ? value : ''
}

export function newInstallId(): string {
  return randomHex(12)
}

/** 读本机安装 id；没有就生成并写回 localStorage。存储不可用返回 ''（退回旧行为）。 */
export function readInstallId(storage: InstallStorage | null | undefined): string {
  if (!storage) return ''
  try {
    const existing = normalizeInstallId(storage.getItem(INSTALL_ID_STORAGE_KEY))
    if (existing) return existing
    const created = newInstallId()
    storage.setItem(INSTALL_ID_STORAGE_KEY, created)
    return created
  } catch {
    return ''
  }
}

export function sidecarStateFile(installId: string): string {
  const id = normalizeInstallId(installId)
  return id ? `state.${id}.json` : STATE_FILE_OWN
}

function validState(value: SyncState | null | undefined): value is SyncState {
  return Boolean(value && typeof value === 'object' && typeof value.deviceId === 'string' && value.deviceId)
}

export interface StateLoadPlan {
  /** 本安装状态落盘文件名（共享 state.json 或专属 sidecar） */
  file: string
  state: SyncState
  /** 是否需要立刻写回（首次打标 / 换了新身份） */
  persist: boolean
  /** 非空表示识别出拷贝来的别人状态并换了新身份 */
  rotated: '' | 'foreign-install' | 'foreign-platform'
}

export function planStateLoad(input: {
  localInstallId: string
  platform: Platform
  /** 本安装专属 sidecar 的内容（没有为 null） */
  ownFile: SyncState | null
  /** 共享 state.json 的内容（没有为 null） */
  sharedFile: SyncState | null
  newDeviceId: () => string
}): StateLoadPlan {
  const localId = normalizeInstallId(input.localInstallId)
  const stamp = (source: SyncState): SyncState => {
    const next: SyncState = { ...source }
    if (localId) next.installId = localId
    next.platform = input.platform
    return next
  }

  // 1) 本安装专属状态已存在：一直用它（共享 state.json 后来被谁写都不影响）
  if (localId && validState(input.ownFile)) {
    const state = input.ownFile
    const dirty = state.installId !== localId || state.platform !== input.platform
    return { file: sidecarStateFile(localId), state: stamp(state), persist: dirty, rotated: '' }
  }

  // 2) 共享 state.json 存在
  if (validState(input.sharedFile)) {
    const shared = input.sharedFile
    const owner = normalizeInstallId(shared.installId)
    const foreignInstall = Boolean(localId && owner && owner !== localId)
    const foreignPlatform = Boolean(localId && !owner && shared.platform && shared.platform !== input.platform)
    if (foreignInstall || foreignPlatform) {
      const state = stamp(emptyState(input.newDeviceId()))
      return {
        file: localId ? sidecarStateFile(localId) : STATE_FILE_OWN,
        state,
        persist: true,
        rotated: foreignInstall ? 'foreign-install' : 'foreign-platform',
      }
    }
    const dirty = Boolean(localId && shared.installId !== localId) || shared.platform !== input.platform
    return { file: STATE_FILE_OWN, state: stamp(shared), persist: dirty, rotated: '' }
  }

  // 3) 全新库 / 全新设备
  const fresh = stamp(emptyState(input.newDeviceId()))
  return { file: STATE_FILE_OWN, state: fresh, persist: true, rotated: '' }
}
