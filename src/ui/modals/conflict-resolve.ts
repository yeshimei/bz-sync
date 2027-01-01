/* ============================================================
 * bz sync · 单条冲突解决弹窗（src/ui/modals/conflict-resolve.ts）
 *
 * 复用工作台的冲突块列表（同一套块渲染、同一套 splitter / merge3 / fieldDiff 数据）：
 * 每个冲突块独立二选一（本地 / 远端），漂移（ConflictDriftError）自动重载三份内容。
 * 日常批量处理请用「冲突」页工作台；本弹窗服务于从别的页面直接点开某一条冲突的场景。
 * ============================================================ */
import { utf8Encode } from '../../core/bytes'
import { resolveMerge } from '../../core/merge3'
import { toFieldChoices, type BlockSide } from '../../core/conflict-blocks'
import { ConflictDriftError } from '../../core/engine'
import type { ConflictRecord } from '../../core/types'
import type { PageCtx } from '../contract'
import { conflictDisplayName } from '../conflict-summary'
import { loadConflictBlocks, renderBlockCard, renderGapRow, type LoadedConflict } from '../conflict-workbench'
import { BzsModal, button, clear, h } from '../kit'

export interface ConflictResolveOptions {
  /** 解决完成后回调（来源页面据此刷新列表）。 */
  onDone?: () => void
}

type Pick = BlockSide | null

