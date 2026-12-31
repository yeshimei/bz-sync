/* ============================================================
 * bz sync · 输入与开关
 *
 * 文本输入（字段壳：label + input + 错误行）、开关（role=switch）。
 * 纯 DOM；错误文案由调用方给出，本组件不做校验规则。
 * ============================================================ */

import { h } from './h'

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
