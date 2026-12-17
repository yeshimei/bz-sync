import { describe, expect, it } from 'vitest'

import { en, zh } from '../src/i18n/strings'
import { deleteBatchNoticeKey } from '../src/ui/common'

describe('i18n packs', () => {
  it('中英两份键集合完全一致', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('没有空文案', () => {
    for (const [key, value] of Object.entries(zh)) expect(value.trim(), `zh:${key}`).not.toBe('')
    for (const [key, value] of Object.entries(en)) expect(value.trim(), `en:${key}`).not.toBe('')
  })

  it('占位符两边一致', () => {
    const varsOf = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort()
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(varsOf(en[key]), key).toEqual(varsOf(zh[key]))
    }
  })

  it('S6 待确认删除卡片/本机询问与按钮在两种语言都有独立文案', () => {
    expect(zh['center.deleteBatch.remote']).toBe('来自 {name} 的 {n} 个删除（占库 {p}%）')
    expect(en['center.deleteBatch.remote']).toBe('{n} deletions from {name} ({p}% of library)')
    expect(zh['center.deleteBatch.local']).toBe('本机少了 {n} 个文件，是否删除并同步？')
    expect(en['center.deleteBatch.local']).toBe('{n} local files are missing. Delete and sync them?')
    expect(zh['center.deleteBatch.view']).toBe('查看清单')
    expect(en['center.deleteBatch.view']).toBe('View list')
    expect(zh['center.deleteBatch.keepLocal']).toBe('保留本地')
    expect(en['center.deleteBatch.keepLocal']).toBe('Keep local')
    expect(zh['center.deleteBatch.confirm']).toBe('确认删除')
    expect(en['center.deleteBatch.confirm']).toBe('Confirm delete')
    expect(zh['center.deleteBatch.keep']).toBe('保留')
    expect(en['center.deleteBatch.keep']).toBe('Keep')
    expect(zh['center.deleteBatch.deleteSync']).toBe('删除并同步')
    expect(en['center.deleteBatch.deleteSync']).toBe('Delete & sync')
  })

  it('S7 发现一键配对的等待/拒绝/超时/确认弹层/按钮中英同键且含关键占位符', () => {
    expect(zh['lanPair.targetTitle']).toContain('{name}')
    expect(en['lanPair.targetTitle']).toContain('{name}')
    expect(zh['lanPair.requestTitle']).toContain('{name}')
    expect(en['lanPair.requestTitle']).toContain('{name}')
    expect(zh['lanPair.status.waiting']).toContain('等待')
    expect(en['lanPair.status.waiting']).toContain('Waiting')
    expect(zh['lanPair.status.allowed']).toContain('允许')
    expect(en['lanPair.status.allowed']).toContain('Allowed')
    expect(zh['lanPair.error.rejected']).toBe('对方已拒绝配对')
    expect(en['lanPair.error.rejected']).toBe('Pairing was rejected')
    expect(zh['lanPair.error.timeout']).toBe('等待对方确认超时')
    expect(en['lanPair.error.timeout']).toBe('Timed out waiting for confirmation')
    expect(zh['lanPair.allow']).toBe('允许')
    expect(en['lanPair.allow']).toBe('Allow')
    expect(zh['lanPair.reject']).toBe('拒绝')
    expect(en['lanPair.reject']).toBe('Reject')
    expect(zh['settings.discovered.empty']).toContain('未发现附近设备')
    expect(en['settings.discovered.empty']).toContain('No nearby devices')
  })

  it('WebSocket 文案改成「同步时优先」并说明当轮回退，不再声称保持一条连接', () => {
    expect(`${zh['settings.server.ws']} ${zh['settings.server.wsDesc']}`).not.toMatch(/保持一条连接|长连接/)
    expect(zh['settings.server.ws']).toContain('优先使用 WebSocket')
    expect(zh['settings.server.wsDesc']).toContain('HTTP')
    expect(`${en['settings.server.ws']} ${en['settings.server.wsDesc']}`).not.toMatch(/keep one connection|long-lived/i)
    expect(en['settings.server.ws']).toContain('Prefer WebSocket')
    expect(en['settings.server.wsDesc']).toContain('HTTP')
  })

  it('S8 恢复中心/来源/预览/保留策略/占用中英同键且有占位符', () => {
    expect(zh['versions.centerTitle']).toBe('恢复中心')
    expect(en['versions.centerTitle']).toBe('Restore center')
    expect(zh['versions.peer.from']).toContain('{name}')
    expect(en['versions.peer.from']).toContain('{name}')
    expect(zh['versions.usage']).toContain('{count}')
    expect(en['versions.usage']).toContain('{bytes}')
    expect(zh['versions.confirmBatch']).toContain('{n}')
    expect(en['versions.confirmBatch']).toContain('{n}')
    expect(zh['versions.batchResult']).toContain('{ok}')
    expect(en['versions.batchResult']).toContain('{fail}')
    expect(zh['versions.preview.truncated']).toContain('4KB')
    expect(en['versions.preview.truncated']).toContain('200 lines')
    expect(zh['settings.retention.name']).toBe('版本保留天数')
    expect(en['settings.retention.name']).toBe('Version retention (days)')
    expect(zh['settings.maint.restoreCenter']).toBe('恢复中心')
    expect(en['settings.maint.restoreCenter']).toBe('Restore center')
    expect(zh['center.restoreCenter']).toBe('恢复中心')
    expect(en['center.restoreCenter']).toBe('Restore center')
  })

  it('S6 review R3/R9/Q4 删除批次 stale/gone/working/failed/pending 中英同键', () => {
    expect(zh['center.deleteBatch.stale']).toContain('已失效')
    expect(en['center.deleteBatch.stale']).toContain('stale')
    expect(zh['center.deleteBatch.gone']).toContain('不存在')
    expect(en['center.deleteBatch.gone']).toContain('no longer exists')
    expect(zh['center.deleteBatch.working']).toBe('处理中…')
    expect(en['center.deleteBatch.working']).toBe('Working…')
    expect(zh['center.deleteBatch.failed']).toContain('{e}')
    expect(en['center.deleteBatch.failed']).toContain('{e}')
    expect(zh['center.deleteBatch.pending']).toContain('未执行')
    expect(en['center.deleteBatch.pending']).toContain('Not executed')
    expect(zh['center.deleteBatch.pending']).toContain('批次仍在')
    expect(en['center.deleteBatch.pending']).toContain('still pending')
    expect(deleteBatchNoticeKey(true)).toBe('center.deleteBatch.pending')
    expect(deleteBatchNoticeKey(false)).toBe('center.deleteBatch.stale')
  })

  it('S7 review H2/M2 修订：目标屏幕确认码输入/安全披露/需要确认码中英同键', () => {
    expect(zh['lanPair.targetDesc']).toContain('对方设备本机生成')
    expect(en['lanPair.targetDesc']).toContain('generated on that device')
    expect(zh['lanPair.codePrompt']).toContain('确认码')
    expect(en['lanPair.codePrompt']).toContain('confirmation code')
    expect(zh['lanPair.codeSubmit']).toBe('提交确认码')
    expect(en['lanPair.codeSubmit']).toBe('Submit code')
    expect(zh['lanPair.codeInvalid']).toContain('6 位')
    expect(en['lanPair.codeInvalid']).toContain('6-digit')
    expect(zh['lanPair.securityHint']).toContain('未鉴权 UDP')
    expect(en['lanPair.securityHint']).toContain('unauthenticated UDP')
    expect(zh['lanPair.securityHint']).toContain('二维码')
    expect(en['lanPair.securityHint']).toContain('QR')
    expect(zh['lanPair.requestDesc']).toContain('本机生成')
    expect(en['lanPair.requestDesc']).toContain('generated on this device')
    expect(zh['lanPair.error.codeRequired']).toContain('确认码')
    expect(en['lanPair.error.codeRequired']).toContain('confirmation code')
  })
})
