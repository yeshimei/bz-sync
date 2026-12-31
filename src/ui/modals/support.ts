/* ============================================================
 * bz sync · 支持作者弹窗
 *
 * 赞赏码（构建期内联 png dataurl，仅简中界面展示）+ 赞助/购买与 Star 出口，
 * 内嵌前 N 位支持者；「查看全部」打开独立名单弹窗（可由壳/支持页注入回调）。
 * ============================================================ */
import type { App } from 'obsidian'

import { REPO_URL, purchaseUrl } from '../../data/links'
import { isChineseUI, type TFn } from '../../i18n'
import type { SyncHost } from '../host'
import { BzsModal, button, empty, h, stack } from '../kit'
import { countPatrons, patronRow, PatronsModal } from './patrons'

import rewardCode from '../assets/reward-code.png'

/** 内嵌名单条数；超出走「查看全部」。 */
const INLINE_LIMIT = 5

export interface SupportModalOptions {
  host: SyncHost
  t: TFn
  /** 打开独立名单弹窗；缺省时本模块自行构造 PatronsModal。 */
  openPatrons?: () => void
}

export class SupportModal extends BzsModal {
  private readonly host: SyncHost
  private readonly t: TFn
  private readonly openPatrons?: () => void

  constructor(app: App, opts: SupportModalOptions) {
    super(app, { heading: opts.t('support.title'), size: 'md', sheet: true, sheetKind: 'support', className: 'bz-sync-v2-modal bz-sync-support-modal' })
    this.host = opts.host
    this.t = opts.t
    this.openPatrons = opts.openPatrons
  }

  protected override fillBody(): void {
    const isZh = isChineseUI()
    const patrons = this.host.patrons()
    const total = countPatrons(patrons)

    // 赞赏码仅简中：非简中界面购买入口走国际店，不展示本地收款码。
    if (isZh) {
      const reward = h('div', { cls: 'bz-sync-support-reward' }, [
        h('img', {
          cls: 'bz-sync-support-reward-img',
          attr: { src: rewardCode, alt: '' },
        }),
        h('span', { cls: 'bz-sync-sr-only', text: this.t('support.rewardAlt') }),
      ])
      this.bodyEl.append(reward)
    }

    const actions = h(
      'div',
      { cls: 'bz-sync-support-actions' },
      [
        button('plain', {
          label: this.t('support.sponsor'),
          onClick: () => this.host.openLink(purchaseUrl(isZh)),
        }),
        button('plain', {
          icon: 'star',
          label: this.t('support.star'),
          onClick: () => this.host.openLink(REPO_URL),
        }),
      ],
    )
    this.bodyEl.append(actions)

    const openPatrons =
      this.openPatrons ??
      (() => {
        PatronsModal.open(this.host.app, this.host, this.t)
      })

    const headerActions: HTMLElement[] = []
    if (total > 0) {
      headerActions.push(
        button('plain', {
          label: `${this.t('action.viewAll')} · ${total}`,
          onClick: () => openPatrons(),
        }),
      )
    }
    const listHeader = h(
      'div',
      { cls: 'bz-sync-card-h' },
      [
        h('div', { cls: 'bz-sync-card-title', text: this.t('support.list') }),
        ...headerActions,
      ],
    )
    this.bodyEl.append(listHeader)

    if (patrons.length === 0) {
      this.bodyEl.append(empty({ icon: 'heart', title: this.t('patrons.empty') }))
      return
    }
    this.bodyEl.append(stack(patrons.slice(0, INLINE_LIMIT).map((item) => patronRow(item, this.t))))
  }

  override onOpen(): void {
    super.onOpen()
    this.setFooter([
      button('primary', {
        label: this.t('support.done'),
        onClick: () => this.close(),
      }),
    ])
  }
}
