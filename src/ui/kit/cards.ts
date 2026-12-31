/* ============================================================
 * bz sync · 卡片 / 堆叠 / 统计块
 * ============================================================ */

import { h, type Cls, type KitChild } from './h'

export interface CardOptions {
  cls?: Cls
  children?: readonly KitChild[]
}

export function card(opts: CardOptions = {}): HTMLElement {
  return h('div', { cls: ['bz-sync-card', opts.cls].filter(Boolean), children: opts.children })
}

/** 卡片头：标题在左，动作在右。 */
export function cardHeader(title: string, actions?: readonly KitChild[]): HTMLElement {
  const children: KitChild[] = [h('div', { cls: 'bz-sync-card-title', text: title })]
  if (actions?.length) children.push(h('div', { cls: 'bz-sync-row-actions', children: actions }))
  return h('div', { cls: 'bz-sync-card-h', children })
}

/** 纵向堆叠（卡片内行与行之间的间距容器）。 */
export function stack(children: readonly KitChild[], cls?: string): HTMLElement {
  return h('div', { cls: ['bz-sync-stack', cls].filter(Boolean), children })
}

export interface StatOptions {
  label: string
  value: string
  sub?: string
  cls?: Cls
}

/** 单块统计数字；放进 statGrid 并排。数字与副文（如「1 已连接」）同一行基线排列。 */
export function stat(opts: StatOptions): HTMLElement {
  const numChildren: KitChild[] = [h('span', { text: opts.value })]
  if (typeof opts.sub === 'string' && opts.sub) {
    numChildren.push(h('span', { cls: 'bz-sync-stat-sub', text: opts.sub }))
  }
  return h('div', {
    cls: ['bz-sync-stat', opts.cls].filter(Boolean),
    children: [
      h('div', { cls: 'bz-sync-row-meta', text: opts.label }),
      h('div', { cls: 'bz-sync-stat-num', children: numChildren }),
    ],
  })
}

/** 统计块网格（桌面三列，移动端由样式折叠）。 */
export function statGrid(children: readonly KitChild[]): HTMLElement {
  return h('div', { cls: 'bz-sync-stat-grid', children })
}
