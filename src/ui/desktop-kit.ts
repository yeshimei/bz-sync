/* ============================================================
 * 桌面宽壳共享 UI 积木（src/ui/desktop-kit.ts）
 * - 卡片 / 主从选中行 / KV 网格 / 分段切换 / 行级并排 diff / 代码框；
 * - Markdown 安全渲染：仅用 textContent 构建节点，不用 HTML 字符串拼接，防 XSS。
 * ============================================================ */

import { h, iconEl } from './kit'
import { diffPairRows } from './shell-mode'
import { vPill, type VBadgeTone } from './v2-widgets'

export function dcard(
  title: string,
  body: HTMLElement | HTMLElement[],
  opts: { cls?: string; icon?: string; right?: HTMLElement; footer?: HTMLElement; pad?: boolean; spanCls?: string } = {},
): HTMLElement {
  const items = Array.isArray(body) ? body : [body]
  const headChildren: HTMLElement[] = [
    h('div', {
      cls: 'bz-sync-dcard-title',
      children: [...(opts.icon ? [iconEl(opts.icon)] : []), h('span', { text: title })],
    }),
  ]
  if (opts.right) headChildren.push(opts.right)
  return h('section', {
    cls: ['bz-sync-dcard', opts.cls ?? '', opts.spanCls ?? ''].filter(Boolean),
    children: [
      h('div', { cls: 'bz-sync-dcard-h', children: headChildren }),
      h('div', { cls: ['bz-sync-dcard-b', opts.pad === false ? '' : 'bz-sync-dcard-pad'].filter(Boolean), children: items }),
      ...(opts.footer ? [opts.footer] : []),
    ],
  })
}

export function dpageHead(title: string, sub: string, actions?: HTMLElement[], cls?: string): HTMLElement {
  return h('div', {
    cls: ['bz-sync-dpagehead', cls ?? ''].filter(Boolean),
    children: [
      h('div', {
        cls: 'bz-sync-dph-main',
        children: [
          h('h2', { cls: 'bz-sync-dph-title', text: title }),
          h('div', { cls: 'bz-sync-dph-sub', text: sub }),
        ],
      }),
      h('div', { cls: 'bz-sync-dpagehead-acts', children: actions ?? [] }),
    ],
  })
}

export function drow(opts: {
  title: string
  meta?: string
  icon?: string
  iconMuted?: boolean
  selected?: boolean
  badge?: string
  tone?: VBadgeTone
  dataKey?: string
  extraAttr?: Record<string, string>
  onClick: () => void
}): HTMLButtonElement {
  return h('button', {
    cls: ['bz-sync-selrow', opts.selected ? 'bz-sync-dsel' : ''].filter(Boolean),
    attr: {
      type: 'button',
      ...(opts.dataKey ? { 'data-key': opts.dataKey } : {}),
      ...(opts.extraAttr ?? {}),
    },
    events: { click: () => opts.onClick() },
    children: [
      ...(opts.icon
        ? [
            h('span', {
              cls: ['bz-sync-drow-ico', opts.iconMuted ? 'is-muted' : ''].filter(Boolean),
              children: [iconEl(opts.icon)],
            }),
          ]
        : []),
      h('span', {
        cls: 'bz-sync-drow-main',
        children: [
          h('span', { cls: 'bz-sync-drow-title', text: opts.title }),
          ...(opts.meta ? [h('span', { cls: 'bz-sync-drow-meta', text: opts.meta })] : []),
        ],
      }),
      ...(opts.badge ? [vPill(opts.badge, opts.tone ?? 'base')] : []),
    ],
  })
}

export function dkv(items: Array<{ k: string; v: string; mono?: boolean }>): HTMLElement {
  return h('div', {
    cls: 'bz-sync-kv',
    children: items.map((it) =>
      h('div', {
        cls: 'bz-sync-kv-cell',
        children: [
          h('div', { cls: 'bz-sync-kv-k', text: it.k }),
          h('div', { cls: ['bz-sync-kv-v', it.mono ? 'bz-sync-mono' : ''].filter(Boolean), text: it.v || '—' }),
        ],
      }),
    ),
  })
}

export function dseg(items: Array<{ id: string; label: string; active: boolean }>, onPick: (id: string) => void, cls?: string): HTMLElement {
  return h('div', {
    cls: ['bz-sync-dseg', cls ?? ''].filter(Boolean),
    children: items.map((it) =>
      h('button', {
        cls: ['bz-sync-dseg-btn', it.active ? 'is-on' : ''].filter(Boolean),
        attr: { type: 'button', 'data-val': it.id },
        events: { click: () => onPick(it.id) },
        text: it.label,
      }),
    ),
  })
}

