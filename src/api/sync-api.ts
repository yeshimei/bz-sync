/**
 * bz sync 跨插件门面（syncApi）。
 *
 * 对标 bz-bill 的 billApi / bz-review 的 reviewApi：bz-home 通过
 * `app.plugins.plugins['bz-sync'].syncApi` 探测，没有 / 版本旧一律安全降级，
 * 门面不抛错——任何宿主方法异常都收口成 `{ ok:false, message }`。
 *
 * 能力全部由 host 接口适配进来，本模块不 import obsidian，可在 Node 下单测。
 */

import { buildSyncSnap, type SyncSnap } from './snapshot'
import type { TranslateFn } from '../i18n/strings'
import type {
  ConflictDetailView,
  ConflictView,
  DeviceView,
  LicenseView,
  SyncApiHost,
  SyncLinkKind,
  SyncStatusView,
} from './sync-api-host'

export type ApiOk<T> = { ok: true; message?: string; data?: T }
export type ApiErr = { ok: false; message: string; data?: undefined }
export type ApiResult<T> = ApiOk<T> | ApiErr

const CMD_PREFIX = 'bz-sync:'

/** 动作名归一：`open-center` / `openCenter` 都认成 `openCenter` */
function toCamel(action: string): string {
  return String(action ?? '')
    .trim()
    .replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

function errMessage(e: unknown, translate?: TranslateFn): string {
  return e instanceof Error && e.message ? e.message : translate?.('api.err.failed') ?? '操作失败'
}

function asRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
}

export interface SyncApi {
  readonly version: string
  commands(): Array<{ id: string; name: string }>
  command(id: string): string | null
  manifest(): Record<string, unknown>
  invoke(action: string, payload?: unknown): Promise<ApiResult<unknown>>

  status(): Promise<ApiResult<SyncStatusView>>
  snapshot(): Promise<ApiResult<SyncSnap>>
  devices(): Promise<ApiResult<DeviceView[]>>
  unpairDevice(id: string): Promise<ApiResult<null>>
  conflicts(): Promise<ApiResult<ConflictView[]>>
  conflictDetail(id: string): Promise<ApiResult<ConflictDetailView | null>>
  resolveConflict(id: string, choice: 'local' | 'remote' | 'merge'): Promise<ApiResult<null>>

  syncNow(): Promise<ApiResult<null>>
  pause(): Promise<ApiResult<null>>
  resume(): Promise<ApiResult<null>>

  openCenter(page?: string): Promise<ApiResult<null>>
  openSettings(): Promise<ApiResult<null>>
  openConflicts(): Promise<ApiResult<null>>
  openVersions(path?: string): Promise<ApiResult<null>>
  openLedger(): Promise<ApiResult<null>>
  openPatrons(): Promise<ApiResult<null>>
  openChangelog(): Promise<ApiResult<null>>
  openSupport(): Promise<ApiResult<null>>
  openSettingsGroup?(groupId: string): Promise<ApiResult<null>>
  openLink(kind: SyncLinkKind): Promise<ApiResult<null>>
  links(): Record<SyncLinkKind, string>

  backupNow(): Promise<ApiResult<{ file: string; bytes: number }>>
  restoreBackup(file?: string): Promise<ApiResult<{ restored: number }>>
  exportDiagnostics(): Promise<ApiResult<{ path: string }>>
  changeDataRoot(root: string): Promise<ApiResult<{ root: string; moved: number }>>
  clearCache(): Promise<ApiResult<null>>

  licenseInfo(): Promise<ApiResult<LicenseView>>
  activate(code: string): Promise<ApiResult<{ tier: 'pro' | 'patron'; exp: number }>>
  deactivate(): Promise<ApiResult<null>>
  checkLicense(): Promise<ApiResult<{ status: string; checkedAt: number }>>
}

/** 包一层：同步 / 异步都收口成 ApiResult，异常不抛到调用方。 */
async function runWrap<T>(
  fn: () => Promise<T> | T,
  translate?: TranslateFn,
): Promise<ApiResult<T>> {
  try {
    const data = await fn()
    return { ok: true, data }
  } catch (e: unknown) {
    return { ok: false, message: errMessage(e, translate) }
  }
}

/**
 * 构造门面。host 由 main.ts 把引擎 / 存储 / 授权 / 界面适配进来；
 * 同一宿主重复构造不会重复绑定，只读引用 host。
 */
