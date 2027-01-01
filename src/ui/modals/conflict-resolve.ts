/* ============================================================
 * bz sync · 冲突解决弹窗
 *
 * 文件：三列对比（本地 / 对方 / 合并预览），可逐块取舍；
 * 记录：逐字段取舍；一边删除一边修改只能整条取舍。
 * 保留本地 / 保留对方属不可逆覆盖，走二次确认；解决走 host 引擎真实方法。
 * ============================================================ */
import { utf8Decode, utf8Encode } from '../../core/bytes'
import { mergeTexts, resolveMerge, type MergeResult } from '../../core/merge3'

type MergedResult = MergeResult & { text: string }
import { fieldDiff, fieldMatches } from '../../core/record'
import { splitLines, isTextPath } from '../../core/text'
import { MAX_MERGE_BYTES, type ConflictRecord, type JsonRecord } from '../../core/types'
import { ConflictDriftError } from '../../core/engine'
import type { PageCtx } from '../contract'
import {
  BzsModal,
  button,
  clear,
  ConfirmDangerModal,
  h,
  stack,
} from '../kit'

export interface ConflictResolveOptions {
  /** 解决完成后回调（来源冲突页据此刷新列表）。 */
  onDone?: () => void
}

interface ParsedSides {
  base?: JsonRecord
  local?: JsonRecord
  remote?: JsonRecord
}

