import { describe, expect, it } from 'vitest'

import { licenseNoticeToAnnouncement } from '../src/data/announcement'
import type { LicenseNotice } from '../src/license/license-api'

const base: LicenseNotice = {
  id: 'n1',
  severity: 'warning',
  title: '升级提示',
  body: '请到下载页更新',
  actionLabel: '去下载',
  actionUrl: 'https://example.com/rel',
  dismissible: true,
  once: false,
  priority: 5,
}

describe('服务端公告转换', () => {
  it('正文文本块 + 动作链接块', () => {
    const ann = licenseNoticeToAnnouncement(base)
    expect(ann.id).toBe('n1')
    expect(ann.title?.zh).toBe('升级提示')
    expect(ann.blocks).toHaveLength(2)
    expect(ann.blocks[0]).toEqual({ type: 'text', text: { zh: '请到下载页更新', en: '请到下载页更新' } })
    expect(ann.blocks[1]).toEqual({ type: 'link', text: { zh: '去下载', en: '去下载' }, href: 'https://example.com/rel' })
    expect(ann.severity).toBe('warning')
    expect(ann.dismissible).toBe(true)
    expect(ann.once).toBe(false)
    expect(ann.priority).toBe(5)
  })

  it('缺省标题 / 动作标签走 fallback', () => {
    const ann = licenseNoticeToAnnouncement(
      { ...base, title: '', actionLabel: '', actionUrl: '' },
      { title: 'bz sync', actionLabel: '查看' },
    )
    expect(ann.title?.zh).toBe('bz sync')
    expect(ann.blocks).toHaveLength(1)
  })

  it('动作地址白名单外的丢弃', () => {
    const ann = licenseNoticeToAnnouncement({ ...base, actionUrl: 'javascript:alert(1)' })
    expect(ann.blocks).toHaveLength(1)
    const qq = licenseNoticeToAnnouncement({ ...base, actionUrl: 'qq-group:269453823' })
    expect(qq.blocks[1]?.type).toBe('link')
  })

  it('severity 缺省 info', () => {
    const ann = licenseNoticeToAnnouncement({ ...base, severity: 'info' })
    expect(ann.severity).toBe('info')
    expect(licenseNoticeToAnnouncement({ ...base, severity: 'weird' } as unknown as LicenseNotice).severity).toBe('info')
  })
})
