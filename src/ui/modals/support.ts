/* ============================================================
 * bz sync · 支持作者弹窗
 *
 * 2026-12-31 与其余五插件统一：跟随宿主主题 / 品牌强调色，桌面居中 460px、
 * 手机底部抽屉；抬头一句实话 + 微信赞赏码 + 赞助人 / Star 出口 +
 * 支持者名单（整份可滚动）+ 页脚。赞赏码仅简中界面展示。
 * ============================================================ */
import type { App } from 'obsidian'

import { REPO_URL, formatRewardDate, purchaseUrl } from '../../data/links'
import { patronDisplayName, type Patron } from '../../data/patrons'
import { isChineseUI, type TFn } from '../../i18n'
import type { SyncHost } from '../host'
import { SheetModal } from '../kit/sheet-modal'
import { mountHtml } from '../kit/html'
import { countPatrons } from './patrons'

import rewardCode from '../assets/reward-code.png'

export interface SupportModalOptions {
  host: SyncHost
  t: TFn
  /** 兼容旧调用方；统一弹窗已内嵌完整名单，不再需要独立名单弹窗 */
  openPatrons?: () => void
}

const CLOSE_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>'

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function amountLabel(p: Patron, t: TFn): string {
  if (p.amount === 'patron') return t('patron.amountPatron')
  if (/^\d+(\.\d+)?$/.test(p.amount)) return `¥${p.amount}`
  return p.amount
}

function listHtml(patrons: readonly Patron[], t: TFn): string {
  if (!patrons.length) return `<div class="bz-sync-sup-empty">${esc(t('patrons.empty'))}</div>`
  const total = patrons.length
  const items = patrons.map((p, i) => {
    const no = String(total - i).padStart(2, '0')
    const date = p.date ? formatRewardDate(p.date) : ''
    return `<li class="bz-sync-sup-item">
      <span class="bz-sync-sup-no">${no}</span>
      <div class="bz-sync-sup-who-col">
        <div class="bz-sync-sup-who-row">
          <b class="bz-sync-sup-who">${esc(patronDisplayName(p))}</b>
          <span class="bz-sync-sup-meta">
            <span class="bz-sync-sup-amt">${esc(amountLabel(p, t))}</span>
            ${date ? `<time class="bz-sync-sup-when">${esc(date)}</time>` : ''}
          </span>
        </div>
        ${p.message ? `<p class="bz-sync-sup-msg">${esc(p.message)}</p>` : ''}
      </div>
    </li>`
  }).join('')
  return `<ol class="bz-sync-sup-names">${items}</ol>`
}

export class SupportModal extends SheetModal {
  private readonly host: SyncHost
  private readonly t: TFn

  constructor(app: App, opts: SupportModalOptions) {
    super(app, {
      cardClass: 'bz-sync-sup-card',
      label: opts.t('support.title'),
      sheet: true,
    })
    this.host = opts.host
    this.t = opts.t
  }

  protected override fill(card: HTMLElement): void {
    const t = this.t
    const isZh = isChineseUI()
    const patrons = this.host.patrons()
    const total = countPatrons(patrons)
    const closeLabel = t('action.close')
    const exits =
      `<div class="bz-sync-sup-exits">` +
      `<button class="bz-sync-sup-sponsor" type="button" data-role="supsponsor">${esc(t('support.sponsor'))}</button>` +
      `<span class="bz-sync-sup-exit-sep" aria-hidden="true">·</span>` +
      `<button class="bz-sync-sup-star" type="button" data-role="supstar">${esc(t('support.star'))}</button>` +
      `</div>`
    const codeHtml = isZh
      ? `<div class="bz-sync-sup-code-box"><img src="${rewardCode}" alt="${esc(t('support.rewardAlt'))}" draggable="false"></div>` +
        `<p class="bz-sync-sup-ways">${esc(t('support.ways'))}</p>${exits}`
      : exits

    mountHtml(card,
      `<div class="bz-sync-sup">` +
      `<button class="bz-sync-sup-close" type="button" data-role="supclose"><span class="bz-sync-sr-only">${esc(closeLabel)}</span>${CLOSE_SVG}</button>` +
      `<header class="bz-sync-sup-hd">` +
      `<div class="bz-sync-sup-kicker">${esc(t('support.title'))}</div>` +
      `<p class="bz-sync-sup-lead">${esc(t('support.lead'))}</p>` +
      `</header>` +
      `<div class="bz-sync-sup-code">${codeHtml}</div>` +
      `<div class="bz-sync-sup-list">` +
      `<div class="bz-sync-sup-list-hd"><b>${esc(t('support.list'))}</b><span data-role="supcount">${total}</span></div>` +
      `<div class="bz-sync-sup-list-body" data-role="suplistbody">${listHtml(patrons, t)}</div>` +
      `</div>` +
      `<footer class="bz-sync-sup-ft">` +
      `<span class="bz-sync-sup-note">${esc(t('support.note'))}</span>` +
      `<button class="bz-sync-sup-done" type="button" data-role="supdone">${esc(t('support.done'))}</button>` +
      `</footer>` +
      `</div>`)

    card.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null
      if (!target?.closest) return
      if (target.closest('[data-role="supclose"]') || target.closest('[data-role="supdone"]')) {
        this.close()
        return
      }
      if (target.closest('[data-role="supsponsor"]')) {
        this.host.openLink(purchaseUrl(isZh))
        return
      }
      if (target.closest('[data-role="supstar"]')) {
        this.host.openLink(REPO_URL)
      }
    })
  }
}