/** 行级配对对照（LCS 配对 + 变更行高亮），所有文本走 textContent 且自动换行。 */
export function ddiffPair(
  leftTitle: string,
  leftText: string,
  rightTitle: string,
  rightText: string,
  emptyHints?: { left?: string; right?: string },
): HTMLElement {
  const rows = diffPairRows(leftText, rightText)
  const makeCol = (title: string, side: 'left' | 'right'): HTMLElement => {
    const emptyHint = side === 'left' ? emptyHints?.left : emptyHints?.right
    const bodyChildren: HTMLElement[] = emptyHint
      ? [h('div', { cls: 'bz-sync-difempty', children: [iconEl('file-x'), h('div', { cls: 'bz-sync-difempty-title', text: emptyHint }), h('div', { cls: 'bz-sync-difempty-sub', text: title })] })]
      : rows.map((r) => {
          const no = side === 'left' ? r.leftNo : r.rightNo
          const txt = side === 'left' ? r.leftText : r.rightText
          const kindCls =
            r.kind === 'same' ? '' : r.kind === 'add' ? (side === 'right' ? 'bz-sync-dl-add' : 'bz-sync-dl-del') : r.kind === 'del' ? (side === 'left' ? 'bz-sync-dl-del' : '') : 'bz-sync-dl-change'
          return h('div', {
            cls: ['bz-sync-dline', kindCls].filter(Boolean),
            children: [
              h('span', { cls: 'bz-sync-dlineno', text: no ? String(no) : '' }),
              h('span', { cls: 'bz-sync-dlinetext', text: txt === undefined ? '' : txt }),
            ],
          })
        })
    return h('div', {
      cls: ['bz-sync-difcol', `bz-sync-difcol-${side}`],
      children: [
        h('div', { cls: 'bz-sync-difcol-h', text: title }),
        h('div', { cls: ['bz-sync-difbody', emptyHint ? 'bz-sync-difbody-empty' : ''].filter(Boolean), children: bodyChildren }),
      ],
    })
  }
  const wrap = h('div', {
    cls: 'bz-sync-diff-cols',
    children: [makeCol(leftTitle, 'left'), makeCol(rightTitle, 'right')],
  })
  if (!emptyHints?.left && !emptyHints?.right && typeof ResizeObserver !== 'undefined') {
    const leftRows = Array.from(wrap.querySelectorAll<HTMLElement>('.bz-sync-difcol-left .bz-sync-dline'))
    const rightRows = Array.from(wrap.querySelectorAll<HTMLElement>('.bz-sync-difcol-right .bz-sync-dline'))
    const setRowMin = (row: HTMLElement, value: string): void => {
      row.setCssProps({ '--bz-sync-dline-min-h': value })
    }
    const equalizeRows = (): void => {
      const n = Math.min(leftRows.length, rightRows.length)
      for (let i = 0; i < n; i += 1) {
        setRowMin(leftRows[i]!, '0px')
        setRowMin(rightRows[i]!, '0px')
      }
      for (let i = 0; i < n; i += 1) {
        const lh = leftRows[i]!.getBoundingClientRect().height
        const rh = rightRows[i]!.getBoundingClientRect().height
        const target = Math.max(lh, rh)
        if (target <= 0 || Math.abs(lh - rh) <= 0.5) continue
        if (lh < rh) setRowMin(leftRows[i]!, `${target.toFixed(2)}px`)
        else setRowMin(rightRows[i]!, `${target.toFixed(2)}px`)
      }
    }
    // 单侧长行折行时把对侧同一行撑到等高，保证左右行号与高亮始终一一对齐
    let lastDiffWidth = -1
    const ro = new ResizeObserver(() => {
      const width = wrap.clientWidth
      if (width === lastDiffWidth) return
      lastDiffWidth = width
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(equalizeRows)
      else equalizeRows()
    })
    ro.observe(wrap)
  }
  return wrap
}

/** 等宽代码/纯文本预览框（自动换行、行级节点，无横向溢出）。 */
export function dcodeBox(title: string, text: string, cls?: string): HTMLElement {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  return h('div', {
    cls: ['bz-sync-mdbox', cls ?? ''].filter(Boolean),
    children: [
      h('div', { cls: 'bz-sync-mdbox-h', text: title }),
      h('div', {
        cls: 'bz-sync-codebox',
        children: lines.map((line, i) =>
          h('div', {
            cls: 'bz-sync-code-line',
            children: [
              h('span', { cls: 'bz-sync-codelineno', text: String(i + 1) }),
              h('span', { cls: 'bz-sync-codelinetext', text: line }),
            ],
          }),
        ),
      }),
    ],
  })
}

