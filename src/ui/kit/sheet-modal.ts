/* ============================================================
 * bz sync · 统一纸面弹窗基类（公告 / 更新日志 / 支持作者）
 *
 * 与其余五插件同一套 DOM 骨架与动线：桌面居中、手机底部抽屉；
 * 遮罩点击 / ESC / 右上关闭；不可关闭公告由子类传 closable:false 锁死。
 * 通用 BzsModal 仍服务其余设置类弹窗，这里只给三个对外弹窗使用。
 * ============================================================ */
import { Modal, type App } from 'obsidian'

import { h } from './h'

export interface SheetModalOptions {
  /** 卡片类名 */
  cardClass: string
  /** 读屏标题 */
  label: string
  /** 是否允许关闭（默认 true） */
  closable?: boolean
  /** 是否走手机底部抽屉 */
  sheet?: boolean
}

export abstract class SheetModal extends Modal {
  protected cardEl!: HTMLElement
  private readonly closable: boolean
  private readonly sheet: boolean
  private readonly cardClass: string
  private readonly label: string

  constructor(app: App, options: SheetModalOptions) {
    super(app)
    this.cardClass = options.cardClass
    this.label = options.label
    this.closable = options.closable !== false
    this.sheet = options.sheet !== false
  }

  override onOpen(): void {
    const layer = this.containerEl
    layer.classList.add('bz-sync-modal-layer')
    if (this.sheet) layer.classList.add('bz-sync-sheet-layer')
    this.cardEl = h('section', {
      cls: this.cardClass,
      attr: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'bz-sync-sheet-title' },
    })
    layer.append(this.cardEl)
    this.fill(this.cardEl)
    this.cardEl.append(h('span', { cls: 'bz-sync-sr-only', attr: { id: 'bz-sync-sheet-title' }, text: this.label }))
    if (this.closable) {
      layer.addEventListener('click', (event) => {
        if (event.target === layer) this.close()
      })
      layer.addEventListener('keydown', (event) => this.onKeyDown(event))
    }
  }

  override onClose(): void {
    this.containerEl.removeEventListener('keydown', this.onKeyDown)
    this.containerEl.classList.remove('bz-sync-sheet-layer', 'bz-sync-modal-layer')
    this.containerEl.replaceChildren()
  }

  protected abstract fill(card: HTMLElement): void

  protected closeRequested(): void {
    if (this.closable) this.close()
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      this.closeRequested()
    }
  }
}
