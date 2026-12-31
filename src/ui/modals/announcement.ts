/* ============================================================
 * 站内公告弹窗（src/ui/modals/announcement.ts）
 *
 * 2026-12-31 起与其余五插件同一套版式：品牌章 + kicker、衬线大标题、
 * 可选摘要、单列正文（文字 / 图片 / 链接卡片 / 视频 / 站内动作）、底栏
 * 「知道了」；桌面居中、手机底部抽屉。授权公告级别 warning / error
 * 换橙 / 红强调色；dismissible=false 且带动作时锁死关闭，只能点动作收场。
 *
 * 数据来自 host.announcement()（新路径 resolved 传入扁平块；兼容旧版
 * 服务端 notice 转换产物）。
 * ============================================================ */

import { Modal } from 'obsidian'
import type { PageCtx } from '../contract'
import type {
  Announcement,
  L10nText,
  NormalizedBlock,
  ResolvedAnnouncement,
  ResolvedBlock,
} from '../../data/changelog'
import { currentLocale } from '../../i18n'
import { mountHtml } from '../kit/html'
import { h } from '../kit/h'
import { openChangelogModal } from './changelog'

function legacyText(text: L10nText): string {
  return currentLocale() === 'en' ? text.en || text.zh : text.zh
}

const VIDEO_EXT_RE = /\.(mp4|webm|ogv|ogg|mov)(?:[?#].*)?$/i
const QQ_GROUP_ACTION = 'qq-group:'
const PLAY_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6.5v11l9-5.5-9-5.5z" fill="currentColor"/></svg>'

function isVideoFile(href: string): boolean {
  return VIDEO_EXT_RE.test(href)
}

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export class AnnouncementModal extends Modal {
  private readonly ctx: PageCtx
  private readonly announcement: Announcement | null
  private readonly resolved: ResolvedAnnouncement | null
  private cardEl!: HTMLElement
  private readonly closable: boolean

  constructor(
    ctx: PageCtx,
    announcement?: Announcement | null,
    resolved?: ResolvedAnnouncement | null,
  ) {
    super(ctx.app)
    this.ctx = ctx
    this.announcement = announcement ?? ctx.host.announcement()
    this.resolved = resolved ?? null
    this.closable = this.computeClosable()
  }

  private computeClosable(): boolean {
    const ann = this.announcement
    if (!ann) return true
    const blocks: ResolvedBlock[] = this.resolved
      ? this.resolved.blocks
      : ann.blocks.map((b) => this.toResolved(b))
    const hasAction = blocks.some(
      (b) => b.type === 'link' || b.type === 'action' || (b.type === 'video' && !isVideoFile(b.href)),
    )
    return ann.dismissible !== false || !hasAction
  }

  override onOpen(): void {
    const layer = this.containerEl
    layer.classList.add('bz-sync-modal-layer', 'bz-sync-sheet-layer')
    const ann = this.announcement
    const severity = ann?.severity === 'warning' || ann?.severity === 'error' ? ann.severity : 'info'
    this.cardEl = h('section')
    this.cardEl.className = `bz-sync-ann-card bz-sync-ann-sev-${severity}`
    this.cardEl.setAttribute('role', 'dialog')
    this.cardEl.setAttribute('aria-modal', 'true')
    this.cardEl.setAttribute('aria-labelledby', 'bz-sync-ann-title')
    layer.append(this.cardEl)
    this.fill()
    if (this.closable) {
      layer.addEventListener('click', (event) => {
        if (event.target === layer) this.close()
      })
      layer.addEventListener('keydown', this.onKeyDown)
    }
  }

  override onClose(): void {
    this.containerEl.removeEventListener('keydown', this.onKeyDown)
    this.containerEl.classList.remove('bz-sync-modal-layer', 'bz-sync-sheet-layer')
    this.containerEl.replaceChildren()
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && this.closable) {
      event.stopPropagation()
      this.close()
    }
  }

  private fill(): void {
    const ann = this.announcement
    if (!ann) return
    const t = this.ctx.t
    const title = this.resolved?.title ?? (ann.title ? legacyText(ann.title) : '')
    const summary = this.resolved?.summary ?? null
    const blocks: ResolvedBlock[] = this.resolved
      ? this.resolved.blocks
      : ann.blocks.map((b) => this.toResolved(b))
    const blocksHtml = blocks.map((b) => this.blockHtml(b)).join('')
    mountHtml(this.cardEl,
      '<div class="bz-sync-ann">' +
      '<div class="bz-sync-ann-head">' +
      '<div class="bz-sync-ann-brand"><span class="bz-sync-ann-seal">BZ</span>' +
      `<span class="bz-sync-ann-kicker">BZ SYNC · ${esc(t('announcement.title'))}</span></div>` +
      (this.closable
        ? `<button class="bz-sync-ann-x" type="button" data-role="anclose"><span class="bz-sync-sr-only">${esc(t('action.close'))}</span>×</button>`
        : '') +
      '</div>' +
      '<div class="bz-sync-ann-scroll">' +
      `<h1 class="bz-sync-ann-title" id="bz-sync-ann-title">${esc(title || t('announcement.title'))}</h1>` +
      (summary ? `<p class="bz-sync-ann-summary">${esc(summary)}</p>` : '') +
      `<div class="bz-sync-ann-body">${blocksHtml}</div>` +
      '</div>' +
      (this.closable
        ? '<div class="bz-sync-ann-foot">' +
          `<button class="bz-sync-ann-close" type="button" data-role="anclose">${esc(t('announcement.close'))}</button>` +
          '</div>'
        : '') +
      '</div>')

    this.cardEl.querySelectorAll<HTMLImageElement>('.bz-sync-ann-fig img').forEach((img) => {
      img.addEventListener('error', () => img.closest('.bz-sync-ann-fig')?.remove())
    })
    this.cardEl.addEventListener('click', (e) => this.handleClick(e))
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

  private blockHtml(block: ResolvedBlock): string {
    const t = this.ctx.t
    switch (block.type) {
      case 'text':
        return `<p class="bz-sync-ann-p">${esc(block.text)}</p>`
      case 'image':
        return `<figure class="bz-sync-ann-fig"><img src="${esc(block.src)}" alt="${esc(t('announcement.title'))}" loading="lazy" referrerpolicy="no-referrer"></figure>`
      case 'link': {
        const arrow = block.href.startsWith(QQ_GROUP_ACTION) ? '' : '<span class="bz-sync-ann-link-arrow">↗</span>'
        return `<button class="bz-sync-ann-link" type="button" data-role="anopen" data-href="${esc(block.href)}">` +
          `<span class="bz-sync-ann-link-text">${esc(block.text)}</span>${arrow}</button>`
      }
      case 'action':
        return `<button class="bz-sync-ann-link bz-sync-ann-action" type="button" data-role="anaction" data-action="${block.action}">` +
          `<span class="bz-sync-ann-link-text">${esc(block.text)}</span></button>`
      case 'video':
        if (isVideoFile(block.href)) {
          return `<video class="bz-sync-ann-video" src="${esc(block.href)}" controls preload="metadata"></video>`
        }
        return `<button class="bz-sync-ann-video-card" type="button" data-role="anopen" data-href="${esc(block.href)}">` +
          `<span class="bz-sync-ann-play">${PLAY_SVG}</span>` +
          `<span class="bz-sync-ann-video-text">${esc(t('announcement.video'))}</span></button>`
    }
  }

  private handleClick(e: MouseEvent): void {
    const target = e.target as HTMLElement | null
    if (!target?.closest) return
    if (target.closest('[data-role="anclose"]')) {
      if (this.closable) this.close()
      return
    }
    const action = target.closest<HTMLElement>('[data-role="anaction"]')
    if (action) {
      const which = action.dataset.action
      this.close()
      if (which === 'settings') this.ctx.host.openSettings()
      else if (which === 'changelog') openChangelogModal(this.ctx, {})
      return
    }
    const open = target.closest<HTMLElement>('[data-role="anopen"]')
    if (open) {
      const href = open.dataset.href || ''
      if (!href) return
      if (href.startsWith(QQ_GROUP_ACTION)) {
        const num = href.replace(QQ_GROUP_ACTION, '').trim()
        if (num) void navigator.clipboard?.writeText(num)
        this.ctx.host.notify(this.ctx.t('announcement.qqCopied'))
        if (!this.closable) this.close()
        return
      }
      this.ctx.host.openLink(href)
      if (!this.closable) this.close()
    }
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
