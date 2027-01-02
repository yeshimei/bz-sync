/* ============================================================
 * 「查看功能对照」解锁弹窗（1:1 复刻 bz Reader overlayUnlock）
 *
 * - 标题行：高级版 +（已激活状态字）+ 关闭钮；
 * - 正文：一句档位说明 + 紧凑 3 列对照表（3 分组 15 行 + 合计行，
 *   plan-head sticky 吸顶，窄屏列头副标题隐藏）；
 * - 固定底栏（mfoot 纵向列布局、与正文同底色）：
 *   激活码行（与 licGrp 共用 buildLicCodeRow）+ 行下小号红/绿状态文字
 *   + 购买与 QQ 群框（去购买主按钮 + QQ 群号复制按钮）。
 *
 * 桌面与移动端同 DOM、同功能动作；移动端仅按 reader 规则调整内边距与字号。
 * ============================================================ */

import { BzsModal, h } from '../kit'
import type { PageCtx } from '../contract'
import type { EntitlementSnapshot, FailReason } from '../../license/entitlement'
import { QQ_GROUP_NUMBER, purchaseUrl, qqGroupUrl } from '../../data/links'
import { isChineseUI } from '../../i18n'
import { buildLicView } from '../lic-model'
import { buildLicCodeRow } from '../lic-group'
import { buildPlanCompareTable } from '../unlock-table'

export interface UnlockOptions {
  /** 激活成功回调（页面刷新 / 跳走由壳决定）。 */
  onActivated?: (snapshot: EntitlementSnapshot) => void
}

const ERR_KEY: Record<FailReason, string> = {
  empty: 'unlock.err.empty',
  format: 'unlock.err.format',
  invalid: 'unlock.err.invalid',
  offline: 'unlock.err.offline',
  revoked: 'unlock.err.revoked',
  expired: 'unlock.err.expired',
  limit: 'unlock.err.limit',
  deviceLimit: 'lic.limit',
  codeNotFound: 'lic.codeNotFound',
  needOnline: 'lic.needOnline',
  source: 'lic.sourceUnreachable',
  offlineGrace: 'lic.offlineGrace',
  minVersion: 'lic.minVersion',
  outdated: 'lic.outdated',
  needLatest: 'lic.needLatest',
  env: 'unlock.err.env',
  busy: 'unlock.err.env',
}

