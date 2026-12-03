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
})
