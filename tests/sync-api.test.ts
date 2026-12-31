import { describe, expect, it } from 'vitest'

import { createSyncApi } from '../src/api/sync-api'
import type { SyncApiHost } from '../src/api/sync-api-host'

function makeHost() {
  const calls: string[] = []
  const host: SyncApiHost = {
    version: '0.1.0',
    manifest: () => ({ id: 'bz-sync', name: 'bz sync', version: '0.1.0' }),
    listCommands: () => [
      { id: 'bz-sync:open-center', name: '打开同步中心' },
      { id: 'bz-sync:sync-now', name: '立即同步' },
      { id: 'other:cmd', name: '别的插件命令' },
    ],
    executeCommand: (id) => {
      calls.push(`exec:${id}`)
      return true
    },
    getStatus: async () => ({
      role: 'host',
      online: true,
      lastSyncAt: 123,
      syncing: false,
      pendingConflicts: 1,
      paused: false,
    }),
    collectSnapshot: async () => ({
      status: 'ok',
      paused: false,
      syncing: false,
      online: true,
      lastSyncAt: 123,
      devices: { total: 2, online: 1 },
      conflicts: 1,
      recent: [{ at: 100, ok: true, files: 3, bytes: 9 }],
      storage: { bytes: 100, versions: 4, backups: 1 },
      license: { tier: 'free', status: 'free' },
    }),
    listDevices: async () => [
      { id: 'd1', name: '我的手机', online: true, lastSeenAt: 100, transport: 'ws', platform: 'mobile' },
    ],
    unpairDevice: async (id) => { calls.push(`unpair:${id}`) },
    listConflicts: async () => [{ id: 'c1', path: 'notes/a.md', kind: 'file', createdAt: 100 }],
    conflictDetail: async (id) => ({
      id,
      kind: 'file',
      path: 'notes/a.md',
      reason: 'both-modified',
      createdAt: 100,
      peerId: 'd1',
      peerName: '我的手机',
    }),
    resolveConflict: async (id, choice) => { calls.push(`resolve:${id}:${choice}`) },
    syncNow: async () => { calls.push('syncNow') },
    pause: async () => { calls.push('pause') },
    resume: async () => { calls.push('resume') },
    openCenter: async () => { calls.push('openCenter') },
    openSettings: async () => { calls.push('openSettings') },
    openConflicts: async () => { calls.push('openConflicts') },
    openVersions: async (path) => { calls.push(`openVersions:${path ?? ''}`) },
    openLedger: async () => { calls.push('openLedger') },
    openPatrons: async () => { calls.push('openPatrons') },
    openChangelog: async () => { calls.push('openChangelog') },
    openLink: async (kind) => { calls.push(`link:${kind}`) },
    links: () => ({
      github: 'https://github.com/yeshimei/bz-sync',
      tutorial: '',
      changelog: '',
      support: 'https://wzyp.cn/shop/IFCEI5I3',
      qq: '1130883117',
    }),
    backupNow: async () => ({ file: 'bz-sync-20260101.zip', bytes: 2048 }),
    restoreBackup: async (file) => ({ restored: 2, ...(file ? { file } : {}) }),
    exportDiagnostics: async () => ({ path: 'diagnostics/bz-sync-diagnostics-1.md' }),
    changeDataRoot: async (root) => ({ root, moved: 3 }),
    clearCache: async () => { calls.push('clearCache') },
    licenseInfo: async () => ({ tier: 'free', status: 'free', exp: 0, patron: false }),
    activate: async (code) => ({ tier: 'pro', exp: 0, ...(code ? { code } : {}) }),
    deactivate: async () => { calls.push('deactivate') },
    checkLicense: async () => ({ status: 'free', checkedAt: 1 }),
  }
  return { host, calls }
}

describe('syncApi 门面基础面', () => {
  it('version / manifest / commands / command 前缀补全', () => {
    const { host } = makeHost()
    const api = createSyncApi(host)
    expect(api.version).toBe('0.1.0')
    expect(api.manifest()).toMatchObject({ id: 'bz-sync' })
    expect(api.commands().map((c) => c.id)).toEqual(['bz-sync:open-center', 'bz-sync:sync-now'])

    expect(api.command('open-center')).toBe('bz-sync:open-center')
    expect(api.command('bz-sync:sync-now')).toBe('bz-sync:sync-now')
    expect(api.command('nope')).toBeNull()
    expect(api.command('')).toBeNull()
  })

  it('links 原样返回五类外链', () => {
    const { host } = makeHost()
    const api = createSyncApi(host)
    expect(api.links().github).toBe('https://github.com/yeshimei/bz-sync')
    expect(api.links().qq).toBe('1130883117')
  })
})

