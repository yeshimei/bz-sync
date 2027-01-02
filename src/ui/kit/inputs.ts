/* ============================================================
 * bz sync · 输入与开关
 *
 * 文本输入（字段壳：label + input + 错误行）、开关（role=switch）。
 * 纯 DOM；错误文案由调用方给出，本组件不做校验规则。
 * ============================================================ */

import { h } from './h'
import { button } from './buttons'

export interface FieldOptions {
  /** 字段标签（可选，缺省不渲染 label 行） */
  label?: string
  placeholder?: string
  value?: string
  /** 等宽字体（激活码 / 地址 / 配对码） */
  mono?: boolean
  error?: string
  disabled?: boolean
  type?: string
  attr?: Record<string, string>
  onChange?: (value: string) => void
  onEnter?: () => void
}

export interface FieldHandle {
  root: HTMLElement
  input: HTMLInputElement
  setError(message: string | undefined): void
}

export function field(opts: FieldOptions): FieldHandle {
  const root = h('div', { cls: 'bz-sync-field' })
  if (typeof opts.label === 'string' && opts.label) {
    root.append(h('label', { cls: 'bz-sync-field-label', text: opts.label }))
  }

  const input = h('input', {
    cls: ['bz-sync-input', opts.mono ? 'bz-sync-input-mono' : undefined].filter(Boolean),
    attr: {
      type: opts.type ?? 'text',
      ...(opts.placeholder ? { placeholder: opts.placeholder } : {}),
      ...(opts.value !== undefined ? { value: opts.value } : {}),
      ...opts.attr,
    },
    events: {
      input: (event) => {
        opts.onChange?.((event.target as HTMLInputElement).value)
      },
      keydown: (event) => {
        if ((event as KeyboardEvent).key === 'Enter') opts.onEnter?.()
      },
    },
  })
  if (opts.disabled) input.disabled = true

  const errorEl = h('div', { cls: 'bz-sync-error-text' })
  const setError = (message: string | undefined): void => {
    if (message) {
      errorEl.textContent = message
      input.classList.add('bz-sync-input-is-error')
    } else {
      errorEl.textContent = ''
      input.classList.remove('bz-sync-input-is-error')
    }
  }
  setError(opts.error)

  root.append(input, errorEl)
  return { root, input, setError }
}

export interface SecretFieldOptions {
  label: string
  desc?: string
  value: string
  placeholder?: string
  showLabel: string
  hideLabel: string
  onChange: (next: string) => void
}

export interface SecretFieldHandle {
  root: HTMLElement
  input: HTMLInputElement
}

/**
 * 密钥 / 密码输入：默认遮掩（圆点），点右侧「显示」切换明文、再点「隐藏」恢复遮掩。
 * 已保存的密钥由调用方原样传入 value 回填；本组件只负责遮掩与切换，不做回显判断。
 */
export function secretField(opts: SecretFieldOptions): SecretFieldHandle {
  const f = field({
    label: opts.label,
    value: opts.value,
    placeholder: opts.placeholder,
    mono: true,
    type: 'password',
    onChange: opts.onChange,
  })
  let shown = false
  const toggle = button('ink', {
    label: '👁',
    cls: 'bz-sync-storage-secret-toggle',
    onClick: () => {
      shown = !shown
      f.input.type = shown ? 'text' : 'password'
      toggle.replaceChildren(h('span', { text: shown ? opts.hideLabel : opts.showLabel }))
    },
  })
  toggle.replaceChildren(h('span', { text: opts.showLabel }))
  const wrap = h('div', { cls: 'bz-sync-storage-secret-row' })
  const inputParent = f.input.parentNode
  if (inputParent) inputParent.insertBefore(wrap, f.input)
  wrap.append(f.input, toggle)
  if (opts.desc) f.root.append(h('div', { cls: 'bz-sync-row-meta', text: opts.desc }))
  return { root: f.root, input: f.input }
}

export interface SwitchOptions {
  checked: boolean
  disabled?: boolean
  attr?: Record<string, string>
  onChange: (next: boolean) => void
}

/** 开关按钮；点击翻转 checked 并回调。 */
export function switchControl(opts: SwitchOptions): HTMLButtonElement {
  const el = h('button', {
    cls: ['bz-sync-switch', opts.checked ? 'is-on' : undefined].filter(Boolean),
    attr: {
      type: 'button',
      role: 'switch',
      'aria-checked': String(opts.checked),
      ...opts.attr,
    },
    events: {
      click: () => {
        if (opts.disabled) return
        opts.onChange(!opts.checked)
      },
    },
  })
  if (opts.disabled) el.disabled = true
  return el
}
