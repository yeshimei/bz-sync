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

  it('WebSocket 文案改成「同步时优先」并说明当轮回退，不再声称保持一条连接', () => {
    expect(`${zh['settings.server.ws']} ${zh['settings.server.wsDesc']}`).not.toMatch(/保持一条连接|长连接/)
    expect(zh['settings.server.ws']).toContain('优先使用 WebSocket')
    expect(zh['settings.server.wsDesc']).toContain('HTTP')
    expect(`${en['settings.server.ws']} ${en['settings.server.wsDesc']}`).not.toMatch(/keep one connection|long-lived/i)
    expect(en['settings.server.ws']).toContain('Prefer WebSocket')
    expect(en['settings.server.wsDesc']).toContain('HTTP')
  })
})
