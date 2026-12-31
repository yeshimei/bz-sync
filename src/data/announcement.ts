/* ============================================================
 * 服务端公告 → 站内公告（src/data/announcement.ts，纯核心）
 *
 * 授权接口 / 名单里带的 notice 是服务端结构，站内公告弹窗用的是
 * changelog.ts 里的 Announcement 形状。这一层只做转换，不取网络、
 * 不碰存储，便于单测逐条分支。
 * ============================================================ */

import type { LicenseNotice } from '../license/license-api'
import type { Announcement, AnnouncementBlock } from './changelog'

export interface AnnouncementFallback {
  title?: string
  actionLabel?: string
}

/** 动作地址白名单（与 license-api / changelog 口径一致） */
function sanitizeHref(raw: string): string {
  if (/^https:\/\//i.test(raw)) return raw
  if (/^qq-group:\d+$/i.test(raw)) return raw
  return ''
}

/**
 * 服务端 notice → 站内公告。
 * 标题 / 动作标签服务端给什么展示什么（服务端目前只发中文）；
 * 缺省标题 / 动作标签由调用方经 fallback 传入。
 */
export function licenseNoticeToAnnouncement(
  notice: LicenseNotice,
  fallback: AnnouncementFallback = {},
): Announcement {
  const title = notice.title?.trim() || fallback.title || 'bz sync'
  const body = notice.body?.trim() || ''
  const blocks: AnnouncementBlock[] = body
    ? [{ type: 'text', text: { zh: body, en: body } }]
    : []
  const href = sanitizeHref(notice.actionUrl || '')
  if (href) {
    const label = notice.actionLabel?.trim() || fallback.actionLabel || '查看'
    blocks.push({ type: 'link', text: { zh: label, en: label }, href })
  }
  const severity =
    notice.severity === 'warning' || notice.severity === 'error' ? notice.severity : 'info'
  return {
    id: notice.id,
    title: { zh: title, en: title },
    blocks,
    severity,
    dismissible: notice.dismissible,
    once: notice.once,
    priority: notice.priority,
  }
}