export class ConflictResolveModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly conflict: ConflictRecord
  private readonly opts: ConflictResolveOptions
  private loaded: LoadedConflict | null = null
  private picks: Pick[] = []
  private expandedGaps = new Set<string>()
  private busy = false
  private drift = false
  private missing = false

  constructor(ctx: PageCtx, conflict: ConflictRecord, options: ConflictResolveOptions = {}) {
    super(ctx.app, {
      heading: conflictDisplayName(conflict),
      size: 'lg',
      fullMobile: true,
      className: 'bz-sync-v2-modal bz-sync-v2-form-modal bz-sync-resolver-modal bz-sync-cb-resolvem',
    })
    this.ctx = ctx
    this.conflict = conflict
    this.opts = options
  }

  override onOpen(): void {
    super.onOpen()
    void this.load()
  }

  private async load(): Promise<void> {
    clear(this.bodyEl)
    this.bodyEl.append(h('div', { cls: 'bz-sync-cb-loading', text: this.ctx.t('cb.loading') }))
    this.setFooter([])
    try {
      this.loaded = await loadConflictBlocks(this.ctx.host, this.conflict)
    } catch {
      this.loaded = null
      this.missing = true
    }
    if (this.loaded && this.loaded.missing) this.missing = true
    if (this.missing || !this.loaded) {
      clear(this.bodyEl)
      this.bodyEl.append(h('div', { cls: 'bz-sync-cb-error', text: this.ctx.t('cb.missingContent') }))
      this.setFooter([button('ghost', { label: this.ctx.t('cb.close'), onClick: () => this.close() })])
      return
    }
    this.picks = this.loaded.blocks.map(() => null)
    this.render()
  }

  private render(): void {
    const { t } = this.ctx
    const loaded = this.loaded
    if (!loaded) return
    clear(this.bodyEl)
    const c = this.conflict
    const nodes: HTMLElement[] = [
      h('div', {
        cls: 'bz-sync-cb-resolvemeta',
        children: [
          h('span', { cls: 'bz-sync-cb-kind', text: c.kind === 'record' ? t('ui2.kind.record') : t('ui2.kind.file') }),
          h('span', { text: c.path || c.label || '' }),
        ],
      }),
    ]
    if (this.drift) nodes.push(h('div', { cls: 'bz-sync-cb-drift', text: t('cb.driftNote') }))
    const note =
      loaded.wholeReason === 'deleted'
        ? t('cb.noteDelete')
        : loaded.wholeReason === 'no-base'
          ? t('cb.noteAddAdd')
          : loaded.wholeReason === 'binary'
            ? t('cb.noteBinary')
            : null
    if (note) nodes.push(h('div', { cls: 'bz-sync-cb-bnote', text: note }))

    const blocks = loaded.blocks
    if (blocks.length === 0) {
      nodes.push(h('div', { cls: 'bz-sync-cb-clean', text: t('cb.autoClean') }))
    } else {
      const gapKey = (k: string): string => `${c.id}:${k}`
      blocks.forEach((block, idx) => {
        if (loaded.mode === 'merge') {
          const gap = loaded.gaps.find((g) => g.before === idx)
          if (gap) {
            nodes.push(renderGapRow(gap, this.expandedGaps.has(gapKey(gap.key)), () => {
              const k = gapKey(gap.key)
              if (this.expandedGaps.has(k)) this.expandedGaps.delete(k)
              else this.expandedGaps.add(k)
              this.render()
            }, t))
          }
        }
        nodes.push(
          renderBlockCard({
            conflict: c,
            block,
            index: idx,
            pick: this.picks[idx] ?? null,
            showKeys: false,
            onPick: (side) => {
              if (this.busy) return
              this.picks[idx] = this.picks[idx] === side ? null : side
              this.render()
            },
            t,
          }),
        )
      })
      if (loaded.mode === 'merge') {
        const tail = loaded.gaps.find((g) => g.before === blocks.length)
        if (tail) {
          nodes.push(renderGapRow(tail, this.expandedGaps.has(gapKey(tail.key)), () => {
            const k = gapKey(tail.key)
            if (this.expandedGaps.has(k)) this.expandedGaps.delete(k)
            else this.expandedGaps.add(k)
            this.render()
          }, t))
        }
      }
      if (loaded.mode === 'record' && loaded.autoMerged > 0) {
        nodes.push(h('div', { cls: 'bz-sync-cb-footnote', text: t('cb.autoFields', { n: blocks.length + loaded.autoMerged, m: loaded.autoMerged }) }))
      }
    }
    this.bodyEl.append(h('div', { cls: 'bz-sync-cb-resolvebody', children: nodes }))

    const pending = this.picks.filter((p) => p === null).length
    const ready = !this.busy && blocks.length > 0 && pending === 0
    this.setFooter([
      button('ghost', { label: t('action.cancel'), onClick: () => this.close() }),
      button('primary', {
        label: this.busy ? t('cb.applying') : pending > 0 ? t('cb.applyShort', { k: pending }) : t('cb.applyN', { n: 1, m: blocks.length }),
        disabled: !ready,
        onClick: () => void this.apply(),
      }),
    ])
  }

  private async apply(): Promise<void> {
    if (this.busy || !this.loaded) return
    const sides = this.picks.filter((p): p is BlockSide => p === 'local' || p === 'remote')
    if (sides.length !== this.loaded.blocks.length) return
    this.busy = true
    this.render()
    try {
      const c = this.conflict
      if (c.kind === 'file') {
        if (this.loaded.mode === 'merge' && this.loaded.merged) {
          const merged = this.loaded.merged
          const text = resolveMerge(merged, sides, merged.doc.eol, merged.doc.trailingNewline)
          await this.ctx.host.engine.resolveFileConflict(c.id, 'merge', utf8Encode(text), sides)
        } else {
          const side = sides[0] ?? 'local'
          await this.ctx.host.engine.resolveFileConflict(c.id, side, undefined, [side])
        }
      } else if (this.loaded.mode === 'record') {
        await this.ctx.host.engine.resolveRecordConflict(c.id, toFieldChoices(this.loaded.blocks, sides), undefined, sides)
      } else {
        const side = sides[0] ?? 'local'
        await this.ctx.host.engine.resolveRecordConflict(c.id, {}, side, [side])
      }
      this.busy = false
      this.close()
      this.opts.onDone?.()
    } catch (error) {
      this.busy = false
      if (error instanceof ConflictDriftError) {
        this.drift = true
        this.ctx.host.notify(this.ctx.t('conflicts.drift'), 4000)
        await this.load()
        if (!this.missing) this.render()
        return
      }
      throw error
    }
  }
}
