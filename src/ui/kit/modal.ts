/* ============================================================
 * bz sync · 弹窗基类
 *
 * 统一壳：遮罩层 + 卡片 + 头部（标题 + 关闭钮）+ 正文 + 底部按钮区。
 * 关闭路径：Esc、点遮罩、右上角关闭钮（closable=false 时全部禁用）。
 *
 * 六插件统一弹窗（公告 / 更新日志 / 支持作者）：
 * - 传 sheet: true 后 DOM 与内容结构桌面 / 移动端完全一致；
 * - 桌面端为居中弹窗，移动端（body.is-mobile）为贴底抽屉；
 * - 把手仅移动端显示，底栏背景透明且无独立色带。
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
  /** 六插件统一形态：移动端底部抽屉、桌面居中弹窗（DOM 完全相同） */
  sheet?: boolean
  /** sheet 类别（announcement / changelog / support 等），供高度与细节样式区分 */
  sheetKind?: string
  /** 追加到卡片根节点上的自定义类名 */
  className?: string | readonly string[]
  /** 移动端全屏子页形态（冲突解决、版本预览、存储编辑等复杂表单） */
  fullMobile?: boolean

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
  protected headingEl: HTMLElement | null = null
  private readonly closable: boolean

  constructor(app: App, options: BzsModalOptions) {
    super(app)
    this.options = options
    this.closable = options.closable !== false
  }

  override onOpen(): void {
    const layer = this.containerEl
    layer.classList.add('bz-sync-modal-layer')
    if (this.options.sheet) {
      layer.classList.add('bz-sync-sheet-layer')
      if (this.options.sheetKind) layer.classList.add(`bz-sync-sheet-${this.options.sheetKind}`)
    }
    if (this.options.fullMobile) layer.classList.add('bz-sync-full-m-layer')


    const closeBtn = this.closable
      ? iconButton('x', { label: t('action.close'), onClick: () => this.closeRequested() })
      : undefined

    this.headingEl = h('div', { cls: 'bz-sync-modal-title', text: this.options.heading })

    const header = h('div', {
      cls: 'bz-sync-modal-h',
      children: [
        this.headingEl,
        ...(closeBtn ? [closeBtn] : []),
      ],
    })

    this.bodyEl = h('div', { cls: 'bz-sync-modal-b' })
    this.footerEl = h('div', { cls: 'bz-sync-modal-f' })
    this.refreshFooterState()

    const clsOpt = this.options.className
    const extraCls: string[] = typeof clsOpt === 'string' ? [clsOpt] : clsOpt ? Array.from(clsOpt) : []

    const children: KitChild[] = []
    if (this.options.sheet) {
      children.push(h('div', { cls: 'bz-sync-sheet-handle', attr: { 'aria-hidden': 'true' } }))
    }
    children.push(header, this.bodyEl, this.footerEl)

    this.cardEl = h('div', {
      cls: [
        'bz-sync-modal',
        SIZE_CLS[this.options.size ?? 'md'],
        ...(this.options.sheet ? ['bz-sync-sheet'] : []),
        ...(this.options.fullMobile ? ['bz-sync-modal-full-m'] : []),
        ...extraCls,
      ],
      children,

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

  /** 更新标题文案（如异步加载完成后换标题）。 */
  protected setHeading(text: string): void {
    if (this.headingEl) this.headingEl.textContent = text
  }

  /** 替换底部按钮区；无内容时隐藏底栏，避免残留空白色带。 */
  protected setFooter(children: readonly KitChild[]): void {
    const nodes = children.filter((child): child is string | Node => child !== null && child !== undefined && child !== false)
    this.footerEl.replaceChildren(...nodes)
    this.refreshFooterState()
  }

  private refreshFooterState(): void {
    this.footerEl.classList.toggle('is-empty', this.footerEl.childNodes.length === 0)
    this.footerEl.classList.toggle('is-sheet-foot', this.options.sheet === true)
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
    super(app, { heading: options.heading, size: 'sm', closable: true, className: 'bz-sync-v2-modal' })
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
        cls: 'bz-sync-btn bz-sync-v-btn',
        attr: { type: 'button' },
        events: { click: () => this.close() },
        text: this.confirmOptions.cancelLabel,
      }),
      h('button', {
        cls: 'bz-sync-btn bz-sync-v-btn bz-sync-v-danger-solid',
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
