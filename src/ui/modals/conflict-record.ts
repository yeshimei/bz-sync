/* ============================================================
 * bz sync · 冲突记录弹窗（src/ui/modals/conflict-record.ts）
 *
 * 只读查看一条「已处理」的冲突：路径、处理时间、来源设备、结果摘要、
 * 两列完整全文（本地版本 · 处理前 / 远端版本），可展开「上次同步（共同原件）」。
 * 底部 [关闭] [撤回这次处理]：撤回带二次确认，走引擎 revertResolvedConflict。
 * ============================================================ */

import { utf8Decode } from '../../core/bytes'
import { isTextPath } from '../../core/text'
import type { ConflictRecord } from '../../core/types'
import type { PageCtx } from '../contract'
import { formatBytes, formatDateTime } from '../common'
import { conflictDisplayName, resolutionSummary } from '../conflict-summary'
import { BzsModal, ConfirmDangerModal, button, clear, h, iconEl } from '../kit'

/** 单列正文最多展示的字节数（更长的只截前 256 KB；撤回始终使用完整内容） */
const MAX_SHOW_BYTES = 256 * 1024

interface SideView {
  kind: 'text' | 'missing' | 'binary' | 'truncated'
  text: string
  size?: number
}

export interface ConflictRecordModalOptions {
  /** 撤回成功后回调（冲突页据此刷新） */
  onReverted?: () => void
}

