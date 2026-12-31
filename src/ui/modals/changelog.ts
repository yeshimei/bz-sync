/* ============================================================
 * 更新日志弹窗（src/ui/modals/changelog.ts）
 *
 * 2026-12-31 与其余五插件统一：桌面 214px 版本时间轴 + 单版正文 +
 * 三颗统计 + 页脚入口；手机整篇文档流（不设版本栏）。数据来自
 * host.changelog()，四态：加载中 / 失败 / 空 / 正常；失败给重试。
 * ============================================================ */

import { SheetModal } from '../kit/sheet-modal'
import { mountHtml } from '../kit/html'
import type { PageCtx } from '../contract'
import type { ChangelogRelease, ChangelogStatus, L10nText } from '../../data/changelog'
import { currentLocale, isChineseUI } from '../../i18n'
import { REPO_URL, formatRewardDate, videoTutorialUrl } from '../../data/links'
import { PatronsModal } from './patrons'
import { SupportModal } from './support'

interface ChangelogHostExtras {
  changelogStatus?: () => ChangelogStatus
  refreshChangelog?: () => Promise<boolean>
}

type ChangelogView = 'loading' | 'failed' | 'empty' | 'normal'

export interface ChangelogOptions {
  onReloaded?: () => void
}

function l10nText(text: L10nText): string {
  return currentLocale() === 'en' ? text.en || text.zh : text.zh
}

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const HEART_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z"/></svg>'
const STAR_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9L12 3Z"/></svg>'
const SHIELD_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6Z"/><path d="m9 12 2 2 4-4"/></svg>'
const CLOSE_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>'
const CLOCK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>'
const GITHUB_SVG =
  '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 2.9a7.1 7.1 0 0 0-2.24 13.84c.35.06.48-.15.48-.34v-1.2c-1.97.43-2.39-.95-2.39-.95-.32-.82-.79-1.04-.79-1.04-.65-.44.05-.43.05-.43.72.05 1.1.74 1.1.74.64 1.1 1.68.78 2.09.6.06-.47.25-.78.45-.96-1.57-.18-3.22-.79-3.22-3.5 0-.78.28-1.41.74-1.91-.08-.18-.32-.9.07-1.88 0 0 .6-.19 1.96.73a6.8 6.8 0 0 1 3.6 0c1.36-.92 1.96-.73 1.96-.73.39.98.15 1.7.07 1.88.46.5.74 1.13.74 1.91 0 2.72-1.66 3.32-3.24 3.5.26.22.49.66.49 1.33v1.98c0 .19.13.4.49.34A7.1 7.1 0 0 0 10 2.9Z"/></svg>'

export class ChangelogModal extends SheetModal {
  private readonly ctx: PageCtx
  private readonly opts: ChangelogOptions
  private active = 0
  private reloading = false

  constructor(ctx: PageCtx, options?: ChangelogOptions) {
    super(ctx.app, {
      cardClass: 'bz-sync-chgn-card',
      label: ctx.t('changelog.title'),
      sheet: true,
    })
    this.ctx = ctx
    this.opts = options ?? {}
  }

  private extras(): ChangelogHostExtras {
    return this.ctx.host
  }

  private resolveView(items: ChangelogRelease[]): ChangelogView {
    const status = this.extras().changelogStatus?.()
    if (status === 'loading') return 'loading'
    if (status === 'failed') return 'failed'
    if (items.length === 0) return 'empty'
    return 'normal'
  }

  protected override fill(card: HTMLElement): void {
    this.paint(card)
    card.addEventListener('click', (e) => this.handleClick(e, card))
  }

