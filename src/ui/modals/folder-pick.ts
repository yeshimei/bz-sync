/* ============================================================
 * bz sync · 库内文件夹选择弹窗（数据根目录 / 排除目录共用）
 *
 * 只能从库内选择：不提供路径输入框，名称/路径都不接受手写。
 * - single：单选一个文件夹（数据根目录）；可在当前选中的父目录下「新建子文件夹」；
 * - multi：多选（排除目录），只返回勾选的路径集合。
 * 纯逻辑（列目录 / 隐藏过滤）导出为纯函数，便于单测。
 * ============================================================ */

import type { App } from 'obsidian'

import { t } from '../../i18n'
import { h, type KitChild } from '../kit/h'
import { BzsModal } from '../kit/modal'

/** 库内全部文件夹路径（库相对、正斜杠、去首尾斜杠、排序）；不依赖 instanceof，便于测试替身 */
export function vaultFolderPaths(app: App): string[] {
  const vault = app?.vault as unknown as
    | { getAllLoadedFiles?: () => Array<{ path?: string; children?: unknown }> }
    | undefined
  if (!vault || typeof vault.getAllLoadedFiles !== 'function') return []
  const out = new Set<string>()
  for (const file of vault.getAllLoadedFiles() ?? []) {
    if (!file || typeof file.path !== 'string') continue
    // 只认文件夹（TFolder 有 children 数组）
    if (!('children' in (file as object))) continue
    const path = normalizeFolderPath(file.path)
    if (path) out.add(path)
  }
  return [...out].sort((a, b) => a.localeCompare(b))
}

