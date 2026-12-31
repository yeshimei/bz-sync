/* ============================================================
 * 「查看功能对照」3 列紧凑对照表（reader overlayUnlock 结构 1:1）
 *
 * 三组 15 行 + 合计行（free=7 / pro=15），窄屏与宽屏同一份 DOM，
 * 列宽由 --pcol 控制（桌面 96px，body.is-mobile 66px）。
 * ============================================================ */

import { h, iconEl } from './kit'
import type { TFn } from '../i18n'
import { planCompareModel } from './lic-model'
import type { PlanCell } from '../license/plan'

function cellEl(cell: PlanCell, pro: boolean, t: TFn): HTMLElement {
  const cls = ['bz-sync-c', pro ? 'pro' : ''].filter(Boolean).join(' ')
  if (cell === 'yes') {
    return h('i', { cls: `${cls} y`, children: [iconEl('check')] })
  }
  if (cell === 'part') {
    return h('i', { cls: `${cls} p`, text: t('unlock.part') })
  }
  return h('i', { cls: `${cls} n` })
}

export function buildPlanCompareTable(t: TFn): HTMLElement {
  const m = planCompareModel(t)

  const head = h('div', {
    cls: 'bz-sync-plan-head',
    children: [
      h('span', { text: t('unlock.colFeature') }),
      h('i', {
        cls: 'bz-sync-c',
        children: [
          h('span', { text: t('lic.base') }),
          h('small', { text: t('unlock.colFreeSub') }),
        ],
      }),
      h('i', {
        cls: 'bz-sync-c pro',
        children: [
          h('span', { text: t('lic.pro') }),
          h('small', { text: t('unlock.colProSub') }),
        ],
      }),
    ],
  })

  const groupRows: HTMLElement[] = []
  for (const g of m.groups) {
    groupRows.push(
      h('div', {
        cls: 'bz-sync-plan-row is-group',
        children: [
          h('span', { text: g.title }),
          h('i', { cls: 'bz-sync-c pro' }),
          h('i', { cls: 'bz-sync-c pro' }),
        ],
      }),
    )
    for (const r of g.rows) {
      groupRows.push(
        h('div', {
          cls: 'bz-sync-plan-row',
          attr: { 'data-plan-row': r.key },
          children: [
            h('span', {
              cls: 'bz-sync-plabel',
              children: [r.title, ...(r.note ? [h('em', { text: r.note })] : [])],
            }),
            cellEl(r.freeCell, false, t),
            cellEl(r.proCell, true, t),
          ],
        }),
      )
    }
  }

  const totalRow = h('div', {
    cls: 'bz-sync-plan-row is-total',
    children: [
      h('span', { text: t('unlock.total') }),
      h('i', {
        cls: 'bz-sync-c',
        children: [h('b', { text: String(m.totals.free) }), h('em', { text: t('unlock.unit') })],
      }),
      h('i', {
        cls: 'bz-sync-c pro',
        children: [h('b', { text: String(m.totals.pro) }), h('em', { text: t('unlock.unit') })],
      }),
    ],
  })

  return h('div', { cls: 'bz-sync-unlock', children: [head, h('div', { cls: 'bz-sync-plan', children: [...groupRows, totalRow] })] })
}