  private paint(card: HTMLElement): void {
    const t = this.ctx.t
    const items = this.ctx.host.changelog()
    const view = this.resolveView(items)
    if (view !== 'normal') {
      const text = view === 'loading' ? t('changelog.loading')
        : view === 'failed' ? t('changelog.error')
          : t('changelog.empty')
      mountHtml(card,
        `<div class="bz-sync-chgn-chrome">` +
        `<button type="button" class="bz-sync-chgn-close" data-role="chgnclose"><span class="bz-sync-sr-only">${esc(t('action.close'))}</span>${CLOSE_SVG}</button>` +
        `<div class="bz-sync-chgn-empty-view">` +
        `<h3 class="bz-sync-chgn-empty-title">${esc(t('changelog.title'))}</h3>` +
        `<p class="bz-sync-chgn-empty-text">${esc(text)}</p>` +
        (view === 'failed'
          ? `<button type="button" class="bz-sync-chgn-retry" data-role="chgnretry">${esc(t('action.retry'))}</button>`
          : '') +
        `</div></div>`)
      return
    }

    const active = Math.min(Math.max(0, this.active), items.length - 1)
    this.active = active
    const current = items[active] ?? items[0]!
    const isZh = isChineseUI()
    const video = videoTutorialUrl(isZh)
    // 六插件统一：顶栏统计走发版时更新的固定口径（打赏 7 / 高级用户 151 / 赞助人 62）
    const patronCount = 62
    const stats = this.statsHtml(patronCount)
    const linksHtml = `<button type="button" class="bz-sync-chgn-link" data-role="chgngithub"><span class="bz-sync-sr-only">${esc(t('changelog.github'))}</span>${GITHUB_SVG}</button>` +
      (video
        ? `<button type="button" class="bz-sync-chgn-link" data-role="chgnvideo"><span class="bz-sync-sr-only">${esc(t('changelog.video'))}</span>${GITHUB_SVG}</button>`
        : '')
    const support = `<button type="button" class="bz-sync-chgn-support" data-role="chgnsupport"><span class="bz-sync-sr-only">${esc(t('changelog.support'))}</span>${HEART_SVG}<span>${esc(t('changelog.support'))}</span><span class="bz-sync-chgn-count">${patronCount > 99 ? '99+' : patronCount || ''}</span></button>`

    const rail = `<aside class="bz-sync-chgn-rail">
      <div class="bz-sync-chgn-rail-hd"><b>${esc(t('changelog.versions'))}</b><span>${esc(t('changelog.versionCount', { n: items.length }))}</span></div>
      <div class="bz-sync-chgn-vers bz-sync-noscroll" data-chgn-list>
        ${items.map((rel, i) => `<button type="button" class="bz-sync-chgn-v${i === active ? ' is-on' : ''}" data-chgn-index="${i}">
          <span class="v">v${esc(rel.version)}</span>
          <span class="d">${esc(formatRewardDate(rel.date))}</span>
          <span class="n">${esc(t('changelog.notes', { n: rel.blocks.length }))}</span>
        </button>`).join('')}
      </div>
    </aside>`

    const meta = `${esc(formatRewardDate(current.date))}<span class="bz-sync-chgn-sep"></span>${esc(t('changelog.notes', { n: current.blocks.length }))}<span class="bz-sync-chgn-sep"></span>bz sync`
    const main = `<main class="bz-sync-chgn-main">
      <div class="bz-sync-chgn-hd">
        <div class="bz-sync-chgn-eyebrow">${current.version === this.ctx.host.version ? esc(t('changelog.now')) : esc(t('changelog.past'))}</div>
        <h3 class="bz-sync-chgn-ver">v${esc(current.version)}<small>${current.version === this.ctx.host.version ? esc(t('changelog.current')) : esc(formatRewardDate(current.date))}</small></h3>
        <div class="bz-sync-chgn-meta">${meta}</div>
      </div>
      <div class="bz-sync-chgn-topbar"><div class="bz-sync-chgn-toolbar"><div class="bz-sync-chgn-mini">${stats}</div></div></div>
      <div class="bz-sync-chgn-wrap">
        <div class="bz-sync-chgn-fade-top"></div>
        <div class="bz-sync-chgn-body bz-sync-noscroll">${this.releaseBody(current)}</div>
        <div class="bz-sync-chgn-fade-bot"></div>
      </div>
    </main>`

    const mobile = `<div class="bz-sync-chgn-m">
      <div class="bz-sync-chgn-mbar">
        <div class="bz-sync-chgn-mtitle">${CLOCK_SVG}${esc(t('changelog.title'))}</div>
        <button type="button" class="bz-sync-chgn-close" data-role="chgnclose"><span class="bz-sync-sr-only">${esc(t('action.close'))}</span>${CLOSE_SVG}</button>
      </div>
      <div class="bz-sync-chgn-mtop"><div class="bz-sync-chgn-toolbar"><div class="bz-sync-chgn-mini">${stats}</div></div></div>
      <div class="bz-sync-chgn-mpage bz-sync-noscroll">${items.map((rel, i) => this.mobileRelease(rel, i === 0)).join('')}</div>
      <div class="bz-sync-chgn-mtools">${linksHtml}${support}</div>
    </div>`

    mountHtml(card, `${rail}${main}<footer class="bz-sync-chgn-ft">${linksHtml}${support}</footer>` +
      `<button type="button" class="bz-sync-chgn-close" data-role="chgnclose"><span class="bz-sync-sr-only">${esc(t('action.close'))}</span>${CLOSE_SVG}</button>${mobile}`)
  }

  private statsHtml(patrons: number): string {
    const t = this.ctx.t
    const chev = '<i class="bz-sync-chgn-mini-chev" aria-hidden="true">›</i>'
    return (
      `<button class="bz-sync-chgn-mini-stat reward" type="button" data-stat="reward">${HEART_SVG}<b>7</b><span>${esc(t('changelog.tips'))}</span>${chev}</button>` +
      `<button class="bz-sync-chgn-mini-stat" type="button" data-stat="pro">${STAR_SVG}<b>151</b><span>${esc(t('changelog.pro'))}</span>${chev}</button>` +
      `<button class="bz-sync-chgn-mini-stat sponsor" type="button" data-stat="patrons">${SHIELD_SVG}<b>${patrons}</b><span>${esc(t('changelog.patrons'))}</span>${chev}</button>`
    )
  }

