import { describe, expect, it } from 'vitest'

import { buildSyncSnap, type SnapshotSource } from '../src/api/snapshot'

const base: SnapshotSource = {
  status: 'ok',
  paused: false,
  syncing: false,
  online: true,
  lastSyncAt: 1_000,
  devices: { total: 3, online: 2 },
  conflicts: 2,
  progress: { done: 4, total: 10 },
  recent: [
    { at: 300, ok: true, files: 1, bytes: 10 },
    { at: 200, ok: false, files: 0, bytes: 0 },
    { at: 100, ok: true, files: 5, bytes: 30 },
  ],
  storage: { bytes: 4096, versions: 12, backups: 2 },
  license: { tier: 'pro', status: 'pro' },
}

describe('buildSyncSnap 口径', () => {
  it('正常快照：状态 / 计数 / 进度原样收口，最近记录倒序取前 5', () => {
    const recent = Array.from({ length: 7 }, (_, i) => ({ at: i * 100, ok: true, files: i }))
    const snap = buildSyncSnap({ ...base, recent }, 1_500)
    expect(snap.status).toBe('ok')
    expect(snap.loadedAt).toBe(1_500)
    expect(snap.paused).toBe(false)
    expect(snap.syncing).toBe(false)
    expect(snap.online).toBe(true)
    expect(snap.lastSyncAt).toBe(1_000)
    expect(snap.devices).toEqual({ total: 3, online: 2 })
    expect(snap.conflicts).toEqual({ count: 2 })
    expect(snap.progress).toEqual({ done: 4, total: 10 })
    expect(snap.recent).toHaveLength(5)
    expect(snap.recent[0]?.at).toBe(600)
    expect(snap.storage).toEqual({ bytes: 4096, versions: 12, backups: 2 })
    expect(snap.license).toEqual({ tier: 'pro', status: 'pro' })
  })

  it('empty / missing / error 状态透传，message 保留', () => {
    expect(buildSyncSnap({ ...base, status: 'empty' }, 1).status).toBe('empty')
    expect(buildSyncSnap({ ...base, status: 'missing' }, 1).status).toBe('missing')
    const err = buildSyncSnap({ ...base, status: 'error', message: 'read-failed' }, 1)
    expect(err.status).toBe('error')
    expect(err.message).toBe('read-failed')
  })

  it('空来源 / 坏对象回退 error 快照，不抛错', () => {
    const none = buildSyncSnap(null, 1)
    expect(none.status).toBe('error')
    expect(none.devices).toEqual({ total: 0, online: 0 })
    expect(buildSyncSnap(undefined, 1).status).toBe('error')
  })

  it('在线数不超过总数；坏数字夹紧；总数 0 时不带 progress', () => {
    const snap = buildSyncSnap({
      ...base,
      devices: { total: 1, online: 9 },
      progress: { done: 99, total: 0 },
      recent: [{ at: -5, ok: true, files: 2 }],
    }, 1)
    expect(snap.devices.online).toBe(1)
    expect(snap.progress).toBeUndefined()
    expect(snap.recent).toHaveLength(0)
  })

  it('脱敏：快照里不夹带设备名 / 文件路径 / 激活码', () => {
    const snap = buildSyncSnap({
      ...base,
      recent: [{ at: 1, ok: true, files: 3, bytes: 10, path: 'notes/secret.md', code: 'BZS2.secret' } as never],
    }, 1)
    const raw = JSON.stringify(snap)
    expect(raw).not.toContain('secret.md')
    expect(raw).not.toContain('BZS2')
    expect('names' in snap.devices).toBe(false)
    const first = snap.recent[0]
    expect(first && 'path' in first).toBe(false)
    expect(first && 'code' in first).toBe(false)
  })

  it('license 档位非法值回退 free', () => {
    const snap = buildSyncSnap({ ...base, license: { tier: 'lifetime' as never, status: 'x' } }, 1)
    expect(snap.license.tier).toBe('free')
    expect(snap.license.status).toBe('x')
  })
})