/** 归一文件夹路径：反斜杠转正斜杠、去首尾斜杠；空串返回 '' */
export function normalizeFolderPath(raw: string): string {
  return String(raw).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

/** 是否是隐藏目录（任一段以 . 开头，例如 .obsidian / .trash） */
export function isHiddenFolder(path: string): boolean {
  const norm = normalizeFolderPath(path)
  if (!norm) return true
  return norm.split('/').some((segment) => segment.startsWith('.'))
}

/** 可选择的文件夹列表：过滤隐藏目录、合并必显项（当前值 / 已排除但已不存在的项），去重排序 */
export function folderChoices(app: App, include: readonly string[] = []): string[] {
  const out = new Set<string>()
  for (const path of vaultFolderPaths(app)) {
    if (!isHiddenFolder(path)) out.add(path)
  }
  for (const raw of include) {
    const path = normalizeFolderPath(raw)
    if (path) out.add(path)
  }
  return [...out].sort((a, b) => a.localeCompare(b))
}

export interface FolderPickResultOptions {
  heading: string
  mode: 'single' | 'multi'
  /** 当前值（single：已选目录；multi：已排除目录） */
  initial?: readonly string[]
  /** 确认按钮文案 */
  confirmLabel: string
  /** 新建子文件夹（由调用方注入 host.app.vault.createFolder）；不传则不显示新建区 */
  createFolder?: (path: string) => Promise<void>
  onConfirm: (paths: string[]) => void
  /** 关闭/取消（未确认）时回调 */
  onCancel?: () => void
}

let folderPickSeq = 0

export class FolderPickModal extends BzsModal {
  private readonly pick: FolderPickResultOptions
  private selected: Set<string>
  private single: string
  private createError = ''
  private creating = false

  constructor(app: App, options: FolderPickResultOptions) {
    super(app, {
      heading: options.heading,
      size: 'sm',
      closable: true,
      className: 'bz-sync-v2-modal bz-sync-folderpick-modal',
    })
    this.pick = options
    this.selected = new Set((options.initial ?? []).map(normalizeFolderPath).filter(Boolean))
    const first = [...this.selected][0]
    this.single = first ?? ''
  }

  protected override fillBody(): void {
    this.renderBody()
  }

  override onOpen(): void {
    super.onOpen()
    this.renderFooter()
  }

  override onClose(): void {
    super.onClose()
    if (!this.confirmed) this.pick.onCancel?.()
  }

  private confirmed = false

  private confirm(): void {
    if (this.pick.mode === 'single') {
      if (!this.single) return
      this.confirmed = true
      this.close()
      this.pick.onConfirm([this.single])
      return
    }
    this.confirmed = true
    this.close()
    this.pick.onConfirm([...this.selected].sort((a, b) => a.localeCompare(b)))
  }

  private cancel(): void {
    this.close()
  }

  private renderFooter(): void {
    this.setFooter([
      h('button', {
        cls: 'bz-sync-btn bz-sync-v-btn',
        attr: { type: 'button' },
        text: t('action.cancel'),
        events: { click: () => this.cancel() },
      }),
      h('button', {
        cls: 'bz-sync-btn bz-sync-v-btn bz-sync-v-primary',
        attr: { type: 'button', 'data-bz-folder-confirm': '1' },
        text: this.pick.confirmLabel,
        events: { click: () => this.confirm() },
      }),
    ])
  }

  private renderBody(): void {
    const include = this.pick.mode === 'single' ? [this.single] : [...this.selected]
    const choices = folderChoices(this.app, include)
    const rows: KitChild[] = []
    for (const path of choices) {
      const checked = this.pick.mode === 'single' ? path === this.single : this.selected.has(path)
      const exists = this.folderExists(path)
      const mark = h('span', { cls: 'bz-sync-folderpick-mark', text: this.pick.mode === 'single' ? (checked ? '●' : '○') : checked ? '☑' : '☐' })
      const row = h('button', {
        cls: ['bz-sync-folderpick-row', checked ? 'is-selected' : ''],
        attr: { type: 'button', 'data-bz-folder': path, 'aria-pressed': checked ? 'true' : 'false' },
        children: [
          mark,
          h('span', { cls: 'bz-sync-folderpick-path', text: path }),
          ...(exists ? [] : [h('span', { cls: 'bz-sync-folderpick-missing', text: t('folderPick.missing') })]),
        ],
        events: {
          click: () => {
            if (this.pick.mode === 'single') {
              this.single = path
            } else if (this.selected.has(path)) {
              this.selected.delete(path)
            } else {
              this.selected.add(path)
            }
            this.renderBody()
          },
        },
      })
      rows.push(row)
    }
    const list = h('div', { cls: 'bz-sync-folderpick-list' }, rows.length > 0 ? rows : [h('div', { cls: 'bz-sync-folderpick-empty', text: t('folderPick.empty') })])

    const children: KitChild[] = [
      h('div', { cls: 'bz-sync-folderpick-note', text: t('folderPick.note') }),
      list,
    ]

    if (typeof this.pick.createFolder === 'function') {
      const parent = this.pick.mode === 'single' ? this.single : ''
      const inputId = `bz-sync-folderpick-new-${++folderPickSeq}`
      const input = h('input', {
        cls: 'bz-sync-folderpick-input',
        attr: { id: inputId, type: 'text', placeholder: t('folderPick.newPlaceholder') },
      })
      const createBtn = h('button', {
        cls: 'bz-sync-btn bz-sync-v-btn',
        attr: { type: 'button', 'data-bz-folder-create': '1' },
        text: t('folderPick.newBtn'),
        events: {
          click: () => {
            void this.createSubfolder(parent, input.value)
          },
        },
      })
      children.push(
        h('div', { cls: 'bz-sync-folderpick-new' }, [
          h('div', {
            cls: 'bz-sync-folderpick-newhint',
            text: parent ? t('folderPick.newParent', { path: parent }) : t('folderPick.newRoot'),
          }),
          h('label', { cls: 'bz-sync-sr-only', attr: { for: inputId }, text: t('folderPick.newPlaceholder') }),
          h('div', { cls: 'bz-sync-folderpick-newrow' }, [input, createBtn]),
          ...(this.createError ? [h('div', { cls: 'bz-sync-folderpick-error', text: this.createError })] : []),
        ]),
      )
    }

    this.bodyEl.replaceChildren(...(children.filter(Boolean) as Array<string | Node>))
  }

  private folderExists(path: string): boolean {
    return vaultFolderPaths(this.app).includes(normalizeFolderPath(path))
  }

  /** 在 parent 下新建一层子文件夹（只接受单段名称，不接受带斜杠的整条路径）；成功后自动选中 */
  private async createSubfolder(parent: string, rawName: string): Promise<void> {
    if (this.creating) return
    const name = rawName.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!name || name.includes('/') || name === '.' || name === '..' || name.startsWith('.')) {
      this.createError = t('folderPick.newFailed')
      this.renderBody()
      return
    }
    const full = parent ? `${parent}/${name}` : name
    this.creating = true
    this.createError = ''
    try {
      await this.pick.createFolder?.(full)
      if (this.pick.mode === 'single') this.single = full
      else this.selected.add(full)
    } catch {
      this.createError = t('folderPick.newFailed')
    } finally {
      this.creating = false
      this.renderBody()
    }
  }
}
