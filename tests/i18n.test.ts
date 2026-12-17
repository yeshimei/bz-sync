import { describe, expect, it } from 'vitest'

import { en, zh } from '../src/i18n/strings'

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

  it('WebSocket 文案改成「同步时优先」并说明当轮回退，不再声称保持一条连接', () => {
    expect(`${zh['settings.server.ws']} ${zh['settings.server.wsDesc']}`).not.toMatch(/保持一条连接|长连接/)
    expect(zh['settings.server.ws']).toContain('优先使用 WebSocket')
    expect(zh['settings.server.wsDesc']).toContain('HTTP')
    expect(`${en['settings.server.ws']} ${en['settings.server.wsDesc']}`).not.toMatch(/keep one connection|long-lived/i)
    expect(en['settings.server.ws']).toContain('Prefer WebSocket')
    expect(en['settings.server.wsDesc']).toContain('HTTP')
  })
})