export class ConflictResolveModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly conflict: ConflictRecord
  private readonly opts: ConflictResolveOptions
  private blockChoices: Array<'local' | 'remote'> = []
  private fieldChoices: Record<string, 'local' | 'remote'> = {}
  private activeMerged: MergedResult | null = null
  private activeEol: '\n' | '\r\n' = '\n'
  private activeTrailing = false
  private merging = false

  constructor(ctx: PageCtx, conflict: ConflictRecord, options: ConflictResolveOptions = {}) {
    super(ctx.app, { heading: ctx.t('resolver.title'), size: 'lg', fullMobile: true, className: 'bz-sync-v2-modal bz-sync-v2-form-modal bz-sync-resolver-modal' })
    this.ctx = ctx
    this.conflict = conflict
    this.opts = options
  }

  override onOpen(): void {
    super.onOpen()
    void this.render()
  }

  private async render(): Promise<void> {
    clear(this.bodyEl)

    this.bodyEl.append(
      h('div', { cls: 'bz-sync-conflict-path bz-sync-row-meta', text: this.conflict.path }),
    )
    if (this.conflict.recordId) {
      this.bodyEl.append(
        h('div', {
          cls: 'bz-sync-row-meta',
          text: `${this.conflict.label} · ${this.conflict.recordId}`,
        }),
      )
    }

    if (this.conflict.kind === 'record') {
      await this.renderRecord()
    } else {
      await this.renderFile()
    }
  }

  private async readText(which: 'base' | 'local' | 'remote'): Promise<string | null> {
    const bytes = await this.ctx.host.engine.conflicts.content(this.conflict.id, which)
    if (!bytes) return null
    if (bytes.length > MAX_MERGE_BYTES) return null
    return utf8Decode(bytes)
  }

  /* ── 文件冲突 ──────────────────────────────────────────────── */

  private async renderFile(): Promise<void> {
    const t = this.ctx.t
    const [base, local, remote] = await Promise.all([
      this.readText('base'),
      this.readText('local'),
      this.readText('remote'),
    ])
    const binary = !isTextPath(this.conflict.path) || base === null || local === null || remote === null

    if (local === null && remote === null) {
      this.bodyEl.append(h('div', { cls: 'bz-sync-row-meta', text: t('resolver.deleted') }))
      this.setFooter([button('ghost', { label: t('resolver.cancel'), onClick: () => this.close() })])
      return
    }

    let merged: MergedResult | null = null
    if (!binary && base !== null && local !== null && remote !== null) {
      merged = mergeTexts(base, local, remote)
      this.blockChoices = merged.conflicts.map(() => 'local')
      const localDoc = splitLines(local)
      this.activeMerged = merged
      this.activeEol = localDoc.eol
      this.activeTrailing = localDoc.trailingNewline
    } else {
      this.activeMerged = null
    }

    this.bodyEl.append(
      h('div', {
        cls: 'bz-sync-compare',
        children: [
          this.compareCol(t('resolver.local'), local),
          this.compareCol(t('resolver.remote'), remote),
          this.compareCol(
            t('resolver.merge'),
            merged ? merged.text : null,
            merged ? undefined : t('resolver.binary'),
          ),
        ],
      }),
    )

    if (merged && merged.conflicts.length > 0) {
      this.bodyEl.append(
        stack(
          merged.conflicts.map((block, index) =>
            h('div', {
              cls: 'bz-sync-block',
              children: [
                h('div', { cls: 'bz-sync-block-title', text: t('resolver.block', { n: index + 1 }) }),
                this.choiceRow('local', t('resolver.useLocal'), block.local.join('\n') || ' ', index),
                this.choiceRow('remote', t('resolver.useRemote'), block.remote.join('\n') || ' ', index),
              ],
            }),
          ),
        ),
      )
    }

    const canMerge = merged !== null
    this.setFooter([
      button('ink', { label: t('action.keepLocal'), onClick: () => this.confirmKeep('local') }),
      button('ink', { label: t('action.keepRemote'), onClick: () => this.confirmKeep('remote') }),
      button('primary', {
        label: t('action.applyMerge'),
        disabled: !canMerge || this.merging,
        onClick: () => void this.applyMerge(),
      }),
    ])
  }

  private compareCol(title: string, text: string | null, note?: string): HTMLElement {
    return h('div', {
      cls: 'bz-sync-compare-col',
      children: [
        h('div', { cls: 'bz-sync-compare-title', text: title }),
        text !== null
          ? h('pre', { cls: 'bz-sync-pre', text: text })
          : h('div', { cls: 'bz-sync-row-meta', text: note ?? this.ctx.t('resolver.deleted') }),
      ],
    })
  }

  private choiceRow(side: 'local' | 'remote', label: string, body: string, index: number): HTMLElement {
    return h('label', {
      cls: 'bz-sync-choice',
      children: [
        h('input', {
          attr: { type: 'radio', name: `bz-sync-block-${index}` },
          events: {
            change: (event) => {
              const radio = event.target as HTMLInputElement
              if (radio.checked) {
                this.blockChoices[index] = side
                this.refreshMergePreview()
              }
            },
          },
        }),
        h('span', { cls: 'bz-sync-choice-label', text: label }),
        h('pre', { cls: 'bz-sync-pre bz-sync-pre-inline', text: body }),
      ],
    })
  }

  private refreshMergePreview(): void {
    if (!this.activeMerged) return
    const preview = this.bodyEl.querySelector('.bz-sync-compare-col:last-child .bz-sync-pre')
    if (preview) {
      preview.textContent = resolveMerge(
        this.activeMerged,
        this.blockChoices,
        this.activeEol,
        this.activeTrailing,
      )
    }
  }

  private confirmKeep(side: 'local' | 'remote'): void {
    const t = this.ctx.t
    new ConfirmDangerModal(this.ctx.app, {
      heading: t('confirm.dangerTitle'),
      description: side === 'local' ? t('resolver.confirmKeepLocal') : t('resolver.confirmKeepRemote'),
      confirmLabel: side === 'local' ? t('action.keepLocal') : t('action.keepRemote'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => void this.resolveFile(side),
    }).open()
  }

  /** 漂移拒绝：提示重载，不关闭弹窗、不覆盖新改动；其它错误照常抛出。 */
  private handleDrift(error: unknown): boolean {
    if (!(error instanceof ConflictDriftError)) return false
    this.ctx.host.notify(this.ctx.t('conflicts.drift'), 4000)
    return true
  }

  private async resolveFile(side: 'local' | 'remote'): Promise<void> {
    try {
      await this.ctx.host.engine.resolveFileConflict(this.conflict.id, side)
    } catch (error) {
      if (this.handleDrift(error)) return
      throw error
    }
    this.close()
    this.opts.onDone?.()
  }

  private async applyMerge(): Promise<void> {
    if (this.merging || !this.activeMerged) return
    this.merging = true
    try {
      const text = resolveMerge(
        this.activeMerged,
        this.blockChoices,
        this.activeEol,
        this.activeTrailing,
      )
      await this.ctx.host.engine.resolveFileConflict(this.conflict.id, 'merge', utf8Encode(text))
      this.close()
      this.opts.onDone?.()
    } catch (error) {
      if (this.handleDrift(error)) return
      throw error
    } finally {
      this.merging = false
    }
  }

  /* ── 记录冲突 ─────────────────────────────────────────────── */

  private async renderRecord(): Promise<void> {
    const t = this.ctx.t
    const [baseText, localText, remoteText] = await Promise.all([
      this.readText('base'),
      this.readText('local'),
      this.readText('remote'),
    ])
    const parse = (text: string | null): JsonRecord | undefined => {
      if (!text) return undefined
      try {
        return JSON.parse(text) as JsonRecord
      } catch {
        return undefined
      }
    }
    const sides: ParsedSides = { base: parse(baseText), local: parse(localText), remote: parse(remoteText) }

    if (!sides.local && !sides.remote) {
      this.bodyEl.append(h('div', { cls: 'bz-sync-row-meta', text: t('resolver.deleted') }))
      this.setFooter([button('ghost', { label: t('resolver.cancel'), onClick: () => this.close() })])
      return
    }

    // 一边删除、一边修改：只能整条取舍，不做字段级合并
    if (!sides.local || !sides.remote) {
      const surviving = sides.local ?? sides.remote ?? {}
      this.bodyEl.append(
        h('div', {
          cls: 'bz-sync-note-line',
          text: sides.local ? t('resolver.remoteDeleted') : t('resolver.localDeleted'),
        }),
        h('div', {
          cls: 'bz-sync-version-card',
          children: [
            h('div', { cls: 'bz-sync-compare-title', text: this.conflict.label }),
            h('pre', {
              cls: 'bz-sync-pre',
              text: JSON.stringify(surviving, null, 2).slice(0, 3000),
            }),
          ],
        }),
      )
      this.setFooter([
        button('ink', { label: t('action.keepLocal'), onClick: () => this.confirmRecordKeep('local') }),
        button('ink', { label: t('action.keepRemote'), onClick: () => this.confirmRecordKeep('remote') }),
        button('ghost', { label: t('resolver.cancel'), onClick: () => this.close() }),
      ])
      return
    }

    const allDiffs = fieldDiff(sides.base, sides.local, sides.remote)
    // JSON 文档类记录：引擎已自动合并的字段不再让用户二选一，只展示真正需要决定的冲突字段
    const neededFields = this.conflict.fields ?? []
    const diffs = neededFields.length > 0 ? allDiffs.filter((diff) => fieldMatches(neededFields, diff.field)) : allDiffs
    const deepMerged = allDiffs.length - diffs.length
    this.fieldChoices = {}
    this.bodyEl.append(
      stack(
        diffs.map((diff) => {
          this.fieldChoices[diff.field] = 'local'
          return h('div', {
            cls: 'bz-sync-field-card',
            children: [
              h('div', { cls: 'bz-sync-field-name', text: diff.field }),
              this.recordChoice('local', diff.field, t('resolver.local'), diff.local),
              this.recordChoice('remote', diff.field, t('resolver.remote'), diff.remote),
            ],
          })
        }),
      ),
    )

    const autoCount = autoMergedCount(sides) + Math.max(0, deepMerged)
    if (autoCount > 0) {
      this.bodyEl.append(
        h('div', { cls: 'bz-sync-row-meta', text: t('resolver.autoFields', { n: autoCount }) }),
      )
    }

    this.setFooter([
      button('ghost', { label: t('resolver.cancel'), onClick: () => this.close() }),
      button('primary', {
        label: t('resolver.applyRecord'),
        disabled: this.merging,
        onClick: () => void this.applyRecord(),
      }),
    ])
  }

  private recordChoice(
    side: 'local' | 'remote',
    field: string,
    label: string,
    value: unknown,
  ): HTMLElement {
    return h('label', {
      cls: 'bz-sync-choice',
      children: [
        h('input', {
          attr: { type: 'radio', name: `bz-sync-field-${field}` },
          events: {
            change: (event) => {
              const radio = event.target as HTMLInputElement
              if (radio.checked) this.fieldChoices[field] = side
            },
          },
        }),
        h('span', { cls: 'bz-sync-choice-label', text: label }),
        h('code', { cls: 'bz-sync-field-value', text: formatValue(value, this.ctx.t('resolver.deleted')) }),
      ],
    })
  }

  private confirmRecordKeep(side: 'local' | 'remote'): void {
    const t = this.ctx.t
    new ConfirmDangerModal(this.ctx.app, {
      heading: t('confirm.dangerTitle'),
      description: side === 'local' ? t('resolver.confirmKeepLocal') : t('resolver.confirmKeepRemote'),
      confirmLabel: side === 'local' ? t('action.keepLocal') : t('action.keepRemote'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => void this.resolveRecord(side),
    }).open()
  }

  private async resolveRecord(side: 'local' | 'remote'): Promise<void> {
    try {
      await this.ctx.host.engine.resolveRecordConflict(this.conflict.id, {}, side)
    } catch (error) {
      if (this.handleDrift(error)) return
      throw error
    }
    this.close()
    this.opts.onDone?.()
  }

  private async applyRecord(): Promise<void> {
    if (this.merging) return
    this.merging = true
    try {
      await this.ctx.host.engine.resolveRecordConflict(this.conflict.id, this.fieldChoices)
      this.close()
      this.opts.onDone?.()
    } catch (error) {
      if (this.handleDrift(error)) return
      throw error
    } finally {
      this.merging = false
    }
  }
}

function formatValue(value: unknown, deletedLabel: string): string {
  if (value === undefined) return deletedLabel
  if (typeof value === 'string') return value
  if (value === null) return 'null'
  return JSON.stringify(value)
}

function autoMergedCount(sides: ParsedSides): number {
  const local = sides.local ?? {}
  const remote = sides.remote ?? {}
  const base = sides.base ?? {}
  const fields = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])
  const conflicts = new Set(fieldDiff(sides.base, local, remote).map((diff) => diff.field))
  let count = 0
  for (const field of fields) {
    if ([...conflicts].some((c) => fieldMatches([field], c))) continue
    const l = JSON.stringify(local[field])
    const r = JSON.stringify(remote[field])
    const b = JSON.stringify(base[field])
    if (l === r) continue
    if (l === b || r === b) count += 1
  }
  return count
}
