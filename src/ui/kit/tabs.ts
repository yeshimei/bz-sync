/* ============================================================
 * bz sync · 分段 Tabs（弹窗 / 页内切换用）
 *
 * 与壳顶栏导航不是一回事：这里是控件级分段选择器，按钮形态。
 * ============================================================ */

import { h } from './h'
import { iconEl } from './buttons'

export interface TabOption {
  id: string
  label: string
  icon?: string
}

export interface SegmentedTabsOptions {
  options: readonly TabOption[]
  active: string
  onChange: (id: string) => void
}

export function segmentedTabs(opts: SegmentedTabsOptions): HTMLElement {
  const el = h('div', { cls: 'bz-sync-tabs', attr: { role: 'tablist' } })
  for (const option of opts.options) {
    const button = h(
      'button',
      {
        cls: ['bz-sync-tab', option.id === opts.active ? 'is-on' : undefined].filter(Boolean),
        attr: { type: 'button', role: 'tab', 'aria-selected': String(option.id === opts.active) },
        events: { click: () => opts.onChange(option.id) },
      },
      [option.icon ? iconEl(option.icon) : undefined, option.label],
    )
    el.append(button)
  }
  return el
}
