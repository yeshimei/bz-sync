import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  _resetUpdateForTests,
  checkLatestVersionNow,
  compareVersions,
  dismissUpdate,
  ensureLatestVersion,
  fetchLatestVersion,
  hasUpdate,
  shouldCheck,
  shouldNotify,
  setUpdateBackend,
  setUpdateHttp,
  updateState,
  isValidVersion,
  versionFromRelease,
  type UpdateBackend,
} from '../src/license/plugin-update'

class MemoryBackend implements UpdateBackend {
  data: Record<string, unknown> = {}
  read(): unknown {
    return this.data
  }
  write(patch: Record<string, unknown>): void {
    Object.assign(this.data, patch)
  }
}

const NOW = 1_700_000_000_000

afterEach(() => _resetUpdateForTests())

describe('版本号解析与比较', () => {
  it('versionFromRelease 取 tag_name，去掉前导 v', () => {
    expect(versionFromRelease({ tag_name: 'v1.44.12' })).toBe('1.44.12')
    expect(versionFromRelease({ tag_name: '1.0.0' })).toBe('1.0.0')
    expect(versionFromRelease({})).toBeNull()
    expect(versionFromRelease({ tag_name: 'abc' })).toBeNull()
    expect(versionFromRelease(null)).toBeNull()
  })

  it('compareVersions 按数字段比较', () => {
    expect(compareVersions('1.44.12', '1.44.9')).toBe(1)
    expect(compareVersions('1.2.0', '1.10.0')).toBe(-1)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
  })

  it('hasUpdate / isValidVersion 非法版本不算更新', () => {
    expect(hasUpdate('0.1.0', '0.2.0')).toBe(true)
    expect(hasUpdate('0.2.0', '0.1.0')).toBe(false)
    expect(hasUpdate('bad', '0.2.0')).toBe(false)
    expect(isValidVersion('1.2.3')).toBe(true)
    expect(isValidVersion('v1.2')).toBe(false)
  })
})

describe('检查节奏与通知', () => {
  it('24h 内不重复检查；到点才查', () => {
    const state = { checkedAt: NOW, latest: '', notified: '' }
    expect(shouldCheck(state, NOW + 1000)).toBe(false)
    expect(shouldCheck(state, NOW + 25 * 3600 * 1000)).toBe(true)
    expect(shouldCheck({ checkedAt: 0, latest: '', notified: '' }, NOW)).toBe(true)
  })

  it('有更新且没通知过才弹；通知过不再弹', () => {
    const state = { checkedAt: NOW, latest: '0.2.0', notified: '' }
    expect(shouldNotify(state, '0.1.0', '0.2.0')).toBe(true)
    expect(shouldNotify({ ...state, notified: '0.2.0' }, '0.1.0', '0.2.0')).toBe(false)
    expect(shouldNotify(state, '0.2.0', '0.2.0')).toBe(false)
  })
})

describe('三路拉取', () => {
  it('拉到最新版本号并落盘', async () => {
    const backend = new MemoryBackend()
    setUpdateBackend(backend)
    setUpdateHttp(async () => JSON.stringify({ tag_name: 'v0.2.0' }))
    const latest = await ensureLatestVersion('0.1.0', NOW)
    expect(latest).toBe('0.2.0')
    expect(updateState().latest).toBe('0.2.0')
  })

  it('首源失败二源兜底', async () => {
    const http = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(JSON.stringify({ tag_name: '0.3.0' }))
    setUpdateHttp(http)
    expect(await fetchLatestVersion()).toBe('0.3.0')
  })

  it('全失败保留上一次记录', async () => {
    const backend = new MemoryBackend()
    backend.data.updateState = { checkedAt: NOW, latest: '0.1.0', notified: '' }
    setUpdateBackend(backend)
    setUpdateHttp(async () => null)
    expect(await ensureLatestVersion('0.1.0', NOW + 1000)).toBe('0.1.0')
  })

  it('dismissUpdate 记下已通知版本', async () => {
    const backend = new MemoryBackend()
    setUpdateBackend(backend)
    setUpdateHttp(async () => JSON.stringify({ tag_name: '0.2.0' }))
    await checkLatestVersionNow('0.1.0', NOW)
    dismissUpdate('0.2.0')
    expect(updateState().notified).toBe('0.2.0')
  })
})
