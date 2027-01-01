import { describe, expect, it } from 'vitest'

import {
  INSTALL_ID_STORAGE_KEY,
  STATE_FILE_OWN,
  normalizeInstallId,
  planStateLoad,
  readInstallId,
  sidecarStateFile,
} from '../src/core/device-install'
import { emptyState } from '../src/core/state'
import type { SyncState } from '../src/core/types'

function stateWith(deviceId: string, extra: Partial<SyncState> = {}): SyncState {
  return { ...emptyState(deviceId), ...extra }
}

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }
}

describe('device-install: 本机安装 id', () => {
  it('normalizeInstallId 只接受 8-32 位十六进制', () => {
    expect(normalizeInstallId('0123456789abcdef')).toBe('0123456789abcdef')
    expect(normalizeInstallId('  ABCDEF12  ')).toBe('abcdef12')
    expect(normalizeInstallId('short')).toBe('')
    expect(normalizeInstallId('../etc')).toBe('')
    expect(normalizeInstallId(undefined)).toBe('')
  })

  it('readInstallId 首次生成并写入 localStorage，之后复用同一个', () => {
    const storage = memoryStorage()
    const first = readInstallId(storage)
    expect(normalizeInstallId(first)).toBe(first)
    expect(storage.data.get(INSTALL_ID_STORAGE_KEY)).toBe(first)
    expect(readInstallId(storage)).toBe(first)
  })

  it('存储不可用时返回空串不抛错', () => {
    expect(readInstallId(null)).toBe('')
    expect(readInstallId({ getItem: () => { throw new Error('denied') }, setItem: () => undefined })).toBe('')
  })

  it('sidecarStateFile 按安装 id 生成独立文件名', () => {
    expect(sidecarStateFile('0123456789abcdef')).toBe('state.0123456789abcdef.json')
    expect(sidecarStateFile('bad')).toBe(STATE_FILE_OWN)
  })
})

describe('device-install: planStateLoad', () => {
  it('旧版 state.json（无 installId/platform）被本机接管并打标，仍写回 state.json', () => {
    const shared = stateWith('aaaabbbbccccdddd')
    const plan = planStateLoad({
      localInstallId: '1111222233334444',
      platform: 'desktop',
      ownFile: null,
      sharedFile: shared,
      newDeviceId: () => 'new-id',
    })
    expect(plan.file).toBe(STATE_FILE_OWN)
    expect(plan.state.deviceId).toBe('aaaabbbbccccdddd')
    expect(plan.state.installId).toBe('1111222233334444')
    expect(plan.state.platform).toBe('desktop')
    expect(plan.persist).toBe(true)
    expect(plan.rotated).toBe('')
    // 不改调用方传入的原对象
    expect(shared.installId).toBeUndefined()
  })

  it('已打标的本机 state.json 加载时不再重复写盘', () => {
    const shared = stateWith('aaaabbbbccccdddd', { installId: '1111222233334444', platform: 'desktop' })
    const plan = planStateLoad({
      localInstallId: '1111222233334444',
      platform: 'desktop',
      ownFile: null,
      sharedFile: shared,
      newDeviceId: () => 'new-id',
    })
    expect(plan.file).toBe(STATE_FILE_OWN)
    expect(plan.persist).toBe(false)
    expect(plan.rotated).toBe('')
    expect(plan.state.deviceId).toBe('aaaabbbbccccdddd')
  })

  it('整库拷贝到另一台设备（installId 不是本机）：换新 deviceId 并写专属 sidecar，不碰共享 state.json', () => {
    const shared = stateWith('desktop-id', { installId: 'deadbeefdeadbeef', platform: 'desktop', rev: 26 })
    const plan = planStateLoad({
      localInstallId: '9876543210abcdef',
      platform: 'mobile',
      ownFile: null,
      sharedFile: shared,
      newDeviceId: () => 'fresh-mobile-id',
    })
    expect(plan.rotated).toBe('foreign-install')
    expect(plan.persist).toBe(true)
    expect(plan.file).toBe('state.9876543210abcdef.json')
    expect(plan.file).not.toBe(STATE_FILE_OWN)
    expect(plan.state.deviceId).toBe('fresh-mobile-id')
    expect(plan.state.deviceId).not.toBe('desktop-id')
    expect(plan.state.installId).toBe('9876543210abcdef')
    expect(plan.state.platform).toBe('mobile')
    expect(plan.state.rev).toBe(0)
    expect(shared.deviceId).toBe('desktop-id')
  })

  it('本安装已有专属 sidecar：一直用 sidecar，共享 state.json 被更新也不影响', () => {
    const own = stateWith('fresh-mobile-id', { installId: '9876543210abcdef', platform: 'mobile' })
    const shared = stateWith('desktop-id', { installId: 'deadbeefdeadbeef', platform: 'desktop', rev: 99 })
    const plan = planStateLoad({
      localInstallId: '9876543210abcdef',
      platform: 'mobile',
      ownFile: own,
      sharedFile: shared,
      newDeviceId: () => 'should-not-use',
    })
    expect(plan.file).toBe('state.9876543210abcdef.json')
    expect(plan.state.deviceId).toBe('fresh-mobile-id')
    expect(plan.persist).toBe(false)
    expect(plan.rotated).toBe('')
  })

  it('共享状态只有旧 platform 字段且与本机不同：按外来拷贝换新身份', () => {
    const shared = stateWith('desktop-id', { platform: 'desktop' })
    const plan = planStateLoad({
      localInstallId: '9876543210abcdef',
      platform: 'mobile',
      ownFile: null,
      sharedFile: shared,
      newDeviceId: () => 'fresh-mobile-id',
    })
    expect(plan.rotated).toBe('foreign-platform')
    expect(plan.file).toBe('state.9876543210abcdef.json')
    expect(plan.state.deviceId).toBe('fresh-mobile-id')
  })

  it('没有可用存储（localInstallId 为空）时退回旧行为：直接用 state.json，不轮换', () => {
    const shared = stateWith('desktop-id', { installId: 'deadbeefdeadbeef', platform: 'desktop' })
    const plan = planStateLoad({
      localInstallId: '',
      platform: 'mobile',
      ownFile: null,
      sharedFile: shared,
      newDeviceId: () => 'should-not-use',
    })
    expect(plan.rotated).toBe('')
    expect(plan.file).toBe(STATE_FILE_OWN)
    expect(plan.state.deviceId).toBe('desktop-id')
  })

  it('全新库：生成空状态并用新 deviceId 写入 state.json', () => {
    const plan = planStateLoad({
      localInstallId: '1111222233334444',
      platform: 'desktop',
      ownFile: null,
      sharedFile: null,
      newDeviceId: () => 'brand-new-id',
    })
    expect(plan.file).toBe(STATE_FILE_OWN)
    expect(plan.state.deviceId).toBe('brand-new-id')
    expect(plan.state.installId).toBe('1111222233334444')
    expect(plan.state.platform).toBe('desktop')
    expect(plan.persist).toBe(true)
    expect(plan.rotated).toBe('')
  })
})
