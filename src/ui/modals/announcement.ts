/* ============================================================
 * 站内公告弹窗（src/ui/modals/announcement.ts）
 *
 * 数据来自 host.announcement()（可多块：文本 / 链接）；文案按当前语言
 * 取 L10nText。无公告时不打开。
 *
 * 调用签名：
 *   openAnnouncementModal(ctx, announcement?) → AnnouncementModal
 *   省略 announcement 时读 host.announcement()；为 null 则不开窗。
 * ============================================================ */

import { BzsModal, button, dot, h, stack } from '../kit'
import type { PageCtx } from '../contract'
import type { Announcement, AnnouncementBlock, L10nText } from '../../data/changelog'
import { currentLocale } from '../../i18n'

function l10nText(text: L10nText): string {
  return currentLocale() === 'en' ? text.en || text.zh : text.zh
}

const SEVERITY_DOT: Record<Announcement['severity'], 'ok' | 'warn' | 'danger' | 'idle'> = {
  info: 'idle',
  warning: 'warn',
  error: 'danger',
}

export class AnnouncementModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly announcement: Announcement | null

  constructor(ctx: PageCtx, announcement?: Announcement | null) {
    super(ctx.app, { heading: ctx.t('announcement.title'), size: 'md' })
    this.ctx = ctx
    this.announcement = announcement ?? ctx.host.announcement()
  }

  protected override fillBody(): void {
    const t = this.ctx.t
    if (!this.announcement) return

    const blocks = this.announcement.blocks.map((block) => this.renderBlock(block))
    this.bodyEl.append(
      stack([
        h('div', {
          cls: 'bz-sync-announce-head',
          children: [
            dot(SEVERITY_DOT[this.announcement.severity]),
            h('div', { cls: 'bz-sync-row-main' }, [
              h('div', { cls: 'bz-sync-row-title', text: l10nText(this.announcement.title) }),
            ]),
          ],
        }),
        ...blocks,
      ]),
    )

    this.setFooter([button('primary', { label: t('action.close'), onClick: () => this.close() })])
  }

  private renderBlock(block: AnnouncementBlock): HTMLElement {
    if (block.type === 'link') {
      return button('plain', {
        label: l10nText(block.text),
        icon: 'external',
        onClick: () => this.ctx.host.openLink(block.href),
      })
    }
    return h('div', { cls: 'bz-sync-row-meta bz-sync-announce-text', text: l10nText(block.text) })
  }
}

/** 供壳 / 其他页面直接调用：有公告才开窗。 */
export function openAnnouncementModal(ctx: PageCtx, announcement?: Announcement | null): AnnouncementModal | null {
  const resolved = announcement ?? ctx.host.announcement()
  if (!resolved) return null
  const modal = new AnnouncementModal(ctx, resolved)
  ctx.openModal(modal)
  return modal
}
