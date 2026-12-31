/* ============================================================
 * bz sync · 支持者名单弹窗（独立）
 *
 * 数据来自 host.patrons()：展示名 customName 优先、日期倒序（数据层已排），
 * 计数按展示名去重。空态只留标题；长列表在弹窗正文内滚动。
 * ============================================================ */
import type { App } from 'obsidian'

import { patronDisplayName, type Patron } from '../../data/patrons'
import { formatRewardDate } from '../../data/links'
import type { TFn } from '../../i18n'
import type { SyncHost } from '../host'
import { BzsModal, chip, empty, h, row, stack } from '../kit'

export interface PatronsModalOptions {
  host: SyncHost
  t: TFn
}

/** 条目金额徽章：数据层缺省档位标识 `patron` 翻成中文/英文档位名，其余原样展示。 */
function amountLabel(patron: Patron, t: TFn): string {
  return patron.amount === 'patron' ? t('patron.amountPatron') : patron.amount
}

/** 单条支持者行：名称 + 留言副文；右侧金额徽章 + 日期。 */
export function patronRow(patron: Patron, t: TFn): HTMLElement {
  const name = patronDisplayName(patron)
  const amount = amountLabel(patron, t)
  const date = patron.date ? formatRewardDate(patron.date) : ''
  return row({
    title: name,
    meta: patron.message || undefined,
    actions: [
      amount ? chip(amount) : null,
      date ? h('span', { cls: 'bz-sync-row-meta', text: date }) : null,
    ],
  })
}

/** 去重计数：按展示名。 */
export function countPatrons(patrons: readonly Patron[]): number {
  return new Set(patrons.map((item) => patronDisplayName(item))).size
}

export class PatronsModal extends BzsModal {
  private readonly host: SyncHost
  private readonly t: TFn

  constructor(app: App, opts: PatronsModalOptions) {
    super(app, { heading: opts.t('patrons.title'), size: 'md', className: 'bz-sync-patrons-modal' })
    this.host = opts.host
    this.t = opts.t
  }

  /** 壳 / 支持作者弹窗「查看全部」统一入口：构造并打开名单弹窗。 */
  static open(app: App, host: SyncHost, t: TFn): void {
    new PatronsModal(app, { host, t }).open()
  }

  protected override fillBody(): void {
    const patrons = this.host.patrons()
    if (patrons.length === 0) {
      this.bodyEl.append(empty({ icon: 'heart', title: this.t('patrons.empty') }))
      return
    }
    this.bodyEl.append(stack(patrons.map((item) => patronRow(item, this.t))))
  }

  override onOpen(): void {
    super.onOpen()
    this.setFooter([
      h('button', {
        cls: 'bz-sync-btn bz-sync-btn-ghost',
        attr: { type: 'button' },
        events: { click: () => this.close() },
        text: this.t('action.close'),
      }),
    ])
  }
}
