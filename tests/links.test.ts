import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  LICENSE_URL,
  MARKET_QUERY,
  QQ_GROUP_NUMBER,
  RELEASE_URL,
  REPO_URL,
  formatRewardDate,
  openExternalUrl,
  purchaseUrl,
  qqGroupUrl,
  videoTutorialUrl,
} from '../src/data/links'

describe('外链常量', () => {
  it('仓库 / Release / 市场搜索词指向 bz-sync', () => {
    expect(REPO_URL).toBe('https://github.com/yeshimei/bz-sync')
    expect(RELEASE_URL).toBe('https://github.com/yeshimei/bz-sync/releases/latest')
    expect(LICENSE_URL).toBe('https://github.com/yeshimei/bz-sync/blob/main/LICENSE')
    expect(MARKET_QUERY).toBe('bz sync')
    expect(QQ_GROUP_NUMBER).toBe('1130883117')
    expect(qqGroupUrl()).toContain(QQ_GROUP_NUMBER)
  })

  it('购买链接按语言分流', () => {
    expect(purchaseUrl(true)).toBe('https://wzyp.cn/shop/IFCEI5I3')
    expect(purchaseUrl(false)).toBe('https://www.creem.io/stores/baizai')
  })

  it('暂无教程：任何语言都返回空串', () => {
    expect(videoTutorialUrl(true)).toBe('')
    expect(videoTutorialUrl(false)).toBe('')
  })

  it('日期点分写法；解析不了原样返回', () => {
    expect(formatRewardDate('2026-11-10')).toBe('2026.11.10')
    expect(formatRewardDate('bad')).toBe('bad')
    expect(formatRewardDate('')).toBe('')
  })
})

describe('openExternalUrl', () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).open
  })

  it('空地址不打开', () => {
    const open = vi.fn()
    ;(window as unknown as Record<string, unknown>).open = open
    openExternalUrl('')
    expect(open).not.toHaveBeenCalled()
  })

  it('交 window.open 打开合法地址', () => {
    const open = vi.fn()
    ;(window as unknown as Record<string, unknown>).open = open
    openExternalUrl('https://example.com/x')
    expect(open).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer')
  })
})
