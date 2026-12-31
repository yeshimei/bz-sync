/* ============================================================
 * 站内公告弹窗（src/ui/modals/announcement.ts）
 *
 * 数据来自 host.announcement()（可多块：文本 / 图片 / 链接 / 视频 / 站内动作）；
 * 新路径由 resolveAnnouncement 完成过滤与选文，resolved 传入扁平块；
 * 兼容旧版服务端 notice 转换产物（L10nText 按当前语言选文）。
 *
 * 调用签名：
 *   openAnnouncementModal(ctx, announcement?, resolved?) → AnnouncementModal
 *   省略 announcement 时读 host.announcement()；为 null 则不开窗。
 * ============================================================ */

import { BzsModal, button, dot, h, stack } from '../kit'
import type { PageCtx } from '../contract'
import type {
  Announcement,
  L10nText,
  NormalizedBlock,
  ResolvedAnnouncement,
  ResolvedBlock,
} from '../../data/changelog'
import { currentLocale } from '../../i18n'
import { openChangelogModal } from './changelog'

function legacyText(text: L10nText): string {
  return currentLocale() === 'en' ? text.en || text.zh : text.zh
}

const SEVERITY_DOT: Record<Announcement['severity'], 'ok' | 'warn' | 'danger' | 'idle'> = {
  info: 'idle',
  warning: 'warn',
  error: 'danger',
}

const VIDEO_EXT_RE = /\.(mp4|webm|ogv|ogg|mov)(?:[?#].*)?$/i

function isVideoFile(href: string): boolean {
  return VIDEO_EXT_RE.test(href)
}

export class AnnouncementModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly announcement: Announcement | null
  private readonly resolved: ResolvedAnnouncement | null

  constructor(
    ctx: PageCtx,
    announcement?: Announcement | null,
    resolved?: ResolvedAnnouncement | null,
  ) {
    super(ctx.app, { heading: ctx.t('announcement.title'), size: 'md', sheet: true, sheetKind: 'announcement', className: 'bz-sync-v2-modal bz-sync-announcement-modal' })
    this.ctx = ctx
    this.announcement = announcement ?? ctx.host.announcement()
    this.resolved = resolved ?? null
  }

  protected override fillBody(): void {
    const t = this.ctx.t
    if (!this.announcement) return

    const title = this.resolved?.title ?? (this.announcement.title ? legacyText(this.announcement.title) : '')
    const summary = this.resolved?.summary ?? null
    const blocks = this.resolved
      ? this.resolved.blocks.map((b) => this.renderResolvedBlock(b))
      : this.announcement.blocks.map((b) => this.renderLegacyBlock(b))

    this.bodyEl.append(
      stack([
        h('div', {
          cls: 'bz-sync-announce-head',
          children: [
            dot(SEVERITY_DOT[this.announcement.severity]),
            h('div', { cls: 'bz-sync-row-main' }, [
              h('div', { cls: 'bz-sync-row-title', text: title || t('announcement.title') }),
              summary ? h('div', { cls: 'bz-sync-row-meta bz-sync-announce-text', text: summary }) : null,
            ]),
          ],
        }),
        ...blocks,
      ]),
    )

    this.setFooter([
      button('ghost', { label: t('about.changelog'), onClick: () => { this.close(); openChangelogModal(this.ctx) } }),
      button('primary', { label: t('announcement.close'), onClick: () => this.close() }),
    ])
  }

  private renderLegacyBlock(block: NormalizedBlock): HTMLElement {
    if (block.type === 'text') {
      return h('div', { cls: 'bz-sync-row-meta bz-sync-announce-text', text: legacyText(block.text) })
    }
    return this.renderResolvedBlock(this.toResolved(block))
  }

  private toResolved(block: NormalizedBlock): ResolvedBlock {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: legacyText(block.text) }
      case 'image':
        return { type: 'image', src: block.src }
      case 'link':
        return { type: 'link', text: legacyText(block.text), href: block.href }
      case 'video':
        return { type: 'video', href: block.href }
      case 'action':
        return { type: 'action', action: block.action, text: legacyText(block.text) }
    }
  }

  private renderResolvedBlock(block: ResolvedBlock): HTMLElement {
    switch (block.type) {
      case 'text':
        return h('div', { cls: 'bz-sync-row-meta bz-sync-announce-text', text: block.text })
      case 'image':
        return h('img', { cls: 'bz-sync-announce-image', attr: { src: block.src, alt: '' } })
      case 'link':
        if (block.href.startsWith('qq-group:')) return this.renderQqLink(block)
        return button('plain', {
          label: block.text,
          icon: 'external',
          onClick: () => this.ctx.host.openLink(block.href),
        })
      case 'video':
        return this.renderVideo(block.href)
      case 'action':
        return this.renderAction(block.action, block.text)
    }
  }

  private renderQqLink(block: Extract<ResolvedBlock, { type: 'link' }>): HTMLElement {
    return button('plain', {
      label: block.text,
      icon: 'users',
      onClick: () => this.copyQqGroup(block.href),
    })
  }

  private copyQqGroup(href: string): void {
    const num = href.replace(/^qq-group:/, '')
    void navigator.clipboard?.writeText(num)
    this.ctx.host.notify(this.ctx.t('announcement.qqCopied'))
  }

  private renderVideo(href: string): HTMLElement {
    if (isVideoFile(href)) {
      return h('video', { cls: 'bz-sync-announce-video', attr: { src: href, controls: '' } })
    }
    return button('plain', {
      label: this.ctx.t('announcement.video'),
      icon: 'external',
      onClick: () => this.ctx.host.openLink(href),
    })
  }

  private renderAction(action: 'settings' | 'changelog', text: string): HTMLElement {
    return button('ink', {
      label: text,
      onClick: () => {
        this.close()
        if (action === 'settings') this.ctx.host.openSettings()
        else openChangelogModal(this.ctx, {})
      },
    })
  }
}

/** 供壳 / 其他页面直接调用：有公告才开窗。 */
export function openAnnouncementModal(
  ctx: PageCtx,
  announcement?: Announcement | null,
  resolved?: ResolvedAnnouncement | null,
): AnnouncementModal | null {
  const base = announcement ?? ctx.host.announcement()
  if (!base) return null
  const modal = new AnnouncementModal(ctx, base, resolved ?? null)
  ctx.openModal(modal)
  return modal
}
