/* ============================================================
 * bz sync · UI v2 通用 DOM 小组件（纯函数构建，方便 jsdom 单测）
 *
 * 所有类名带 bz-sync- 前缀，作用域类 .bz-sync-v2 包裹页面 / 弹窗内容。
 * 禁 aria-label / title：图标按钮统一放 .bz-sync-sr-only 文本。
 * ============================================================ */

import { h, iconButton, iconEl } from './kit'
import type { TFn } from '../i18n'

export type VBtnKind = 'default' | 'pri' | 'solid' | 'ghost' | 'plain' | 'danger' | 'danger-line'
export type VBadgeTone = 'base' | 'accent' | 'ok' | 'warn' | 'danger'

export interface VBtnOptions {
  kind?: VBtnKind
  sm?: boolean
  icon?: string
  grow?: boolean
  block?: boolean
  disabled?: boolean
  cls?: string
  attr?: Record<string, string>
  onClick?: () => void
}

/** 原型像素按钮（高 44 / sm 36，pri 为浅主题色描边款）。 */
export function vBtn(label: string, opts: VBtnOptions = {}): HTMLButtonElement {
  const kind = opts.kind ?? 'default'
  const kindCls =
    kind === 'pri'
      ? 'bz-sync-vbtn-pri'
      : kind === 'solid'
        ? 'bz-sync-vbtn-solid'
        : kind === 'ghost'
          ? 'bz-sync-vbtn-ghost'
          : kind === 'plain'
            ? 'bz-sync-vbtn-plain'
            : kind === 'danger'
              ? 'bz-sync-vbtn-danger'
              : kind === 'danger-line'
                ? 'bz-sync-vbtn-danger-line'
                : ''
  const el = h('button', {
    cls: [
      'bz-sync-vbtn',
      kindCls,
      opts.sm ? 'bz-sync-vbtn-sm' : '',
      opts.grow ? 'bz-sync-vbtn-grow' : '',
      opts.block ? 'bz-sync-vbtn-block' : '',
      opts.cls,
    ].filter(Boolean),
    attr: { type: 'button', ...(opts.attr ?? {}) },
    events: opts.onClick
      ? {
          click: (event) => {
            event.stopPropagation()
            opts.onClick?.()
          },
        }
      : undefined,
    children: [
      ...(opts.icon ? [iconEl(opts.icon)] : []),
      h('span', { text: label }),
    ],
  })
  if (opts.disabled) el.disabled = true
  return el
}

/** 行内图标方块按钮（原型 40×40 iconbtn）。 */
export function vIconBtn(icon: string, label: string, onClick: () => void, opts: { on?: boolean; attr?: Record<string, string> } = {}): HTMLButtonElement {
  return h('button', {
    cls: ['bz-sync-viconbtn', opts.on ? 'is-on' : ''].filter(Boolean),
    attr: { type: 'button', ...(opts.attr ?? {}) },
    events: { click: (e) => { e.stopPropagation(); onClick() } },
    children: [
      iconEl(icon),
      h('span', { cls: 'bz-sync-sr-only', text: label }),
    ],
  })
}

export function vPill(text: string, tone: VBadgeTone = 'base', icon?: string): HTMLElement {
  return h('span', {
    cls: ['bz-sync-vpill', `bz-sync-vpill-${tone}`],
    children: [...(icon ? [iconEl(icon)] : []), h('span', { text })],
  })
}

export function vSwitch(
  checked: boolean,
  label: string,
  onChange: (next: boolean) => void,
  options: { disabled?: boolean } = {},
): HTMLButtonElement {
  const btn = h('button', {
    cls: ['bz-sync-vswitch', checked ? 'is-on' : '', options.disabled ? 'is-disabled' : ''].filter(Boolean),
    attr: {
      type: 'button',
      role: 'switch',
      'aria-checked': String(checked),
      ...(options.disabled ? { 'aria-disabled': 'true', disabled: 'true' } : {}),
    },
    events: {
      click: (event) => {
        event.stopPropagation()
        if (options.disabled) return
        if (event.currentTarget instanceof HTMLButtonElement) {
          const next = !event.currentTarget.classList.contains('is-on')
          event.currentTarget.classList.toggle('is-on', next)
          event.currentTarget.setAttribute('aria-checked', String(next))
          onChange(next)
        }
      },
    },
    children: [h('span', { cls: 'bz-sync-sr-only', text: label })],
  })
  if (options.disabled) btn.disabled = true
  return btn
}

export interface VRowControlRow {
  kind: 'row'
  title: string
  meta?: string
  valueText?: string
  control?: HTMLElement
  onClick?: () => void
}

/** 非授权设置组设置行（左标题+说明，右控件）。 */
export function vSetRow(opts: { title: string; meta?: string; valueText?: string; control?: HTMLElement; onClick?: () => void }): HTMLElement {
  return h('div', {
    cls: 'bz-sync-vsetrow',
    events: opts.onClick ? { click: opts.onClick } : undefined,
    children: [
      h('div', {
        cls: 'bz-sync-vsetrow-l',
        children: [
          h('div', { cls: 'bz-sync-vrow-title', text: opts.title }),
          ...(opts.meta ? [h('div', { cls: 'bz-sync-vrow-meta', text: opts.meta })] : []),
        ],
      }),
      ...(opts.valueText
        ? [h('span', { cls: 'bz-sync-vrow-value', text: opts.valueText })]
        : []),
      ...(opts.control ? [h('div', { cls: 'bz-sync-vsetrow-r', children: [opts.control] })] : []),
    ],
  })
}

