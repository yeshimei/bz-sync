/** 冲突中心与解决器：先二选一，再逐块 / 逐字段。 */
import { Modal } from 'obsidian'

import { utf8Decode, utf8Encode } from '../core/bytes'
import { mergeTexts, resolveMerge } from '../core/merge3'
import { fieldDiff } from '../core/record'
import { splitLines, isTextPath } from '../core/text'
import { MAX_MERGE_BYTES, type ConflictRecord, type JsonRecord } from '../core/types'
import { formatDateTime, makeButton, makeCard, type T } from './common'
import { ConfirmModal } from './center'
import type { SyncHost } from './host'

function reasonLabel(reason: ConflictRecord['reason'], t: T): string {
  return t(`conflicts.reason.${reason}` as Parameters<T>[0])
}

export class ConflictCenterModal extends Modal {
  private host: SyncHost
  private timer: number | null = null

  constructor(host: SyncHost) {
    super(host.app)
    this.host = host
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
    this.timer = window.setInterval(() => this.render(), 1200)
  }

  override onClose(): void {
    if (this.timer) window.clearInterval(this.timer)
    this.timer = null
    this.contentEl.empty()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    const list = this.host.engine.listConflicts()
    const open = list.filter((item) => item.status === 'open')
    el.createEl('h2', { text: t('conflicts.title'), cls: 'bz-sync-title' })
    el.createDiv({ text: t('conflicts.openCount', { n: open.length }), cls: 'bz-sync-muted' })

    if (open.length === 0) {
      el.createDiv({ text: t('conflicts.empty'), cls: 'bz-sync-empty bz-sync-empty-large' })
      return
    }

    for (const conflict of open) {
      const card = makeCard(el, 'bz-sync-conflict-card')
      const head = card.createDiv('bz-sync-conflict-head')
      head.createSpan({ text: conflict.label, cls: 'bz-sync-conflict-name' })
      head.createSpan({ text: reasonLabel(conflict.reason, t), cls: 'bz-sync-tag bz-sync-tag-warn' })
      if (conflict.path !== conflict.label) {
        card.createDiv({ text: conflict.path, cls: 'bz-sync-muted bz-sync-mono' })
      }
      card.createDiv({
        text: `${t('conflicts.from', { name: conflict.peerName })} · ${formatDateTime(conflict.createdAt)}`,
        cls: 'bz-sync-muted',
      })
      const actions = card.createDiv('bz-sync-actions')
      makeButton(actions, t('conflicts.resolve'), () => {
        this.close()
        this.host.openResolver(conflict)
      }, 'bz-sync-btn bz-sync-btn-primary')
      makeButton(actions, t('conflicts.ignore'), () => {
        new ConfirmModal(this.host, t('conflicts.ignoreConfirm'), () => {
          void this.host.engine.ignoreConflict(conflict.id).then(() => this.render())
        }).open()
      }, 'bz-sync-btn bz-sync-btn-ghost')
    }
  }
}

interface ParsedSides {
  base?: JsonRecord
  local?: JsonRecord
  remote?: JsonRecord
}

export class ResolverModal extends Modal {
  private host: SyncHost
  private conflict: ConflictRecord
  private choices: Array<'local' | 'remote'> = []
  private previewOn = false