function appendInline(parent: HTMLElement, text: string): void {
  // 匹配 `code` 或 **bold**，其余纯文本 append
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0
    if (idx > last) parent.append(text.slice(last, idx))
    const tok = m[0]
    if (tok.startsWith('`')) parent.append(h('code', { cls: 'bz-sync-mdcode', text: tok.slice(1, -1) }))
    else parent.append(h('strong', { cls: 'bz-sync-mdbold', text: tok.slice(2, -2) }))
    last = idx + tok.length
  }
  if (last < text.length) parent.append(text.slice(last))
}

/** 安全的 Markdown 块级+行内渲染：全部 createElement + textContent，零 HTML 字符串拼接。 */
export function renderMarkdownSafe(md: string): HTMLElement {
  const root = h('div', { cls: 'bz-sync-mdpreview' })
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()
    if (trimmed.startsWith('<!--')) {
      while (i < lines.length && !(lines[i] ?? '').includes('-->')) i += 1
      i += 1
      continue
    }
    if (trimmed.startsWith('```')) {
      const buf: string[] = []
      i += 1
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        buf.push(lines[i] ?? '')
        i += 1
      }
      i += 1
      const pre = h('pre', { cls: 'bz-sync-mdpre' })
      pre.append(h('code', { text: buf.join('\n') }))
      root.append(pre)
      continue
    }
    if (!trimmed) {
      i += 1
      continue
    }
    const h3 = /^###\s+(.*)$/.exec(trimmed)
    const h2 = /^##\s+(.*)$/.exec(trimmed)
    const h1 = /^#\s+(.*)$/.exec(trimmed)
    if (h1 || h2 || h3) {
      const txt = (h3 ?? h2 ?? h1)![1] ?? ''
      const tag = h1 ? 'h3' : h2 ? 'h4' : 'h5'
      const node = h(tag, { cls: 'bz-sync-mdh' })
      appendInline(node, txt)
      root.append(node)
      i += 1
      continue
    }
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      root.append(h('hr', { cls: 'bz-sync-mdhr' }))
      i += 1
      continue
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const ul = h('ul', { cls: 'bz-sync-mdul' })
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? '').trim())) {
        const li = h('li', { cls: 'bz-sync-mdli' })
        appendInline(li, (lines[i] ?? '').trim().replace(/^[-*]\s+/, ''))
        ul.append(li)
        i += 1
      }
      root.append(ul)
      continue
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = h('ol', { cls: 'bz-sync-mdol' })
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? '').trim())) {
        const li = h('li', { cls: 'bz-sync-mdli' })
        appendInline(li, (lines[i] ?? '').trim().replace(/^\d+\.\s+/, ''))
        ol.append(li)
        i += 1
      }
      root.append(ol)
      continue
    }
    if (trimmed.startsWith('>')) {
      const bq = h('blockquote', { cls: 'bz-sync-mdquote' })
      const buf: string[] = []
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        buf.push((lines[i] ?? '').trim().replace(/^>\s?/, ''))
        i += 1
      }
      appendInline(bq, buf.join(' '))
      root.append(bq)
      continue
    }
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|[\s:|-]+\|?$/.test((lines[i + 1] ?? '').trim()) && (lines[i + 1] ?? '').includes('---')) {
      const splitRow = (raw: string): string[] => raw.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
      const headers = splitRow(trimmed)
      const table = h('table', { cls: 'bz-sync-mdtable' })
      const thead = h('thead', { cls: 'bz-sync-mdthead' })
      const hr = h('tr', { cls: 'bz-sync-mdtr' })
      for (const htxt of headers) {
        const th = h('th', { cls: 'bz-sync-mdth' })
        appendInline(th, htxt)
        hr.append(th)
      }
      thead.append(hr)
      table.append(thead)
      i += 2
      const tbody = h('tbody', { cls: 'bz-sync-mdtbody' })
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('|')) {
        const cells = splitRow(lines[i] ?? '')
        const tr = h('tr', { cls: 'bz-sync-mdtr' })
        for (let ci = 0; ci < headers.length; ci++) {
          const td = h('td', { cls: 'bz-sync-mdtd' })
          appendInline(td, cells[ci] ?? '')
          tr.append(td)
        }
        tbody.append(tr)
        i += 1
      }
      table.append(tbody)
      root.append(h('div', { cls: 'bz-sync-mdtable-wrap', children: [table] }))
      continue
    }
    const p = h('p', { cls: 'bz-sync-mdp' })
    appendInline(p, trimmed)
    root.append(p)
    i += 1
  }
  return root
}
