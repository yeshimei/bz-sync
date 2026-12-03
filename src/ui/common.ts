/** UI 公共小件：按钮、卡片、时间格式。 */
import type { I18nKey } from '../i18n/strings'

export type T = (key: I18nKey, vars?: Record<string, string | number>) => string

export function makeButton(
  parent: HTMLElement,
  text: string,
  onClick: () => void,
  cls = 'bz-sync-btn',
): HTMLButtonElement {
  const button = parent.createEl('button', { text, cls })
  button.addEventListener('click', (event) => {
    event.preventDefault()
    onClick()
  })
  return button
}

export function makeCard(parent: HTMLElement, cls = ''): HTMLElement {
  return parent.createDiv(`bz-sync-card${cls ? ' ' + cls : ''}`)
}

export function formatRelative(ts: number | undefined, t: T): string {
  if (!ts) return t('time.never')
  const diff = Date.now() - ts
  if (diff < 60_000) return t('time.justNow')
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return t('time.minutes', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('time.hours', { n: hours })
  return t('time.days', { n: Math.floor(hours / 24) })
}

export function formatDateTime(ts: number): string {
  const date = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function dot(parent: HTMLElement, state: 'on' | 'off' | 'busy' | 'warn'): HTMLElement {
  return parent.createSpan({ cls: `bz-sync-dot bz-sync-dot-${state}` })
}
