/* ============================================================
 * bz sync · 弹窗基类
 *
 * 统一壳：遮罩层 + 卡片 + 头部（标题 + 关闭钮）+ 正文 + 底部按钮区。
 * 关闭路径：Esc、点遮罩、右上角关闭钮（closable=false 时全部禁用）。
 * 危险确认变体：红点点缀 + 危险主按钮。
 *
 * 子类重写 fillBody() 填正文；底部按钮用 setFooter() 给。
 * ============================================================ */

import { Modal, type App } from 'obsidian'

import { t } from '../../i18n'
import { h, type KitChild } from './h'
import { iconButton } from './buttons'

export type ModalSize = 'sm' | 'md' | 'lg'

export interface BzsModalOptions {
  /** 头部文案 */
  heading: string
  size?: ModalSize
  /** 是否允许 Esc / 遮罩 / 关闭钮关闭（危险流程中可锁） */
  closable?: boolean
  /** 底部按钮区（也可后续 setFooter） */
  footer?: readonly KitChild[]
  /** 移动端（body.is-mobile）底部抽屉变体：公告 / 更新日志走这套，其余弹窗保持居中卡 */
  sheet?: boolean
  /** 抽屉体型标记（如公告 / 更新日志），配合 sheet 挂到卡片上 */
  sheetKind?: string
}

const SIZE_CLS: Record<ModalSize, string> = {
  sm: 'bz-sync-modal-sm',
  md: 'bz-sync-modal-md',
  lg: 'bz-sync-modal-lg',
}

export class BzsModal extends Modal {
  protected readonly options: BzsModalOptions
  protected cardEl!: HTMLElement
  protected bodyEl!: HTMLElement
  protected footerEl!: HTMLElement
  private readonly closable: boolean

  constructor(app: App, options: BzsModalOptions) {
    super(app)
    this.options = options
    this.closable = options.closable !== false
  }

  override onOpen(): void {
    const layer = this.containerEl
    layer.classList.add('bz-sync-modal-layer')
    if (this.options.sheet) layer.classList.add('bz-sync-sheet-layer')

    const closeBtn = this.closable
      ? iconButton('x', { label: t('action.close'), onClick: () => this.closeRequested() })
      : undefined

    const header = h('div', {
      cls: 'bz-sync-modal-h',
      children: [
        h('div', { cls: 'bz-sync-modal-title', text: this.options.heading }),
        ...(closeBtn ? [closeBtn] : []),
      ],
    })

    this.bodyEl = h('div', { cls: 'bz-sync-modal-b' })
    this.footerEl = h('div', { cls: 'bz-sync-modal-f' })

    this.cardEl = h('div', {
      cls: [
        'bz-sync-modal',
        SIZE_CLS[this.options.size ?? 'md'],
        ...(this.options.sheetKind ? [this.options.sheetKind] : []),
      ],
      children: [header, this.bodyEl, this.footerEl],
    })
    layer.append(this.cardEl)

    this.fillBody()
    if (this.options.footer) this.setFooter(this.options.footer)

    if (this.closable) {
      layer.addEventListener('click', (event) => {
        if (event.target === layer) this.closeRequested()
      })
      layer.addEventListener('keydown', this.onKeyDown)
    }
  }

  override onClose(): void {
    this.containerEl.removeEventListener('keydown', this.onKeyDown)
    this.containerEl.replaceChildren()
  }

  /** 子类填正文：直接往 this.bodyEl 里挂节点。 */
  protected fillBody(): void {}

  /** 替换底部按钮区。 */
  protected setFooter(children: readonly KitChild[]): void {
    const nodes = children.filter((child): child is string | Node => child !== null && child !== undefined && child !== false)
    this.footerEl.replaceChildren(...nodes)
  }

  protected closeRequested(): void {
    this.close()
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      this.closeRequested()
    }
  }
}

export interface ConfirmDangerOptions {
  heading: string
  description: string
  confirmLabel: string
  cancelLabel: string
  onConfirm: () => void
}

/** 危险确认弹窗：红点 + 说明 + 取消 / 危险确定。 */
export class ConfirmDangerModal extends BzsModal {
  private readonly confirmOptions: ConfirmDangerOptions

  constructor(app: App, options: ConfirmDangerOptions) {
    super(app, { heading: options.heading, size: 'sm', closable: true })
    this.confirmOptions = options
  }

  protected override fillBody(): void {
    this.bodyEl.append(
      h('div', {
        cls: 'bz-sync-modal-desc-row',
        children: [
          h('span', { cls: 'bz-sync-dot bz-sync-dot-danger' }),
          h('div', { cls: 'bz-sync-modal-desc', text: this.confirmOptions.description }),
        ],
      }),
    )
  }

  override onOpen(): void {
    super.onOpen()
    this.setFooter([
      h('button', {
        cls: 'bz-sync-btn bz-sync-btn-ghost',
        attr: { type: 'button' },
        events: { click: () => this.close() },
        text: this.confirmOptions.cancelLabel,
      }),
      h('button', {
        cls: 'bz-sync-btn bz-sync-btn-danger',
        attr: { type: 'button' },
        events: {
          click: () => {
            this.confirmOptions.onConfirm()
            this.close()
          },
        },
        text: this.confirmOptions.confirmLabel,
      }),
    ])
  }
}