  private releaseBody(r: ChangelogRelease): string {
    const t = this.ctx.t
    if (!r.blocks.length) return `<div class="bz-sync-chgn-empty">${esc(t('changelog.empty'))}</div>`
    const rows = r.blocks.map((b) => {
      const text = l10nText(b.text)
      if (b.type === 'link') {
        return `<div class="bz-sync-chgn-row"><span class="bz-sync-chgn-k">${esc(t('changelog.link'))}</span><span class="bz-sync-chgn-t"><button type="button" class="bz-sync-chgn-row-link" data-href="${esc(b.href)}">${esc(text)} ↗</button></span></div>`
      }
      return `<div class="bz-sync-chgn-row"><span class="bz-sync-chgn-k">${esc(t('changelog.change'))}</span><span class="bz-sync-chgn-t">${esc(text)}</span></div>`
    }).join('')
    return `<section class="bz-sync-chgn-grp">
      <h4 class="bz-sync-chgn-grp-hd"><i class="bz-sync-chgn-g-add"></i>${esc(t('changelog.updated'))}<span class="bz-sync-chgn-grp-cnt">${r.blocks.length}</span></h4>
      ${rows}
    </section>`
  }

  private mobileRelease(r: ChangelogRelease, newest: boolean): string {
    const t = this.ctx.t
    const blocks = r.blocks.length
      ? `<div class="bz-sync-chgn-mblk">
          <div class="bz-sync-chgn-mblk-t"><i class="bz-sync-chgn-g-add"></i>${esc(t('changelog.updated'))}<span class="bz-sync-chgn-mcnt">${r.blocks.length}</span></div>
          ${r.blocks.map((b) => {
            const text = l10nText(b.text)
            const key = b.type === 'link' ? t('changelog.link') : t('changelog.change')
            const body = b.type === 'link'
              ? `<button type="button" class="bz-sync-chgn-row-link" data-href="${esc(b.href)}">${esc(text)} ↗</button>`
              : esc(text)
            return `<div class="bz-sync-chgn-mit"><span class="bz-sync-chgn-mdom">${esc(key)}</span><span class="bz-sync-chgn-mtxt">${body}</span></div>`
          }).join('')}
        </div>`
      : `<div class="bz-sync-chgn-empty">${esc(t('changelog.empty'))}</div>`
    return `<section class="bz-sync-chgn-mrel">
      <div class="bz-sync-chgn-mrel-hd">
        <span class="bz-sync-chgn-mver">v${esc(r.version)}</span>
        ${newest ? `<span class="bz-sync-chgn-mcur">${esc(t('changelog.current'))}</span>` : ''}
        <span class="bz-sync-chgn-mdate">${esc(formatRewardDate(r.date))}</span>
      </div>
      ${blocks}
    </section>`
  }

  private handleClick(e: MouseEvent, card: HTMLElement): void {
    const target = e.target as HTMLElement | null
    if (!target?.closest) return
    if (target.closest('[data-role="chgnclose"]')) {
      this.close()
      return
    }
    if (target.closest('[data-role="chgnretry"]')) {
      void this.retry(card)
      return
    }
    const ver = target.closest<HTMLElement>('[data-chgn-index]')
    if (ver) {
      this.active = Number(ver.dataset.chgnIndex || 0) || 0
      this.paint(card)
      return
    }
    const link = target.closest<HTMLElement>('.bz-sync-chgn-row-link')
    if (link) {
      const href = link.dataset.href || ''
      if (href) this.ctx.host.openLink(href)
      return
    }
    if (target.closest('[data-role="chgngithub"]')) {
      this.ctx.host.openLink(REPO_URL)
      return
    }
    if (target.closest('[data-role="chgnvideo"]')) {
      const video = videoTutorialUrl(isChineseUI())
      if (video) this.ctx.host.openLink(video)
      return
    }
    if (target.closest('[data-role="chgnsupport"]') || target.closest('[data-stat]')) {
      this.close()
      this.ctx.openModal(new SupportModal(this.ctx.app, {
        host: this.ctx.host,
        t: this.ctx.t,
        openPatrons: () => this.ctx.openModal(new PatronsModal(this.ctx.app, { host: this.ctx.host, t: this.ctx.t })),
      }))
    }
  }

  private async retry(card: HTMLElement): Promise<void> {
    if (this.reloading) return
    const refresh = this.extras().refreshChangelog
    if (!refresh) {
      this.ctx.host.toast(this.ctx.t('changelog.error'), 'alert')
      return
    }
    this.reloading = true
    const ok = await refresh()
    this.reloading = false
    if (ok) this.opts.onReloaded?.()
    this.paint(card)
  }
}

/** 供壳 / 其他页面直接调用：构造并打开更新日志弹窗。 */
export function openChangelogModal(ctx: PageCtx, options?: ChangelogOptions): ChangelogModal {
  const modal = new ChangelogModal(ctx, options)
  ctx.openModal(modal)
  return modal
}