export class ConflictRecordModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly record: ConflictRecord
  private readonly opts: ConflictRecordModalOptions
  private baseOpen = false
  private views: { local: SideView; remote: SideView; base: SideView } | null = null
  private loading = true
  private busy = false

  constructor(ctx: PageCtx, record: ConflictRecord, options: ConflictRecordModalOptions = {}) {
    super(ctx.app, {
      heading: ctx.t('cb.recTitle'),
      size: 'lg',
      fullMobile: true,
      className: 'bz-sync-v2-modal bz-sync-cb-recm',
    })
    this.ctx = ctx
    this.record = record
    this.opts = options
  }

  override onOpen(): void {
    super.onOpen()
    this.renderFooter()
    this.renderBody()
    void this.load()
  }

  private async readSide(which: 'base' | 'local' | 'remote'): Promise<Uint8Array | null> {
    try {
      return await this.ctx.host.engine.conflicts.content(this.record.id, which)
    } catch {
      return null
    }
  }

  private viewOf(bytes: Uint8Array | null): SideView {
    if (!bytes) return { kind: 'missing', text: '' }
    const binary = this.record.kind === 'file' && !isTextPath(this.record.path)
    if (binary) return { kind: 'binary', text: '', size: bytes.length }
    if (bytes.length > MAX_SHOW_BYTES) {
      return { kind: 'truncated', text: utf8Decode(bytes.subarray(0, MAX_SHOW_BYTES)), size: bytes.length }
    }
    const raw = utf8Decode(bytes)
    if (this.record.kind === 'record') {
      try {
        return { kind: 'text', text: JSON.stringify(JSON.parse(raw) as unknown, null, 2), size: bytes.length }
      } catch {
        /* 非 JSON 原样展示 */
      }
    }
    return { kind: 'text', text: raw, size: bytes.length }
  }

  private async load(): Promise<void> {
    const [base, local, remote] = await Promise.all([
      this.readSide('base'),
      this.readSide('local'),
      this.readSide('remote'),
    ])
    this.views = { local: this.viewOf(local), remote: this.viewOf(remote), base: this.viewOf(base) }
    this.loading = false
    this.renderBody()
  }

  private renderFooter(): void {
    const t = this.ctx.t
    this.setFooter([
      button('ghost', { label: t('cb.close'), onClick: () => this.close() }),
      button('primary', {
        label: t('cb.revertThis'),
        icon: 'undo-2',
        disabled: this.busy,
        onClick: () => {
          if (this.busy) return
          new ConfirmDangerModal(this.ctx.app, {
            heading: t('cb.revertTitle'),
            description: t('cb.revertDesc'),
            confirmLabel: t('cb.revertConfirmLabel'),
            cancelLabel: t('action.cancel'),
            onConfirm: () => void this.revert(),
          }).open()
        },
      }),
    ])
  }

  private async revert(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      const ok = await this.ctx.host.engine.revertResolvedConflict(this.record.id)
      this.close()
      if (ok) this.opts.onReverted?.()
    } catch {
      this.ctx.host.notify(this.ctx.t('cb.revertFailed', { n: 1 }), 4000)
    } finally {
      this.busy = false
    }
  }

  private renderBody(): void {
    const t = this.ctx.t
    const rec = this.record
    const body = this.bodyEl
    clear(body)
    const head = h('div', {
      cls: 'bz-sync-cb-rechead',
      children: [
        h('div', {
          cls: 'bz-sync-cb-recname-row',
          children: [
            h('span', {
              cls: 'bz-sync-cb-recion',
              children: [iconEl(rec.kind === 'record' ? 'database' : 'file-text')],
            }),
            h('div', {
              cls: 'bz-sync-cb-recname-main',
              children: [
                h('div', { cls: 'bz-sync-cb-recname', text: conflictDisplayName(rec) }),
                h('div', {
                  cls: 'bz-sync-cb-recsub',
                  text: t('cb.recMeta', {
                    time: formatDateTime(rec.resolvedAt ?? rec.createdAt),
                    peer: rec.peerName || '—',
                    summary: resolutionSummary(rec, t),
                  }),
                }),
                ...(rec.kind === 'record'
                  ? [h('div', { cls: 'bz-sync-cb-recpath', text: `${rec.path}${rec.recordId ? ` · ${rec.recordId}` : ''}` })]
                  : []),
              ],
            }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-cb-recnote',
          children: [iconEl('shield-check'), h('span', { text: t('cb.recNote') })],
        }),
      ],
    })
    body.append(head)

    if (this.loading || !this.views) {
      body.append(h('div', { cls: 'bz-sync-cb-loading', text: t('cb.loading') }))
      return
    }

    const peerName = rec.peerName || '—'
    body.append(
      h('div', {
        cls: 'bz-sync-cb-reccols',
        children: [
          this.col(t('cb.recLocalCol'), 'local', this.views.local),
          this.col(t('cb.recRemoteCol', { peer: peerName }), 'remote', this.views.remote),
        ],
      }),
    )

    const baseView = this.views.base
    const foldLabel = this.baseOpen ? t('cb.recFoldHide') : t('cb.recFold')
    body.append(
      h('button', {
        cls: ['bz-sync-cb-recfold', this.baseOpen ? 'is-open' : ''].filter(Boolean),
        attr: { type: 'button', 'aria-expanded': String(this.baseOpen) },
        events: {
          click: () => {
            this.baseOpen = !this.baseOpen
            this.renderBody()
          },
        },
        children: [iconEl('chevron-down'), h('span', { text: foldLabel })],
      }),
    )
    if (this.baseOpen) {
      body.append(
        baseView.kind === 'missing'
          ? h('div', { cls: 'bz-sync-cb-recnone', text: t('cb.recNoBase') })
          : h('div', { cls: 'bz-sync-cb-reccol is-base', children: [this.preOrNote(baseView)] }),
      )
    }
  }

  private col(title: string, which: 'local' | 'remote', view: SideView): HTMLElement {
    const t = this.ctx.t
    return h('div', {
      cls: 'bz-sync-cb-reccol',
      children: [
        h('div', {
          cls: 'bz-sync-cb-reccol-h',
          children: [
            h('span', { cls: `bz-sync-cb-coldot is-${which}` }),
            h('span', { cls: 'bz-sync-cb-reccol-t', text: title }),
            ...(view.size !== undefined
              ? [h('span', { cls: 'bz-sync-cb-colsz', text: formatBytes(view.size) })]
              : []),
          ],
        }),
        view.kind === 'missing' ? h('div', { cls: 'bz-sync-cb-recmiss', text: t('cb.recMissing') }) : this.preOrNote(view),
      ],
    })
  }

  private preOrNote(view: SideView): HTMLElement {
    const t = this.ctx.t
    if (view.kind === 'binary') {
      return h('div', { cls: 'bz-sync-cb-recnone', text: t('cb.recBinary', { size: formatBytes(view.size ?? 0) }) })
    }
    const children: HTMLElement[] = []
    if (view.kind === 'truncated') {
      children.push(h('div', { cls: 'bz-sync-cb-recwarn', text: t('cb.recTruncated', { kb: Math.round(MAX_SHOW_BYTES / 1024) }) }))
    }
    children.push(h('pre', { cls: 'bz-sync-cb-recpre', text: view.text.length > 0 ? view.text : ' ' }))
    return h('div', { cls: 'bz-sync-cb-reccol-b', children })
  }
}
