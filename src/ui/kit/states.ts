/* ============================================================
 * bz sync · 空态 / 骨架 / 错误态 / Toast
 * ============================================================ */

import { h, type Cls, type KitChild } from './h'
import { iconEl } from './buttons'

export interface EmptyOptions {
  icon?: string
  title: string
  actions?: readonly KitChild[]
}

/** 空态：图标 + 标题（不设副描述），可选动作。 */
export function empty(opts: EmptyOptions): HTMLElement {
  const children: KitChild[] = []
  if (opts.icon) children.push(iconEl(opts.icon, 'bz-sync-empty-icon'))
  children.push(h('div', { cls: 'bz-sync-empty-t', text: opts.title }))
  if (opts.actions?.length) children.push(...opts.actions)
  return h('div', { cls: 'bz-sync-empty', children })
}

/** 单块骨架条。 */
export function skeleton(cls?: Cls): HTMLElement {
  return h('div', { cls: ['bz-sync-skel', cls].filter(Boolean) })
}

/** 一组骨架行（占位加载用）。 */
export function skeletonLines(count: number): HTMLElement {
  const lines: KitChild[] = []
  for (let i = 0; i < count; i += 1) {
    lines.push(skeleton(i === 0 ? 'bz-sync-skel-line-lg' : 'bz-sync-skel-line'))
  }
  return h('div', { cls: 'bz-sync-stack', children: lines })
}

export interface ErrorBoxOptions {
  message: string
  retryLabel?: string
  onRetry?: () => void
}

/** 错误态：提示 + 可选重试。 */
export function errorBox(opts: ErrorBoxOptions): HTMLElement {
  const children: KitChild[] = [h('div', { cls: 'bz-sync-error-t', text: opts.message })]
  if (opts.retryLabel && opts.onRetry) {
    children.push(
      h('button', {
        cls: 'bz-sync-btn bz-sync-btn-plain',
        attr: { type: 'button' },
        events: { click: () => opts.onRetry?.() },
        text: opts.retryLabel,
      }),
    )
  }
  return h('div', { cls: 'bz-sync-error-box', children })
}

/** 轻提示：挂到壳根节点，到时自动移除。 */
export function showToast(parent: HTMLElement, message: string, icon?: string, timeoutMs = 2600): void {
  const children: KitChild[] = []
  if (icon) children.push(iconEl(icon))
  children.push(message)
  const toast = h('div', { cls: 'bz-sync-toast', children })
  parent.append(toast)
  window.setTimeout(() => {
    toast.remove()
  }, timeoutMs)
}