/** 纵向表单字段（标签在上，控件在下）。 */
export function vStackField(label: string, control: HTMLElement, meta?: string): HTMLElement {
  return h('div', {
    cls: 'bz-sync-vstackfield',
    children: [
      h('div', { cls: 'bz-sync-vfield-label', text: label }),
      control,
      ...(meta ? [h('div', { cls: 'bz-sync-vrow-meta', text: meta })] : []),
    ],
  })
}

/** 输入框：失焦 / Enter 提交（不逐键重绘，保证输入法与光标稳定）。 */
export function vInput(opts: {
  value: string
  placeholder?: string
  mono?: boolean
  type?: string
  onCommit: (value: string) => void
  onEnter?: (value: string) => void
}): HTMLInputElement {
  return h('input', {
    cls: ['bz-sync-vinput', opts.mono ? 'is-mono' : ''].filter(Boolean),
    attr: {
      type: opts.type ?? 'text',
      value: opts.value,
      ...(opts.placeholder ? { placeholder: opts.placeholder } : {}),
      spellcheck: 'false',
      autocomplete: 'off',
    },
    events: {
      change: (event) => {
        const el = event.target as HTMLInputElement
        if (el.value !== opts.value) opts.onCommit(el.value)
      },
      keydown: (event) => {
        if (!(event instanceof KeyboardEvent)) return
        if (event.key === 'Enter') {
          event.preventDefault()
          if (event.currentTarget instanceof HTMLInputElement) {
            opts.onEnter?.(event.currentTarget.value)
            event.currentTarget.blur()
          }
        }
      },
    },
  })
}

/** 密钥输入（遮罩 + 显示/隐藏切换）。 */
export function vSecretInput(opts: { value: string; placeholder?: string; onCommit: (value: string) => void }, t: TFn): HTMLElement {
  const input = h('input', {
    cls: 'bz-sync-vsecret-input',
    attr: { type: 'password', value: opts.value, placeholder: opts.placeholder ?? '', spellcheck: 'false', autocomplete: 'off' },
    events: {
      change: (event) => {
        const el = event.target as HTMLInputElement
        opts.onCommit(el.value)
      },
    },
  })
  const wrap = h('div', { cls: 'bz-sync-vsecretwrap' })
  const btn = h('button', {
    cls: 'bz-sync-vsecretbtn',
    attr: { type: 'button' },
    events: {
      click: (event) => {
        event.stopPropagation()
        const next = input.getAttribute('type') === 'password' ? 'text' : 'password'
        input.setAttribute('type', next)
        btn.replaceChildren(h('span', { text: next === 'text' ? t('storage.space.hide') : t('storage.space.show') }))
      },
    },
    children: [h('span', { text: t('storage.space.show') })],
  })
  wrap.append(input, btn)
  return wrap
}

/** 下拉选择（change 立即提交）。 */
export function vSelect(opts: { value: string | number; options: Array<{ value: string; label: string }>; onChange: (value: string) => void }): HTMLSelectElement {
  const sel = h('select', {
    cls: 'bz-sync-vselect',
    events: {
      change: (event) => {
        opts.onChange((event.currentTarget as HTMLSelectElement).value)
      },
    },
  })
  for (const item of opts.options) {
    sel.append(h('option', { attr: { value: item.value }, text: item.label }))
  }
  sel.value = String(opts.value)
  return sel
}

/** 按钮行（横向等分可伸缩）。 */
export function vBtnRow(buttons: HTMLElement[]): HTMLElement {
  return h('div', { cls: 'bz-sync-vbtnrow', children: buttons })
}

export function vNote(text: string): HTMLElement {
  return h('div', { cls: 'bz-sync-vnote', text })
}

export function vSubhead(text: string): HTMLElement {
  return h('div', { cls: 'bz-sync-vsubhead', text })
}

export function vPillAction(text: string): HTMLElement {
  return h('span', { cls: 'bz-sync-vpill-action', text })
}

/** 卡片容器：可选卡头（标题 + 右侧按钮），主体列表行直接放进卡片。 */
export function vCard(title: string, rows: HTMLElement[], right?: HTMLElement): HTMLElement {
  const card = h('div', { cls: 'bz-sync-vcard' })
  if (title) {
    card.append(
      h('div', {
        cls: 'bz-sync-vcard-head',
        children: [
          h('div', { cls: 'bz-sync-vcard-title', text: title }),
          ...(right ? [right] : []),
        ],
      }),
    )
  } else if (right) {
    card.append(right)
  }
  card.append(...rows)
  return card
}

