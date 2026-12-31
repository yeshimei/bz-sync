/* ============================================================
 * bz sync · 授权折叠组 licGrp 与激活码行（1:1 复刻 bz Reader licGrp）
 *
 * DOM 结构、条件行与文案严格对齐冻结原型 readerLicGrp / licenseInner：
 * - 组头 div[role=button]：foldico + foldtx(h3 标题 + foldsum 档位文字)
 *   + foldnum 实际行数 + foldchev；无胶囊徽章；
 * - 状态行：纯文字（赞助人小铜印 seal 图标）+ 右侧「核对」（有码且无核对失败）；
 * - 上次核对行：仅 hasCode 显示，文本「成功于 …」+ 非断行失败原因；失败时右侧「重试」；
 * - 激活码行：paid && !relicense 时 readonly + 「重新激活」，否则可编辑 + 「激活」，
 *   有码时另带「注销」；
 * - 高级版行：仅 !paid 显示（一句话权益 + 查看功能对照 + 去购买），
 *   移动端按 reader 规则折成两行（label + 两等宽按钮 / desc 整宽）。
 * ============================================================ */

import { h, iconEl } from './kit'
import type { TFn } from '../i18n'
import type { LicView } from './lic-model'

export interface LicCodeRowCallbacks {
  onActivate: (code: string) => void
  onRelicense: () => void
  onClear: () => void
}

/** 共用激活码行：设置组 licGrp 与「查看功能对照」弹窗固定底栏共用同一 builder。 */
export function buildLicCodeRow(view: LicView, t: TFn, cb: LicCodeRowCallbacks): HTMLElement {
  const input = h('input', {
    cls: 'bz-sync-lic-input',
    attr: {
      type: 'text',
      'data-role': 'license',
      placeholder: view.placeholder,
      value: view.inputValue,
      spellcheck: 'false',
      autocomplete: 'off',
    },
  })
  input.value = view.inputValue
  input.readOnly = view.readonly

  const doActivate = (): void => {
    cb.onActivate(input.value.trim())
  }

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && view.codeActionKind === 'activate') {
      event.preventDefault()
      doActivate()
    }
  })

  const actionBtn =
    view.codeActionKind === 'relicense'
      ? h('button', {
          cls: 'bz-sync-btn sm',
          attr: { type: 'button', 'data-action': 'relicense' },
          text: view.codeActionLabel,
          events: { click: () => cb.onRelicense() },
        })
      : h('button', {
          cls: 'bz-sync-btn sm pri',
          attr: { type: 'button', 'data-action': 'activate-license' },
          text: view.codeActionLabel,
          events: { click: doActivate },
        })

  return h('div', {
    cls: 'bz-sync-setrow',
    attr: { 'data-lic-row': 'code' },
    children: [
      h('label', { text: t('lic.code') }),
      input,
      actionBtn,
      ...(view.showCodeClear
        ? [
            h('button', {
              cls: 'bz-sync-btn sm',
              attr: { type: 'button', 'data-action': 'clear-license' },
              text: t('lic.clear'),
              events: { click: () => cb.onClear() },
            }),
          ]
        : []),
    ],
  })
}

export interface LicGroupCallbacks extends LicCodeRowCallbacks {
  onToggle: () => void
  onRecheck: () => void
  onUnlock: () => void
  onBuy: () => void
}

