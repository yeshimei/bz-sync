/* ============================================================
 * bz sync · 列表行 / 设置行
 *
 * 通用行：leading + 主区（标题 / 副文）+ 右侧动作区。
 * 设置行：左文案 + 右控件（开关 / 输入…），整行不做点击。
 * ============================================================ */

import { h, type Cls, type KitChild } from './h'

export interface RowOptions {
  cls?: Cls
  leading?: KitChild
  title?: string
  meta?: string
  actions?: readonly KitChild[]
  children?: readonly KitChild[]
}

export function row(opts: RowOptions): HTMLElement {
  const main = h('div', { cls: 'bz-sync-row-main' })
  if (typeof opts.title === 'string' && opts.title) {
    main.append(h('div', { cls: 'bz-sync-row-title', text: opts.title }))
  }
  if (typeof opts.meta === 'string' && opts.meta) {
    main.append(h('div', { cls: 'bz-sync-row-meta', text: opts.meta }))
  }
  if (opts.children) {
    for (const child of opts.children) {
      if (child === null || child === undefined || child === false) continue
      main.append(child)
    }
  }

  const children: KitChild[] = []
  if (opts.leading) children.push(opts.leading)
  children.push(main)
  if (opts.actions?.length) children.push(h('div', { cls: 'bz-sync-row-actions', children: opts.actions }))

  return h('div', { cls: ['bz-sync-row', opts.cls].filter(Boolean), children })
}

export interface SettingRowOptions {
  cls?: Cls
  title: string
  desc?: string
  control: KitChild
}

/** 设置行：标题 + 副文在左，控件在右。 */
export function settingRow(opts: SettingRowOptions): HTMLElement {
  const main = h('div', { cls: 'bz-sync-row-main' })
  main.append(h('div', { cls: 'bz-sync-row-title', text: opts.title }))
  if (typeof opts.desc === 'string' && opts.desc) {
    main.append(h('div', { cls: 'bz-sync-row-meta', text: opts.desc }))
  }
  return h('div', { cls: ['bz-sync-set-row', opts.cls].filter(Boolean), children: [main, opts.control] })
}