  constructor(host: SyncHost, conflict: ConflictRecord) {
    super(host.app)
    this.host = host
    this.conflict = conflict
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.modalEl.addClass('bz-sync-resolver')
    void this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private async render(): Promise<void> {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    el.createEl('h2', { text: t('resolver.title'), cls: 'bz-sync-title' })
    el.createDiv({ text: this.conflict.path, cls: 'bz-sync-muted bz-sync-mono' })
    if (this.conflict.recordId) {
      el.createDiv({ text: `${this.conflict.label} · ${this.conflict.recordId}`, cls: 'bz-sync-muted' })
    }

    if (this.conflict.kind === 'record') {
      await this.renderRecord(el)
    } else {
      await this.renderFile(el)
    }
  }

  private async readText(which: 'base' | 'local' | 'remote'): Promise<string | null> {
    const bytes = await this.host.engine.conflicts.content(this.conflict.id, which)
    if (!bytes) return null
    if (bytes.length > MAX_MERGE_BYTES) return null
    return utf8Decode(bytes)
  }

  private async renderFile(el: HTMLElement): Promise<void> {
    const t = this.host.t
    const [base, local, remote] = await Promise.all([
      this.readText('base'),
      this.readText('local'),
      this.readText('remote'),
    ])
    const binary = !isTextPath(this.conflict.path) || base === null || local === null || remote === null

    if (local === null && remote === null) {
      el.createDiv({ text: t('resolver.deleted'), cls: 'bz-sync-muted' })
      return
    }

    const baseDoc = base === null ? null : splitLines(base)
    const localDoc = local === null ? null : splitLines(local)
    const remoteDoc = remote === null ? null : splitLines(remote)

    const grid = el.createDiv('bz-sync-version-grid')
    for (const side of ['local', 'remote'] as const) {
      const card = makeCard(grid, 'bz-sync-version-card')
      card.createDiv({ text: side === 'local' ? t('resolver.local') : t('resolver.remote'), cls: 'bz-sync-version-title' })
      const doc = side === 'local' ? localDoc : remoteDoc
      if (!doc) {
        card.createDiv({ text: t('resolver.deleted'), cls: 'bz-sync-muted' })
        continue
      }
      card.createDiv({ text: t('resolver.lines', { n: doc.lines.length }), cls: 'bz-sync-muted' })
      if (baseDoc && !binary) {
        const delta = diffDelta(baseDoc.lines, doc.lines)
        card.createDiv({ text: t('resolver.delta', { a: delta.added, r: delta.removed }), cls: 'bz-sync-muted' })
      }
    }

    if (binary) {
      el.createDiv({ text: t('resolver.binary'), cls: 'bz-sync-note' })
    }

    const quick = el.createDiv('bz-sync-footer')
    makeButton(quick, t('resolver.keepLocal'), () => {
      void this.host.engine.resolveFileConflict(this.conflict.id, 'local')
      this.close()
    }, 'bz-sync-btn bz-sync-btn-primary')
    makeButton(quick, t('resolver.keepRemote'), () => {
      void this.host.engine.resolveFileConflict(this.conflict.id, 'remote')
      this.close()
    }, 'bz-sync-btn')
    if (!binary && base !== null && local !== null && remote !== null) {
      makeButton(quick, t('resolver.merge'), () => this.renderDiff(el, base, local, remote), 'bz-sync-btn bz-sync-btn-ghost')
    }
  }

  private renderDiff(el: HTMLElement, base: string, local: string, remote: string): void {
    const t = this.host.t
    el.empty()
    el.createEl('h2', { text: t('resolver.title'), cls: 'bz-sync-title' })
    el.createDiv({ text: this.conflict.path, cls: 'bz-sync-muted bz-sync-mono' })

    const merged = mergeTexts(base, local, remote)
    if (merged.conflicts.length === 0) {
      el.createDiv({ text: t('resolver.preview'), cls: 'bz-sync-section-title' })
      el.createEl('pre', { text: merged.text, cls: 'bz-sync-pre' })
      const footer = el.createDiv('bz-sync-footer')
      makeButton(footer, t('resolver.apply'), () => {
        void this.host.engine.resolveFileConflict(this.conflict.id, 'merge', utf8Encode(merged.text))
        this.close()
      }, 'bz-sync-btn bz-sync-btn-primary')
      makeButton(footer, t('resolver.cancel'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
      return
    }

    const localDoc = splitLines(local)
    this.choices = merged.conflicts.map(() => 'local')
    const list = el.createDiv('bz-sync-blocks')

    merged.conflicts.forEach((block, index) => {
      const card = makeCard(list, 'bz-sync-block')
      card.createDiv({ text: t('resolver.block', { n: index + 1 }), cls: 'bz-sync-block-title' })
      for (const side of ['local', 'remote'] as const) {
        const row = card.createEl('label', { cls: 'bz-sync-choice' })
        const radio = row.createEl('input', { type: 'radio' })
        radio.name = `bz-sync-block-${index}`
        radio.checked = side === 'local'
        radio.addEventListener('change', () => {
          if (radio.checked) this.choices[index] = side
          if (this.previewOn) this.updatePreview(previewEl, merged, localDoc.eol, localDoc.trailingNewline)
        })
        row.createSpan({ text: side === 'local' ? t('resolver.useLocal') : t('resolver.useRemote'), cls: 'bz-sync-choice-label' })
        const body = row.createEl('pre', {
          text: (side === 'local' ? block.local : block.remote).join('\n') || ' ',
          cls: 'bz-sync-pre bz-sync-pre-inline',
        })
        body.toggleClass('bz-sync-pre-empty', (side === 'local' ? block.local : block.remote).length === 0)
      }
    })

    const previewRow = el.createEl('label', { cls: 'bz-sync-checkbox-row' })
    const checkbox = previewRow.createEl('input', { type: 'checkbox' })
    previewRow.createSpan({ text: t('resolver.preview') })
    const previewEl = el.createEl('pre', { text: '', cls: 'bz-sync-pre bz-sync-pre-preview' })
    previewEl.toggleClass('bz-sync-hidden', true)
    this.previewOn = false
    checkbox.addEventListener('change', () => {
      this.previewOn = checkbox.checked
      previewEl.toggleClass('bz-sync-hidden', !checkbox.checked)
      if (checkbox.checked) this.updatePreview(previewEl, merged, localDoc.eol, localDoc.trailingNewline)
    })

    const footer = el.createDiv('bz-sync-footer')
    makeButton(footer, t('resolver.apply'), () => {
      const text = resolveMerge(merged, this.choices, localDoc.eol, localDoc.trailingNewline)
      void this.host.engine.resolveFileConflict(this.conflict.id, 'merge', utf8Encode(text))
      this.close()
    }, 'bz-sync-btn bz-sync-btn-primary')
    makeButton(footer, t('resolver.cancel'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
  }

  private updatePreview(el: HTMLElement, merged: ReturnType<typeof mergeTexts>, eol: '\n' | '\r\n', trailing: boolean): void {
    el.setText(resolveMerge(merged, this.choices, eol, trailing))
  }

  private async renderRecord(el: HTMLElement): Promise<void> {
    const t = this.host.t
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
      el.createDiv({ text: t('resolver.deleted'), cls: 'bz-sync-muted' })
      return
    }

    // 一边删除、一边修改：只能整条取舍，不做字段级合并
    if (!sides.local || !sides.remote) {
      el.createDiv({
        text: sides.local ? t('resolver.remoteDeleted') : t('resolver.localDeleted'),
        cls: 'bz-sync-note',
      })
      const surviving = sides.local ?? sides.remote ?? {}
      const preview = makeCard(el, 'bz-sync-version-card bz-sync-record-preview')
      preview.createDiv({ text: this.conflict.label, cls: 'bz-sync-version-title' })
      preview.createEl('pre', {
        text: JSON.stringify(surviving, null, 2).slice(0, 3000),
        cls: 'bz-sync-pre',
      })
      const footer = el.createDiv('bz-sync-footer')
      makeButton(footer, t('resolver.keepLocal'), () => {
        void this.host.engine.resolveRecordConflict(this.conflict.id, {}, 'local')
        this.close()
      }, 'bz-sync-btn bz-sync-btn-primary')
      makeButton(footer, t('resolver.keepRemote'), () => {
        void this.host.engine.resolveRecordConflict(this.conflict.id, {}, 'remote')
        this.close()
      }, 'bz-sync-btn')
      makeButton(footer, t('resolver.cancel'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
      return
    }

    const local = sides.local
    const remote = sides.remote
    const diffs = fieldDiff(sides.base, local, remote)
    const conflictFields = diffs.map((diff) => diff.field)

    if (conflictFields.length === 0) {
      el.createDiv({ text: t('resolver.autoFields', { n: 0 }), cls: 'bz-sync-muted' })
    }

    const choices: Record<string, 'local' | 'remote'> = {}
    const list = el.createDiv('bz-sync-fields')
    for (const diff of diffs) {
      const card = makeCard(list, 'bz-sync-field-card')
      card.createDiv({ text: diff.field, cls: 'bz-sync-field-name' })
      for (const side of ['local', 'remote'] as const) {
        const row = card.createEl('label', { cls: 'bz-sync-choice' })
        const radio = row.createEl('input', { type: 'radio' })
        radio.name = `bz-sync-field-${diff.field}`
        radio.checked = side === 'local'
        choices[diff.field] = 'local'
        radio.addEventListener('change', () => {
          if (radio.checked) choices[diff.field] = side
        })
        row.createSpan({ text: side === 'local' ? t('resolver.local') : t('resolver.remote'), cls: 'bz-sync-choice-label' })
        row.createEl('code', {
          text: formatValue(side === 'local' ? diff.local : diff.remote, t('resolver.deleted')),
          cls: 'bz-sync-field-value',
        })
      }
    }

    const autoCount = autoMergedCount(sides)
    if (autoCount > 0) el.createDiv({ text: t('resolver.autoFields', { n: autoCount }), cls: 'bz-sync-muted' })

    const footer = el.createDiv('bz-sync-footer')
    makeButton(footer, t('resolver.applyRecord'), () => {
      void this.host.engine.resolveRecordConflict(this.conflict.id, choices)
      this.close()
    }, 'bz-sync-btn bz-sync-btn-primary')
    makeButton(footer, t('resolver.cancel'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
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
    if (conflicts.has(field)) continue
    const l = JSON.stringify(local[field])
    const r = JSON.stringify(remote[field])
    const b = JSON.stringify(base[field])
    if (l === r) continue
    if (l === b || r === b) count += 1
  }
  return count
}

function diffDelta(base: string[], next: string[]): { added: number; removed: number } {
  let prefix = 0
  while (prefix < base.length && prefix < next.length && base[prefix] === next[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < base.length - prefix &&
    suffix < next.length - prefix &&
    base[base.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1
  }
  return {
    added: Math.max(0, next.length - prefix - suffix),
    removed: Math.max(0, base.length - prefix - suffix),
  }
}
