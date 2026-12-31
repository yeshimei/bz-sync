/* ============================================================
 * bz sync · 徽章 / Chip / 状态色点
 * ============================================================ */

import { h, type Cls } from './h'

export type BadgeTone = 'accent' | 'ok' | 'warn' | 'danger' | 'base'

const BADGE_CLS: Record<BadgeTone, string> = {
  accent: 'bz-sync-badge-accent',
  ok: 'bz-sync-badge-ok',
  warn: 'bz-sync-badge-warn',
  danger: 'bz-sync-badge-danger',
  base: 'bz-sync-badge-base',
}

export function badge(tone: BadgeTone, text: string, opts: { cls?: Cls } = {}): HTMLElement {
  return h('span', { cls: ['bz-sync-badge', BADGE_CLS[tone], opts.cls].filter(Boolean), text })
}

/** 中性小标签（不可点的胶囊）。 */
export function chip(text: string, opts: { cls?: Cls } = {}): HTMLElement {
  return h('span', { cls: ['bz-sync-chip', opts.cls].filter(Boolean), text })
}

export type DotTone = 'ok' | 'warn' | 'danger' | 'idle'

const DOT_CLS: Record<DotTone, string> = {
  ok: 'bz-sync-dot-ok',
  warn: 'bz-sync-dot-warn',
  danger: 'bz-sync-dot-danger',
  idle: 'bz-sync-dot-idle',
}

export function dot(tone: DotTone): HTMLElement {
  return h('span', { cls: ['bz-sync-dot', DOT_CLS[tone]] })
}
