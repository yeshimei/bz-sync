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
import { QQ_GROUP_NUMBER, REPO_URL, formatRewardDate, videoTutorialUrl } from '../../data/links'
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
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>'
const STAR_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9L12 3Z"/></svg>'
const SHIELD_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6Z"/><path d="m9 12 2 2 4-4"/></svg>'
const CLOSE_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>'
const CLOCK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>'
/* 四个页脚图标统一吃 bz / bz Reader 官方 path：GitHub → QQ 群 → 视频教程，
 * 15px、currentColor；最后「支持作者」带文案。视频暂无链接也保留图标占位。 */
const GITHUB_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>'
const QQ_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M21.395 15.035a40 40 0 0 0-.803-2.264l-1.079-2.695c.001-.032.014-.562.014-.836C19.526 4.632 17.351 0 12 0S4.474 4.632 4.474 9.241c0 .274.013.804.014.836l-1.08 2.695a39 39 0 0 0-.802 2.264c-1.021 3.283-.69 4.643-.438 4.673.54.065 2.103-2.472 2.103-2.472 0 1.469.756 3.387 2.394 4.771-.612.188-1.363.479-1.845.835-.434.32-.379.646-.301.778.343.578 5.883.369 7.482.189 1.6.18 7.14.389 7.483-.189.078-.132.132-.458-.301-.778-.483-.356-1.233-.646-1.846-.836 1.637-1.384 2.393-3.302 2.393-4.771 0 0 1.563 2.537 2.103 2.472.251-.03.581-1.39-.438-4.673"/></svg>'
const BILI_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M17.813 4.653h.854c1.51.054 2.769.578 3.773 1.574 1.004.995 1.524 2.249 1.56 3.76v7.36c-.036 1.51-.556 2.769-1.56 3.773s-2.262 1.524-3.773 1.56H5.333c-1.51-.036-2.769-.556-3.773-1.56S.036 18.858 0 17.347v-7.36c.036-1.511.556-2.765 1.56-3.76 1.004-.996 2.262-1.52 3.773-1.574h.774l-1.174-1.12a1.234 1.234 0 0 1-.373-.906c0-.356.124-.658.373-.907l.027-.027c.267-.249.573-.373.92-.373.347 0 .653.124.92.373L9.653 4.44c.071.071.134.142.187.213h4.267a.836.836 0 0 1 .16-.213l2.853-2.747c.267-.249.573-.373.92-.373.347 0 .662.151.929.4.267.249.391.551.391.907 0 .355-.124.657-.373.906zM5.333 7.24c-.746.018-1.373.276-1.88.773-.506.498-.769 1.13-.786 1.894v7.52c.017.764.28 1.395.786 1.893.507.498 1.134.756 1.88.773h13.334c.746-.017 1.373-.275 1.88-.773.506-.498.769-1.129.786-1.893v-7.52c-.017-.765-.28-1.396-.786-1.894-.507-.497-1.134-.755-1.88-.773zM8 11.107c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c0-.373.129-.689.386-.947.258-.257.574-.386.947-.386zm8 0c.373 0 .684.124.933.373.25.249.383.569.4.96v1.173c-.017.391-.15.711-.4.96-.249.25-.56.374-.933.374s-.684-.125-.933-.374c-.25-.249-.383-.569-.4-.96V12.44c.017-.391.15-.711.4-.96.249-.249.56-.373.933-.373Z"/></svg>'
const YOUTUBE_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M23.5 6.19a3.02 3.02 0 0 0-2.12-2.14C19.5 3.55 12 3.55 12 3.55s-7.5 0-9.38.5A3.02 3.02 0 0 0 .5 6.19C0 8.07 0 12 0 12s0 3.93.5 5.81a3.02 3.02 0 0 0 2.12 2.14c1.88.5 9.38.5 9.38.5s7.5 0 9.38-.5a3.02 3.02 0 0 0 2.12-2.14C24 15.93 24 12 24 12s0-3.93-.5-5.81zM9.55 15.57V8.43L15.82 12l-6.27 3.57z"/></svg>'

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
    // 六插件统一：顶栏统计走发版时更新的固定口径（打赏 7 / 高级用户 151 / 赞助人 62）
    const patronCount = 62
    const stats = this.statsHtml(patronCount)
    // 页脚固定三颗图标与其余五插件对齐：GitHub → QQ 群 → 视频教程 → 支持作者。
    // 图标 path 全用 Reader 那一套；视频地址暂空也保留图标位，点击时提示制作中。
    const linksHtml = `<button type="button" class="bz-sync-chgn-link" data-role="chgngithub"><span class="bz-sync-sr-only">${esc(t('changelog.github'))}</span>${GITHUB_SVG}</button>` +
      `<button type="button" class="bz-sync-chgn-link" data-role="chgnqq"><span class="bz-sync-sr-only">${esc(t('changelog.qq', { n: QQ_GROUP_NUMBER }))}</span>${QQ_SVG}</button>` +
      `<button type="button" class="bz-sync-chgn-link" data-role="chgnvideo"><span class="bz-sync-sr-only">${esc(t('changelog.video'))}</span>${isZh ? BILI_SVG : YOUTUBE_SVG}</button>`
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
    if (target.closest('[data-role="chgnqq"]')) {
      void navigator.clipboard?.writeText(QQ_GROUP_NUMBER)
      this.ctx.host.notify(this.ctx.t('announcement.qqCopied'))
      return
    }
    if (target.closest('[data-role="chgnvideo"]')) {
      const video = videoTutorialUrl(isChineseUI())
      if (video) this.ctx.host.openLink(video)
      else this.ctx.host.notify(this.ctx.t('changelog.videoSoon'))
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
