/* ============================================================
 * bz sync · 按钮
 *
 * 变体：primary / ink / plain / danger / ghost；尺寸 lg。
 * 图标按钮：图标走 Obsidian setIcon（lucide 名），可读名用
 * 视觉隐藏文本承载（审核门禁不允许在 DOM 上写 title / aria-label）。
 * ============================================================ */

import { setIcon } from 'obsidian'

import { h, type Cls, type KitChild } from './h'

export type ButtonVariant = 'primary' | 'ink' | 'plain' | 'danger' | 'ghost'

export interface ButtonOptions {
  /** 追加 class（除变体之外） */
  cls?: Cls
  /** 按钮文案 */
  label?: string
  /** lucide 图标名（可选，图标在文案前） */
  icon?: string
  disabled?: boolean
  /** 额外属性（data-* / role …） */
  attr?: Record<string, string>
  onClick?: (event: Event) => void
  children?: readonly KitChild[]
}

const VARIANT_CLS: Record<ButtonVariant, string> = {
  primary: 'bz-sync-btn-primary',
  ink: 'bz-sync-btn-ink',
  plain: 'bz-sync-btn-plain',
  danger: 'bz-sync-btn-danger',
  ghost: 'bz-sync-btn-ghost',
}

/** 生成一个 lucide 图标节点。 */
export function iconEl(name: string, cls?: Cls): HTMLElement {
  const wrap = h('span', { cls: ['bz-sync-icon', cls].filter(Boolean) })
  setIcon(wrap, name)
  return wrap
}

export function button(variant: ButtonVariant, opts: ButtonOptions = {}): HTMLButtonElement {
  const children: KitChild[] = []
  if (opts.icon) children.push(iconEl(opts.icon))
  if (typeof opts.label === 'string' && opts.label) children.push(opts.label)
  if (opts.children) children.push(...opts.children)

  const el = h('button', {
    cls: ['bz-sync-btn', VARIANT_CLS[variant], opts.cls].filter(Boolean),
    attr: { type: 'button', ...opts.attr },
    events: opts.onClick ? { click: opts.onClick } : undefined,
    children,
  })
  if (opts.disabled) el.disabled = true
  return el
}

/** 次要按钮封装：ink 变体的常用别名。 */
export function inkButton(opts: ButtonOptions): HTMLButtonElement {
  return button('ink', opts)
}

export interface IconButtonOptions {
  cls?: Cls
  /** 可读名（视觉隐藏文本；同时用于无障碍命名） */
  label: string
  disabled?: boolean
  attr?: Record<string, string>
  onClick?: (event: Event) => void
}

/** 方形图标按钮：图标 + 视觉隐藏文本，不写 title / aria-label。 */
export function iconButton(name: string, opts: IconButtonOptions): HTMLButtonElement {
  return h(
    'button',
    {
      cls: ['bz-sync-icon-btn', opts.cls].filter(Boolean),
      attr: { type: 'button', ...opts.attr },
      events: opts.onClick ? { click: opts.onClick } : undefined,
      children: [
        iconEl(name),
        h('span', { cls: 'bz-sync-sr-only', text: opts.label }),
      ],
    },
  )
}