export function buildLicGroup(opts: { view: LicView; open: boolean; t: TFn; cb: LicGroupCallbacks }): HTMLElement {
  const { view, t } = opts
  const statusText = view.statusOverride || view.tierText

  const statusContent: HTMLElement = view.paid && view.patron
    ? h('span', {
        cls: 'bz-sync-mini bz-sync-licstat',
        children: [iconEl('badge-check', 'bz-sync-lic-seal'), h('span', { text: statusText })],
      })
    : h('span', { cls: 'bz-sync-mini bz-sync-licstatus-text', text: statusText })

  const statusRow = h('div', {
    cls: 'bz-sync-setrow',
    attr: { 'data-lic-row': 'status' },
    children: [
      h('label', { text: t('lic.status') }),
      statusContent,
      ...(view.showStatusRecheck
        ? [
            h('button', {
              cls: 'bz-sync-btn sm',
              attr: { type: 'button', 'data-action': 'recheck-license' },
              text: view.checkButtonLabel,
              events: { click: () => opts.cb.onRecheck() },
            }),
          ]
        : []),
    ],
  })

  const failNode = h('span', { cls: 'bz-sync-nowrap', text: view.checkFailText })
  const lastCheckChildren: Array<Node | string> = [
    h('label', { text: t('lic.lastCheck') }),
    h('span', {
      cls: 'bz-sync-mini bz-sync-lastcheck-text',
      children: view.checkFailText
        ? [document.createTextNode(view.checkTimeText), document.createTextNode(' · '), failNode]
        : [view.checkTimeText],
    }),
  ]
  if (view.showLastCheckRetry) {
    lastCheckChildren.push(
      h('button', {
        cls: 'bz-sync-btn sm',
        attr: { type: 'button', 'data-action': 'retry-license' },
        text: t('lic.retry'),
        events: { click: () => opts.cb.onRecheck() },
      }),
    )
  }
  const checkRow = h('div', {
    cls: 'bz-sync-setrow',
    attr: { 'data-lic-row': 'check' },
    children: lastCheckChildren,
  })

  const codeRow = buildLicCodeRow(view, t, {
    onActivate: opts.cb.onActivate,
    onRelicense: opts.cb.onRelicense,
    onClear: opts.cb.onClear,
  })

  const proRow = h('div', {
    cls: 'bz-sync-setrow bz-sync-setrow-licpro',
    attr: { 'data-lic-row': 'pro' },
    children: [
      h('label', { text: t('lic.pro') }),
      h('span', { cls: 'bz-sync-mini bz-sync-licpro-desc', text: t('lic.proBenefits') }),
      h('span', {
        cls: 'bz-sync-licpro-acts',
        children: [
          h('button', {
            cls: 'bz-sync-btn sm',
            attr: { type: 'button', 'data-action': 'open-unlock' },
            text: t('lic.compare'),
            events: { click: () => opts.cb.onUnlock() },
          }),
          h('button', {
            cls: 'bz-sync-btn sm pri',
            attr: { type: 'button', 'data-action': 'buy-license' },
            text: t('lic.buy'),
            events: { click: () => opts.cb.onBuy() },
          }),
        ],
      }),
    ],
  })

  const rows: HTMLElement[] = [statusRow, ...(view.showLastCheck ? [checkRow] : []), codeRow, ...(view.showProUpsell ? [proRow] : [])]
  const bodyEl = h('div', { cls: 'bz-sync-rlic-body', children: rows })
  const rowCount = bodyEl.children.length

  const head = h('div', {
    cls: 'bz-sync-foldhead',
    attr: {
      role: 'button',
      tabindex: '0',
      'aria-expanded': String(opts.open),
      'data-group-head': 'licGrp',
    },
    events: {
      click: () => opts.cb.onToggle(),
      keydown: (event) => {
        if (!(event instanceof KeyboardEvent)) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          opts.cb.onToggle()
        }
      },
    },
    children: [
      h('span', { cls: 'bz-sync-foldico', children: [iconEl('key')] }),
      h('div', {
        cls: 'bz-sync-foldtx',
        children: [h('h3', { text: t('lic.grp') }), h('span', { cls: 'bz-sync-foldsum', text: view.tierText })],
      }),
      h('span', { cls: 'bz-sync-foldnum', text: String(rowCount) }),
      h('span', { cls: 'bz-sync-foldchev', children: [iconEl('chevron-down')] }),
    ],
  })

  return h('div', {
    cls: ['bz-sync-setgrp', 'bz-sync-fold', 'bz-sync-rlic', opts.open ? 'is-open bz-sync-open' : ''].filter(Boolean),
    attr: { 'data-group': 'licGrp', id: 'bz-sync-set-lic' },
    children: [
      head,
      h('div', {
        cls: 'bz-sync-foldbody',
        children: [h('div', { cls: 'bz-sync-foldinner', children: [h('div', { cls: 'bz-sync-foldpad', children: [bodyEl] })] })],
      }),
    ],
  })
}