export interface VListRowOpts {
  icon?: string
  iconMuted?: boolean
  iconTone?: 'accent' | 'warn' | 'muted'
  title: string
  meta?: string
  badge?: string
  tone?: VBadgeTone
  rightHtml?: HTMLElement
  rightText?: string
  chev?: boolean
  onClick?: () => void
  attr?: Record<string, string>
}

export function vListRow(opts: VListRowOpts): HTMLElement {
  const tileCls =
    opts.iconTone === 'warn'
      ? 'bz-sync-vico-tile bz-sync-vico-warn'
      : opts.iconMuted
        ? 'bz-sync-vico-tile is-muted'
        : 'bz-sync-vico-tile'

  const rightChildren: HTMLElement[] = []
  if (opts.badge) rightChildren.push(vPill(opts.badge, opts.tone ?? 'base'))
  if (opts.rightText) rightChildren.push(h('span', { cls: 'bz-sync-vrow-linktext', text: opts.rightText }))
  if (opts.rightHtml) rightChildren.push(opts.rightHtml)
  if (opts.chev !== false) rightChildren.push(iconEl('chevron-right', 'bz-sync-vrow-chev'))

  return h('div', {
    cls: ['bz-sync-vlistrow', opts.onClick ? 'is-clickable' : ''].filter(Boolean),
    attr: { ...(opts.onClick ? { role: 'button', tabindex: '0' } : {}), ...(opts.attr ?? {}) },
    events: opts.onClick
      ? {
          click: opts.onClick,
          keydown: (e) => {
            if (!(e instanceof KeyboardEvent)) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              opts.onClick?.()
            }
          },
        }
      : undefined,
    children: [
      ...(opts.icon ? [h('span', { cls: tileCls, children: [iconEl(opts.icon)] })] : []),
      h('div', {
        cls: 'bz-sync-vlist-main',
        children: [
          h('div', { cls: 'bz-sync-vlist-title', text: opts.title }),
          ...(opts.meta ? [h('div', { cls: 'bz-sync-vlist-meta', text: opts.meta })] : []),
        ],
      }),
      ...(rightChildren.length ? [h('div', { cls: 'bz-sync-vlist-side', children: rightChildren })] : []),
    ],
  })
}

export function vBanner(opts: { tone?: 'default' | 'ok' | 'warn' | 'danger'; icon?: string; title: string; sub?: string; right?: HTMLElement; dot?: string }): HTMLElement {
  const tone = opts.tone ?? 'default'
  const toneCls = tone === 'default' ? '' : `bz-sync-vbanner-${tone}`
  const lead = opts.icon
    ? iconEl(opts.icon)
    : opts.dot
      ? h('span', { cls: `bz-sync-vdot bz-sync-vdot-${opts.dot}` })
      : null
  return h('div', {
    cls: ['bz-sync-vbanner', toneCls].filter(Boolean),
    children: [
      ...(opts.dot && !opts.icon
        ? [h('span', { cls: ['bz-sync-vico-tile', 'bz-sync-vbanner-dotbox'], children: [h('span', { cls: `bz-sync-vdot bz-sync-vdot-${opts.dot}` })] })]
        : lead ? [lead] : []),
      h('div', {
        cls: 'bz-sync-vbanner-main',
        children: [
          h('div', { cls: 'bz-sync-vbanner-title', text: opts.title }),
          ...(opts.sub ? [h('div', { cls: 'bz-sync-vbanner-sub', text: opts.sub })] : []),
        ],
      }),
      ...(opts.right ? [opts.right] : []),
    ],
  })
}

/** 紧凑横向空态（行高约 84–104px，不再是空洞大卡片）。 */
export function vEmptyCompact(icon: string, title: string, sub: string): HTMLElement {
  return h('div', {
    cls: 'bz-sync-vemptycard',
    children: [
      h('span', { cls: 'bz-sync-vico-tile is-muted bz-sync-vempty-ico', children: [iconEl(icon)] }),
      h('div', {
        cls: 'bz-sync-vempty-text',
        children: [
          h('div', { cls: 'bz-sync-vlist-title bz-sync-vempty-title', text: title }),
          h('div', { cls: 'bz-sync-vlist-meta bz-sync-vempty-sub', text: sub }),
        ],
      }),
    ],
  })
}

/** 顶部双段 seg 控件（壳主导航或子 tab）。 */
export function vSeg(items: Array<{ id: string; label: string; active: boolean; count?: number }>, onPick: (id: string) => void): HTMLElement {
  return h('div', {
    cls: 'bz-sync-vseg',
    children: items.map((it) =>
      h('button', {
        cls: ['bz-sync-vseg-item', it.active ? 'is-active' : ''].filter(Boolean),
        attr: { type: 'button', 'data-nav': it.id },
        events: { click: () => onPick(it.id) },
        children: [
          h('span', { text: it.label }),
          ...(it.count && it.count > 0 ? [h('span', { cls: 'bz-sync-vseg-count', text: String(it.count) })] : []),
        ],
      }),
    ),
  })
}

export function vCloseBtn(t: TFn, onClick: () => void): HTMLButtonElement {
  return iconButton('x', { label: t('action.close'), onClick })
}