describe('syncApi 状态与数据接口', () => {
  it('status / snapshot / devices / conflicts 透传并包成 ok', async () => {
    const { host } = makeHost()
    const api = createSyncApi(host)

    const status = await api.status()
    expect(status.ok).toBe(true)
    expect(status.data).toMatchObject({ role: 'host', pendingConflicts: 1 })

    const snap = await api.snapshot()
    expect(snap.ok).toBe(true)
    expect(snap.data?.devices).toEqual({ total: 2, online: 1 })
    expect(snap.data?.conflicts).toEqual({ count: 1 })

    const devices = await api.devices()
    expect(devices.ok).toBe(true)
    expect(devices.data?.[0]?.id).toBe('d1')

    const conflicts = await api.conflicts()
    expect(conflicts.ok).toBe(true)
    expect(conflicts.data?.[0]?.id).toBe('c1')

    const detail = await api.conflictDetail('c1')
    expect(detail.ok).toBe(true)
    expect(detail.data?.peerId).toBe('d1')
  })

  it('设备解绑 / 冲突解决带参数透传', async () => {
    const { host, calls } = makeHost()
    const api = createSyncApi(host)
    await api.unpairDevice('d1')
    await api.resolveConflict('c1', 'local')
    expect(calls).toContain('unpair:d1')
    expect(calls).toContain('resolve:c1:local')
  })
})

describe('syncApi 动作与维护 / 授权接口', () => {
  it('同步 / 界面入口 / 维护 / 授权各方法都收口成 ok', async () => {
    const { host, calls } = makeHost()
    const api = createSyncApi(host)

    expect((await api.syncNow()).ok).toBe(true)
    expect((await api.pause()).ok).toBe(true)
    expect((await api.resume()).ok).toBe(true)
    expect((await api.openCenter()).ok).toBe(true)
    expect((await api.openSettings()).ok).toBe(true)
    expect((await api.openConflicts()).ok).toBe(true)
    expect((await api.openLedger()).ok).toBe(true)
    expect((await api.openPatrons()).ok).toBe(true)
    expect((await api.openChangelog()).ok).toBe(true)
    expect((await api.openLink('github')).ok).toBe(true)

    const backup = await api.backupNow()
    expect(backup.ok).toBe(true)
    expect(backup.data?.bytes).toBe(2048)
    expect((await api.restoreBackup('x.zip')).ok).toBe(true)
    expect((await api.exportDiagnostics()).ok).toBe(true)
    const root = await api.changeDataRoot('notes/.sync')
    expect(root.ok).toBe(true)
    expect(root.data?.moved).toBe(3)
    expect((await api.clearCache()).ok).toBe(true)

    expect((await api.licenseInfo()).ok).toBe(true)
    const activate = await api.activate('BZS2.fake')
    expect(activate.ok).toBe(true)
    expect(activate.data?.tier).toBe('pro')
    expect((await api.deactivate()).ok).toBe(true)
    expect((await api.checkLicense()).ok).toBe(true)

    expect(calls).toContain('syncNow')
    expect(calls).toContain('link:github')
    expect(calls).toContain('deactivate')
  })
})

describe('syncApi.invoke 别名与参数写法', () => {
  it('连字符 / 驼峰动作名都认', async () => {
    const { host, calls } = makeHost()
    const api = createSyncApi(host)
    await api.invoke('open-center')
    await api.invoke('openCenter')
    expect(calls.filter((c) => c === 'openCenter')).toHaveLength(2)
  })

  it('args 数组与命名参数都支持', async () => {
    const { host, calls } = makeHost()
    const api = createSyncApi(host)

    await api.invoke('unpair-device', { args: ['d1'] })
    await api.invoke('unpairDevice', { id: 'd2' })
    expect(calls).toContain('unpair:d1')
    expect(calls).toContain('unpair:d2')

    await api.invoke('resolve-conflict', { id: 'c1', choice: 'remote' })
    expect(calls).toContain('resolve:c1:remote')

    await api.invoke('open-versions', { path: 'notes/a.md' })
    expect(calls).toContain('openVersions:notes/a.md')

    await api.invoke('open-link', { kind: 'qq' })
    expect(calls).toContain('link:qq')

    await api.invoke('restore-backup', { file: 'old.zip' })
    await api.invoke('change-data-root', { root: 'data/sync' })
    await api.invoke('activate', { code: 'BZS2.fake' })
  })

  it('call 动作走 method + args；未知动作返回 ok:false 不抛错', async () => {
    const { host, calls } = makeHost()
    const api = createSyncApi(host)

    const called = await api.invoke('call', { method: 'syncNow', args: [] })
    expect(called.ok).toBe(true)
    expect(calls).toContain('syncNow')

    const unknown = await api.invoke('fly-to-moon')
    expect(unknown.ok).toBe(false)
    expect(unknown.message).toContain('fly-to-moon')

    const badCall = await api.invoke('call', { method: 'noSuchMethod' })
    expect(badCall.ok).toBe(false)
  })
})

describe('syncApi 错误路径', () => {
  it('宿主抛异常一律转成 ok:false，不抛出', async () => {
    const broken: SyncApiHost = {
      ...makeHost().host,
      syncNow: async () => {
        throw new Error('boom')
      },
      licenseInfo: () => {
        throw new Error('license-broken')
      },
    }
    const api = createSyncApi(broken)
    const sync = await api.syncNow()
    expect(sync.ok).toBe(false)
    expect(sync.message).toBe('boom')
    const license = await api.licenseInfo()
    expect(license.ok).toBe(false)
    expect(license.message).toBe('license-broken')
  })

  it('invoke 里宿主方法抛异常也收口', async () => {
    const broken: SyncApiHost = {
      ...makeHost().host,
      syncNow: async () => {
        throw new Error('sync-failed')
      },
    }
    const api = createSyncApi(broken)
    const result = await api.invoke('sync-now')
    expect(result.ok).toBe(false)
    expect(result.message).toBe('sync-failed')
  })
})
