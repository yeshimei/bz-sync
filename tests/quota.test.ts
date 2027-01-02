import { describe, expect, it } from 'vitest'

import { canAddPairedDevice, canAddStorage, quotaFor } from '../src/license/quota'

const settings = {
  versionRetentionDays: 30,
  trashRetentionDays: 30,
  backupKeep: 20,
  backupAuto: true,
}

describe('配额折算 quotaFor', () => {
  it('基础版：3 台设备 / 历史 7 天 / 回收站 7 天 / 1 个直连存储 / 备份 3 份 / 不自动备份', () => {
    const q = quotaFor(false, settings)
    expect(q.paid).toBe(false)
    expect(q.pairedDevices).toBe(3)
    expect(q.historyDays).toBe(7)
    expect(q.trashDays).toBe(7)
    expect(q.storageMax).toBe(1)
    expect(q.backupKeep).toBe(3)
    expect(q.autoBackup).toBe(false)
  })

  it('基础版即便设置里写 365 天 / 20 份 / 自动备份开，也按上限收紧', () => {
    const q = quotaFor(false, { versionRetentionDays: 365, trashRetentionDays: 90, backupKeep: 20, backupAuto: true })
    expect(q.historyDays).toBe(7)
    expect(q.trashDays).toBe(7)
    expect(q.backupKeep).toBe(3)
    expect(q.autoBackup).toBe(false)
  })

  it('基础版设置更短的天数 / 份数时尊重更短者，但 0=不限也不能越过上限', () => {
    const q = quotaFor(false, { versionRetentionDays: 3, trashRetentionDays: 0, backupKeep: 1, backupAuto: false })
    expect(q.historyDays).toBe(3)
    expect(q.trashDays).toBe(7)
    expect(q.backupKeep).toBe(1)
  })

  it('高级版：设备 / 历史 / 回收站 / 存储不限，备份按设置（封顶 20），自动备份按设置', () => {
    const q = quotaFor(true, settings)
    expect(q.paid).toBe(true)
    expect(q.pairedDevices).toBeNull()
    expect(q.historyDays).toBe(0)
    expect(q.trashDays).toBe(0)
    expect(q.storageMax).toBeNull()
    expect(q.backupKeep).toBe(20)
    expect(q.autoBackup).toBe(true)

    const capped = quotaFor(true, { ...settings, backupKeep: 50 })
    expect(capped.backupKeep).toBe(20)
    const off = quotaFor(true, { ...settings, backupAuto: false })
    expect(off.autoBackup).toBe(false)
  })
})

describe('设备与存储个数闸门', () => {
  it('基础版第 4 台拒绝；已在列表里的设备重配不受限', () => {
    expect(canAddPairedDevice(false, ['a', 'b'], 'c')).toBe(true)
    expect(canAddPairedDevice(false, ['a', 'b', 'c'], 'd')).toBe(false)
    expect(canAddPairedDevice(false, ['a', 'b', 'c'], 'b')).toBe(true)
  })

  it('高级版设备数不限', () => {
    expect(canAddPairedDevice(true, ['a', 'b', 'c', 'd'], 'e')).toBe(true)
  })

  it('基础版第 2 个直连存储拒绝；编辑已有存储不受限', () => {
    expect(canAddStorage(false, [], undefined)).toBe(true)
    expect(canAddStorage(false, ['s1'], undefined)).toBe(false)
    expect(canAddStorage(false, ['s1'], 's1')).toBe(true)
  })

  it('高级版直连存储不限', () => {
    expect(canAddStorage(true, ['s1', 's2'], undefined)).toBe(true)
  })
})