export function createSyncApi(host: SyncApiHost): SyncApi {
  const wrap = <T>(fn: () => Promise<T> | T): Promise<ApiResult<T>> => runWrap(fn, host.translate)
  const api = {
    version: host.version,

    commands: (): Array<{ id: string; name: string }> =>
      host.listCommands()
        .filter((c) => c.id.startsWith(CMD_PREFIX))
        .map((c) => ({ id: c.id, name: c.name })),

    command: (id: string): string | null => {
      const raw = text(id)
      if (!raw) return null
      const full = raw.startsWith(CMD_PREFIX) ? raw : `${CMD_PREFIX}${raw}`
      const exists = host.listCommands().some((c) => c.id === full)
      if (!exists) return null
      host.executeCommand(full)
      return full
    },

    manifest: (): Record<string, unknown> => host.manifest(),

    status: (): Promise<ApiResult<SyncStatusView>> => wrap(() => host.getStatus()),

    snapshot: (): Promise<ApiResult<SyncSnap>> =>
      wrap(async () => buildSyncSnap(await host.collectSnapshot())),

    devices: (): Promise<ApiResult<DeviceView[]>> => wrap(() => host.listDevices()),

    unpairDevice: (id: string): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.unpairDevice(text(id))
        return null
      }),

    conflicts: (): Promise<ApiResult<ConflictView[]>> => wrap(() => host.listConflicts()),

    conflictDetail: (id: string): Promise<ApiResult<ConflictDetailView | null>> =>
      wrap(() => host.conflictDetail(text(id))),

    resolveConflict: (id: string, choice: 'local' | 'remote' | 'merge'): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.resolveConflict(text(id), choice)
        return null
      }),

    syncNow: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.syncNow()
        return null
      }),

    pause: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.pause()
        return null
      }),

    resume: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.resume()
        return null
      }),

    openCenter: (page?: string): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.openCenter(page)
        return null
      }),

    openSettings: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.openSettings()
        return null
      }),

    openConflicts: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.openConflicts()
        return null
      }),

    openVersions: (path?: string): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.openVersions(typeof path === 'string' && path ? path : undefined)
        return null
      }),

    openLedger: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.openLedger()
        return null
      }),

    openPatrons: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.openPatrons()
        return null
      }),

    openChangelog: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.openChangelog()
        return null
      }),

    openSupport: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        if (host.openSupport) await host.openSupport()
        else await host.openCenter('support')
        return null
      }),

    openSettingsGroup: (groupId: string): Promise<ApiResult<null>> =>
      wrap(async () => {
        const g = text(groupId)
        if (host.openSettingsGroup && g) await host.openSettingsGroup(g)
        else await host.openCenter('settings')
        return null
      }),

    openLink: (kind: SyncLinkKind): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.openLink(kind)
        return null
      }),

    links: (): Record<SyncLinkKind, string> => host.links(),

    backupNow: (): Promise<ApiResult<{ file: string; bytes: number }>> => wrap(() => host.backupNow()),

    restoreBackup: (file?: string): Promise<ApiResult<{ restored: number }>> =>
      wrap(() => host.restoreBackup(typeof file === 'string' && file ? file : undefined)),

    exportDiagnostics: (): Promise<ApiResult<{ path: string }>> => wrap(() => host.exportDiagnostics()),

    changeDataRoot: (root: string): Promise<ApiResult<{ root: string; moved: number }>> =>
      wrap(() => host.changeDataRoot(text(root))),

    clearCache: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.clearCache()
        return null
      }),

    licenseInfo: (): Promise<ApiResult<LicenseView>> => wrap(() => host.licenseInfo()),

    activate: (code: string): Promise<ApiResult<{ tier: 'pro' | 'patron'; exp: number }>> =>
      wrap(() => host.activate(text(code))),

    deactivate: (): Promise<ApiResult<null>> =>
      wrap(async () => {
        await host.deactivate()
        return null
      }),

    checkLicense: (): Promise<ApiResult<{ status: string; checkedAt: number }>> =>
      wrap(() => host.checkLicense()),

    /**
     * 通用动作入口：按 action 调本门面任意方法。
     * - action 名：连字符（`open-center`）与驼峰（`openCenter`）都认；
     * - 参数：`payload.args` 数组，或常用命名参数（id / choice / path / kind …）；
     * - 特殊动作 `call`：`{ method, args }` 调任意方法。
     */
    invoke: async (action: string, payload?: unknown): Promise<ApiResult<unknown>> => {
      const p = asRecord(payload)
      const key = toCamel(action)
      const methodName = key === 'call' ? text(p.method) : key
      const self = api as unknown as Record<string, unknown>
      const fn = self[methodName]
      if (!methodName || methodName === 'invoke' || typeof fn !== 'function') {
        return {
          ok: false,
          message:
            host.translate?.('app.unsupportedAction', { action: text(action) }) ??
            `不支持的动作：${text(action)}`,
        }
      }

      let args: unknown[]
      switch (key) {
        case 'command':
          args = Array.isArray(p.args) ? p.args : [text(p.id)]
          break
        case 'unpairDevice':
          args = Array.isArray(p.args) ? p.args : [text(p.id ?? p.deviceId)]
          break
        case 'conflictDetail':
          args = Array.isArray(p.args) ? p.args : [text(p.id)]
          break
        case 'resolveConflict':
          args = Array.isArray(p.args) ? p.args : [text(p.id), p.choice]
          break
        case 'openVersions':
          args = Array.isArray(p.args) ? p.args : [p.path]
          break
        case 'openCenter':
          args = Array.isArray(p.args) ? p.args : typeof p.page === 'string' ? [p.page] : []
          break
        case 'openLink':
          args = Array.isArray(p.args) ? p.args : [p.kind]
          break
        case 'restoreBackup':
          args = Array.isArray(p.args) ? p.args : [p.file]
          break
        case 'changeDataRoot':
          args = Array.isArray(p.args) ? p.args : [text(p.root ?? p.path)]
          break
        case 'activate':
          args = Array.isArray(p.args) ? p.args : [text(p.code)]
          break
        case 'call':
          args = Array.isArray(p.args) ? p.args : []
          break
        default:
          if (Array.isArray(p.args)) args = p.args
          else if ('arg' in p) args = [p.arg]
          else args = Object.keys(p).length ? [p] : []
      }

      try {
        const value = await (fn as (...a: unknown[]) => unknown).apply(api, args)
        if (value && typeof value === 'object' && typeof (value as { ok?: unknown }).ok === 'boolean') {
          const r = value as { ok: boolean; message?: string; data?: unknown }
          if (r.ok) {
            return {
              ok: true,
              ...(r.message ? { message: r.message } : {}),
              ...(r.data !== undefined ? { data: r.data } : {}),
            }
          }
          return { ok: false, message: r.message ?? host.translate?.('api.err.failed') ?? '操作失败' }
        }
        return value === undefined ? { ok: true } : { ok: true, data: value }
      } catch (e: unknown) {
        return { ok: false, message: errMessage(e, host.translate) }
      }
    },
  }

  return api
}
