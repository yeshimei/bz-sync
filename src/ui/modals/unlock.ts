/* ============================================================
 * 解锁 / 激活弹窗（src/ui/modals/unlock.ts）
 *
 * 输入态 → host.activateLicense(code)；按失败原因分别给文案与出路；
 * 成功态展示成功圆标 + 文案。功能对照表只读 plan.ts，不另写阈值。
 *
 * 调用签名：
 *   openUnlockModal(ctx, opts?) → UnlockModal
 *   opts.onActivated?(snapshot)：激活成功回调（页面据此刷新）
 * ============================================================ */

import { BzsModal, button, clear, field, h, iconEl, type FieldHandle } from '../kit'
import type { PageCtx } from '../contract'
import type { ActivateResult, EntitlementSnapshot, FailReason } from '../../license/entitlement'
import { PLAN_GROUPS, PLAN_TABLE, type PlanCell, type PlanRow } from '../../license/plan'
import { purchaseUrl } from '../../data/links'
import { isChineseUI, type TFn } from '../../i18n'

export interface UnlockOptions {
  /** 激活成功回调（页面刷新 / 跳走由壳决定）。 */
  onActivated?: (snapshot: EntitlementSnapshot) => void
}

type UnlockState = 'input' | 'success'

const ERR_KEY: Record<FailReason, string> = {
  empty: 'unlock.err.empty',
  format: 'unlock.err.format',
  invalid: 'unlock.err.invalid',
  offline: 'unlock.err.offline',
  revoked: 'unlock.err.revoked',
  expired: 'unlock.err.expired',
  limit: 'unlock.err.limit',
  env: 'unlock.err.env',
  busy: 'unlock.err.env',
}

/** 对照表行（按 PLAN_GROUPS 顺序展开，行键必须在 PLAN_TABLE 中）。 */
function planRows(): PlanRow[] {
  return PLAN_GROUPS.flatMap((group) =>
    group.rows
      .map((key) => PLAN_TABLE.find((row) => row.key === key))
      .filter((row): row is PlanRow => Boolean(row)),
  )
}

function planCell(cell: PlanCell, row: PlanRow, col: 'free' | 'pro', t: TFn): HTMLElement {
  if (cell === 'yes') {
    return h('span', { cls: 'bz-sync-plan-yes' }, [iconEl('check')])
  }
  if (cell === 'part') {
    const i18nKey = `part.${row.key}`
    const i18nText = t(i18nKey)
    const note = col === 'free' ? row.freeNote : row.proNote
    const label = i18nText !== i18nKey ? i18nText : note ?? ''
    return h('span', { cls: 'bz-sync-plan-part', text: label })
  }
  return h('span', { cls: 'bz-sync-plan-no', text: '—' })
}

/**
 * 功能对照表：宽版为三列表格；<720px 由 CSS 切到纵向卡片。
 * 表格与卡片两份 DOM 同源，行数据只取 plan.ts。
 */
export function renderPlanCompare(t: TFn): HTMLElement {
  const rows = planRows()

  const head = h('tr', {}, [
    h('th', { cls: 'l', text: t('unlock.planCompare') }),
    h('th', { text: t('license.free') }),
    h('th', { text: t('license.pro') }),
  ])

  const body = rows.map((row) =>
    h('tr', {}, [
      h('td', { cls: 'l', text: t(`plan.${row.key}`) }),
      h('td', {}, [planCell(row.free, row, 'free', t)]),
      h('td', {}, [planCell(row.pro, row, 'pro', t)]),
    ]),
  )

  const table = h('table', { cls: 'bz-sync-plan' }, [h('thead', {}, [head]), h('tbody', {}, body)])

  const cards = rows.map((row) =>
    h('div', { cls: 'bz-sync-plan-card' }, [
      h('div', { cls: 'bz-sync-plan-card-name', text: t(`plan.${row.key}`) }),
      h('div', { cls: 'bz-sync-plan-card-cols' }, [
        h('span', { cls: 'bz-sync-plan-card-col' }, [
          h('span', { cls: 'bz-sync-plan-card-col-label', text: t('license.free') }),
          planCell(row.free, row, 'free', t),
        ]),
        h('span', { cls: 'bz-sync-plan-card-col' }, [
          h('span', { cls: 'bz-sync-plan-card-col-label', text: t('license.pro') }),
          planCell(row.pro, row, 'pro', t),
        ]),
      ]),
    ]),
  )

  return h('div', { cls: 'bz-sync-plan-wrap' }, [table, h('div', { cls: 'bz-sync-plan-cards' }, cards)])
}

export class UnlockModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly opts: UnlockOptions
  private field: FieldHandle | null = null
  private state: UnlockState = 'input'
  private submitting = false

  constructor(ctx: PageCtx, options?: UnlockOptions) {
    super(ctx.app, { heading: ctx.t('unlock.title'), size: 'lg' })
    this.ctx = ctx
    this.opts = options ?? {}
  }

  protected override fillBody(): void {
    this.renderBody()
    this.renderFooter()
  }

  private renderBody(): void {
    clear(this.bodyEl)
    const t = this.ctx.t

    if (this.state === 'success') {
      this.bodyEl.append(
        h('div', {
          cls: 'bz-sync-unlock-success',
          children: [
            h('span', { cls: 'bz-sync-unlock-success-badge' }, [iconEl('check')]),
            h('div', { cls: 'bz-sync-card-title', text: t('unlock.success') }),
            h('div', { cls: 'bz-sync-row-meta', text: t('unlock.welcome') }),
          ],
        }),
      )
      return
    }

    this.field = field({
      label: t('unlock.codeLabel'),
      mono: true,
      placeholder: t('unlock.placeholder'),
      onEnter: () => void this.submit(),
    })
    this.bodyEl.append(this.field.root, renderPlanCompare(t))
  }

  private renderFooter(): void {
    const t = this.ctx.t

    if (this.state === 'success') {
      this.setFooter([
        button('primary', { label: t('action.close'), onClick: () => this.close() }),
      ])
      return
    }

    this.setFooter([
      button('ghost', {
        label: t('unlock.buy'),
        onClick: () => this.ctx.host.openLink(purchaseUrl(isChineseUI())),
      }),
      button('primary', {
        label: t('unlock.activate'),
        disabled: this.submitting,
        onClick: () => void this.submit(),
      }),
    ])
  }

  private showError(reason: FailReason): void {
    this.field?.setError(this.ctx.t(ERR_KEY[reason] ?? 'unlock.err.env'))
  }

  private async submit(): Promise<void> {
    if (this.submitting || this.state === 'success') return
    const code = this.field?.input.value.trim() ?? ''
    if (!code) {
      this.showError('empty')
      return
    }

    this.submitting = true
    this.renderFooter()
    const result: ActivateResult = await this.ctx.host.activateLicense(code)
    this.submitting = false

    if (result.ok) {
      this.state = 'success'
      this.renderBody()
      this.renderFooter()
      this.opts.onActivated?.(result.snapshot)
      return
    }

    this.showError(result.fail ?? 'env')
    this.renderFooter()
  }
}

/** 供壳 / 其他页面直接调用：构造并打开解锁弹窗。 */
export function openUnlockModal(ctx: PageCtx, options?: UnlockOptions): UnlockModal {
  const modal = new UnlockModal(ctx, options)
  ctx.openModal(modal)
  return modal
}
