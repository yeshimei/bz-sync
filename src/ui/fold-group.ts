/* ============================================================
 * bz sync · 非授权设置折叠组 DOM（原型 foldGroup 1:1）
 *
 * - 组头：图标 + 标题（serif）+ 当前值摘要 + 项数 + chevron；
 * - 收起 grid-template-rows: 0fr → 展开 1fr，切换 is-open / bz-sync-open；
 * - 项数直接按 foldpad 内真实行（bz-sync-vsetrow / bz-sync-vstackfield /
 *   bz-sync-vlistrow）数量统计，保证计数与实际行数永远一致。
 * ============================================================ */

import { h, iconEl } from './kit'

export const FOLD_ROW_SELECTOR_CLASSES = ['bz-sync-vsetrow', 'bz-sync-vstackfield'] as const

export function countFoldRows(padEl: HTMLElement): number {
  return Array.from(padEl.children).filter((child) =>
    FOLD_ROW_SELECTOR_CLASSES.some((cls) => child.classList.contains(cls)),
  ).length
}

export interface FoldGroupOptions {
  id: string
  icon: string
  title: string
  summary: string
  open: boolean
  body: HTMLElement[]
  onToggle: () => void
}

export function buildFoldGroup(opts: FoldGroupOptions): HTMLElement {
  const padEl = h('div', { cls: 'bz-sync-foldbody-pad', children: opts.body })
  const rowCount = countFoldRows(padEl)
  const openCls = opts.open ? 'is-open bz-sync-open' : ''

  const head = h('div', {
    cls: 'bz-sync-foldhead',
    attr: {
      role: 'button',
      tabindex: '0',
      'aria-expanded': String(opts.open),
      'data-group-head': opts.id,
    },
    events: {
      click: () => opts.onToggle(),
      keydown: (event) => {
        if (!(event instanceof KeyboardEvent)) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          opts.onToggle()
        }
      },
    },
    children: [
      h('span', { cls: 'bz-sync-foldico', children: [iconEl(opts.icon)] }),
      h('div', {
        cls: 'bz-sync-foldtext',
        children: [
          h('span', { cls: 'bz-sync-foldtitle', text: opts.title }),
          h('span', { cls: 'bz-sync-foldsummary', text: opts.summary }),
        ],
      }),
      h('span', {
        cls: 'bz-sync-foldmeta',
        children: [
          h('span', { cls: 'bz-sync-foldcount', text: String(rowCount) }),
          h('span', { cls: 'bz-sync-foldchev', children: [iconEl('chevron-down')] }),
        ],
      }),
    ],
  })

  return h('div', {
    cls: ['bz-sync-setgrp', 'bz-sync-foldgrp', openCls].filter(Boolean),
    attr: { 'data-group': opts.id },
    children: [
      head,
      h('div', {
        cls: 'bz-sync-foldbody',
        children: [
          h('div', { cls: 'bz-sync-foldbody-inner', children: [padEl] }),
        ],
      }),
    ],
  })
}