export class UnlockModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly opts: UnlockOptions
  private relicense = false
  private busy = false
  private msgText = ''
  private msgOk = false

  constructor(ctx: PageCtx, options?: UnlockOptions) {
    super(ctx.app, {
      heading: ctx.t('lic.pro'),
      size: 'lg',
      className: 'bz-sync-rlic bz-sync-unlock-modal',
    })
    this.ctx = ctx
    this.opts = options ?? {}
  }

  override onOpen(): void {
    this.containerEl.classList.add('bz-sync-unlock-layer')
    super.onOpen()
  }

  protected override fillBody(): void {
    const { host, t } = this.ctx
    const view = buildLicView(host.getLicenseState(), { relicense: this.relicense }, t)

    if (view.paid && this.headingEl) {
      const stateSpan = this.headingEl.parentElement?.querySelector('.bz-sync-unlock-state')
      if (!stateSpan) {
        const el = h('span', { cls: 'bz-sync-unlock-state bz-sync-mini', text: t('unlock.activated') })
        this.headingEl.insertAdjacentElement('afterend', el)
      } else {
        stateSpan.textContent = t('unlock.activated')
      }
    }

    this.bodyEl.replaceChildren(
      h('div', { cls: 'bz-sync-unlock-intro', text: view.paid ? t('unlock.introPaid') : t('unlock.introFree') }),
      buildPlanCompareTable(t),
    )
    this.renderFoot(view)
  }

  private renderFoot(view: ReturnType<typeof buildLicView>): void {
    const { t } = this.ctx
    const licBlock = h('div', { cls: 'bz-sync-unlock-licrow', children: [
      buildLicCodeRow(view, t, {
        onActivate: (code) => void this.activate(code),
        onRelicense: () => {
          this.relicense = true
          this.msgText = ''
          this.renderBodyOnly()
          const input = this.footerEl.querySelector('input[data-role="license"]')
          if (input instanceof HTMLInputElement) {
            input.focus()
          }
        },
        onClear: () => void this.deactivate(),
      }),
      ...(this.msgText
        ? [h('div', { cls: this.msgOk ? 'bz-sync-unlock-err is-ok' : 'bz-sync-unlock-err', attr: { id: 'bz-sync-unlock-err' }, text: this.msgText })]
        : []),
    ] })

    const footNodes: Node[] = [licBlock]
    if (!view.paid) {
      const buyBox = h('div', {
        cls: 'bz-sync-unlock-buy',
        children: [
          h('button', {
            cls: 'bz-sync-btn pri',
            attr: { type: 'button', 'data-action': 'buy-pro' },
            text: t('lic.buy'),
            events: { click: () => this.buy() },
          }),
          ...(isChineseUI()
            ? [
                h('button', {
                  cls: 'bz-sync-btn bz-sync-unlock-groupbtn',
                  attr: { type: 'button', 'data-action': 'copy-group' },
                  text: t('unlock.qqPromo'),
                  events: { click: () => void this.copyGroup() },
                }),
              ]
            : []),
        ],
      })
      footNodes.push(buyBox)
    } else {
      footNodes.push(
        h('div', {
          cls: 'bz-sync-unlock-foot-row',
          children: [
            h('span', { cls: 'bz-sync-mini', text: t('unlock.allOnLeft') }),
            ...(isChineseUI()
              ? [
                  h('button', {
                    cls: 'bz-sync-btn',
                    attr: { type: 'button', 'data-action': 'open-group' },
                    text: t('unlock.qqPromo'),
                    events: { click: () => this.ctx.host.openLink(qqGroupUrl()) },
                  }),
                ]
              : []),
          ],
        }),
      )
    }
    this.setFooter(footNodes)
  }

  private renderBodyOnly(): void {
    const { host, t } = this.ctx
    const view = buildLicView(host.getLicenseState(), { relicense: this.relicense }, t)
    const stateSpan = this.headingEl?.parentElement?.querySelector('.bz-sync-unlock-state')
    if (stateSpan) {
      stateSpan.textContent = view.paid ? t('unlock.activated') : ''
      stateSpan.classList.toggle('is-empty', !view.paid)
    }
    this.bodyEl.replaceChildren(
      h('div', { cls: 'bz-sync-unlock-intro', text: view.paid ? t('unlock.introPaid') : t('unlock.introFree') }),
      buildPlanCompareTable(t),
    )
    this.renderFoot(view)
  }

  private async activate(code: string): Promise<void> {
    if (this.busy) return
    this.busy = true
    this.msgText = ''
    this.msgOk = false
    try {
      const res = await this.ctx.host.activateLicense(code)
      if (res.ok) {
        this.relicense = false
        this.msgOk = true
        this.msgText = this.ctx.t('unlock.successInline')
        this.renderBodyOnly()
        this.opts.onActivated?.(res.snapshot)
      } else {
        this.msgOk = false
        this.msgText = res.message ?? this.ctx.t(ERR_KEY[res.fail ?? 'invalid'], res.vars)
        this.renderBodyOnly()
      }
    } finally {
      this.busy = false
    }
  }

  private async deactivate(): Promise<void> {
    await this.ctx.host.deactivateLicense()
    this.relicense = false
    this.msgText = ''
    this.msgOk = false
    this.renderBodyOnly()
  }

  private buy(): void {
    this.ctx.host.openLink(purchaseUrl(isChineseUI()))
  }

  private async copyGroup(): Promise<void> {
    try {
      await navigator.clipboard?.writeText(QQ_GROUP_NUMBER)
    } catch {
      /* 剪贴板不可用时仍给出群号提示 */
    }
    this.ctx.host.toast(this.ctx.t('lic.copyGroupOk', { num: QQ_GROUP_NUMBER }))
  }
}

export function openUnlockModal(ctx: PageCtx, options?: UnlockOptions): UnlockModal {
  const modal = new UnlockModal(ctx, options)
  ctx.openModal(modal)
  return modal
}
