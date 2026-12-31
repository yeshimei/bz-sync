/* ============================================================
 * 授权异常弹窗（src/ui/modals/license-notice.ts）
 *
 * 两个独立弹窗：
 *   · 离线宽限提醒（license-grace）：剩余宽限天数 + 立即核对
 *   · 设备超限（license-limit）：免费版设备上限 + 升级 Pro
 *
 * 调用签名：
 *   openGraceModal(ctx, opts?) → GraceNoticeModal
 *     opts.days?  宽限剩余天数（缺省取快照 graceRemainingMs）
 *     opts.onRechecked?() 核对成功回调
 *   openLimitModal(ctx, opts?) → LimitNoticeModal
 *     opts.onUpgrade?() 点击升级后回调
 * ============================================================ */

import { BzsModal, button, dot, h, iconEl } from '../kit'
import type { PageCtx } from '../contract'
import { purchaseUrl } from '../../data/links'
import { isChineseUI } from '../../i18n'

const DAY_MS = 24 * 60 * 60 * 1000

export interface GraceOptions {
  /** 宽限剩余天数；缺省从快照 graceRemainingMs 折算。 */
  days?: number
  /** 核对成功回调。 */
  onRechecked?: () => void
}

export class GraceNoticeModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly opts: GraceOptions
  private recheckBtn: HTMLButtonElement | null = null
  private rechecking = false

  constructor(ctx: PageCtx, options?: GraceOptions) {
    super(ctx.app, { heading: ctx.t('licenseGrace.title'), size: 'sm' })
    this.ctx = ctx
    this.opts = options ?? {}
  }

  private remainingDays(): number {
    if (typeof this.opts.days === 'number' && this.opts.days > 0) {
      return Math.ceil(this.opts.days)
    }
    const snapshot = this.ctx.host.getLicenseState()
    if (snapshot.graceRemainingMs > 0) return Math.max(1, Math.ceil(snapshot.graceRemainingMs / DAY_MS))
    return 1
  }

  protected override fillBody(): void {
    const t = this.ctx.t
    this.bodyEl.append(
      h('div', {
        cls: 'bz-sync-notice-row',
        children: [
          dot('warn'),
          h('div', { cls: 'bz-sync-modal-desc', text: t('licenseGrace.desc', { n: this.remainingDays() }) }),
        ],
      }),
    )

    this.recheckBtn = button('primary', { label: t('licenseGrace.recheck'), onClick: () => void this.recheck() })
    this.setFooter([
      button('ghost', { label: t('action.cancel'), onClick: () => this.close() }),
      this.recheckBtn,
    ])
  }

  private async recheck(): Promise<void> {
    if (this.rechecking) return
    this.rechecking = true
    if (this.recheckBtn) this.recheckBtn.disabled = true

    const result = await this.ctx.host.checkLicenseNow()
    this.rechecking = false
    if (this.recheckBtn) this.recheckBtn.disabled = false

    if (result.ok) {
      this.opts.onRechecked?.()
      this.close()
    } else {
      this.ctx.host.toast(result.error ?? this.ctx.t('unlock.err.offline'), 'alert')
    }
  }
}

export interface LimitOptions {
  /** 点击升级后回调。 */
  onUpgrade?: () => void
}

export class LimitNoticeModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly opts: LimitOptions

  constructor(ctx: PageCtx, options?: LimitOptions) {
    super(ctx.app, { heading: ctx.t('licenseLimit.title'), size: 'sm' })
    this.ctx = ctx
    this.opts = options ?? {}
  }

  protected override fillBody(): void {
    this.bodyEl.append(
      h('div', {
        cls: 'bz-sync-notice-row',
        children: [
          iconEl('alert'),
          h('div', { cls: 'bz-sync-modal-desc', text: this.ctx.t('licenseLimit.desc') }),
        ],
      }),
    )

    this.setFooter([
      button('ghost', { label: this.ctx.t('action.cancel'), onClick: () => this.close() }),
      button('primary', {
        label: this.ctx.t('licenseLimit.upgrade'),
        onClick: () => {
          this.ctx.host.openLink(purchaseUrl(isChineseUI()))
          this.opts.onUpgrade?.()
          this.close()
        },
      }),
    ])
  }
}

/** 供壳 / 其他页面直接调用：构造并打开宽限提醒弹窗。 */
export function openGraceModal(ctx: PageCtx, options?: GraceOptions): GraceNoticeModal {
  const modal = new GraceNoticeModal(ctx, options)
  ctx.openModal(modal)
  return modal
}

/** 供壳 / 其他页面直接调用：构造并打开设备超限弹窗。 */
export function openLimitModal(ctx: PageCtx, options?: LimitOptions): LimitNoticeModal {
  const modal = new LimitNoticeModal(ctx, options)
  ctx.openModal(modal)
  return modal
}
