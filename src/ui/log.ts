/** 同步台账：最近 200 条人话记录，按时间倒序。 */
import { Modal } from 'obsidian'

import type { LedgerEntry } from '../core/types'
import { formatDateTime, makeButton, makeCard } from './common'
import type { SyncHost } from './host'

const ACTION_LABEL: Record<LedgerEntry['action'], string> = {
  'sync-start': 'log.action.sync-start',
  'sync-end': 'log.action.sync-end',
  pull: 'log.action.pull',
  push: 'log.action.push',
  'delete-local': 'log.action.delete-local',
  'delete-remote': 'log.action.delete-remote',
  'auto-merge': 'log.action.auto-merge',
  conflict: 'log.action.conflict',
  resolve: 'log.action.resolve',
  error: 'log.action.error',
  pair: 'log.action.pair',
  'server-start': 'log.action.server-start',
}

export class LogModal extends Modal {
  private host: SyncHost

  constructor(host: SyncHost) {
    super(host.app)
    this.host = host
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    void this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private async render(): Promise<void> {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    const head = el.createDiv('bz-sync-title-row')
    head.createEl('h2', { text: t('log.title'), cls: 'bz-sync-title' })
    const entries = await this.host.engine.ledgerTail(200)
    if (entries.length > 0) {
      makeButton(head, t('log.clear'), () => {
        void this.host.engine.clearLedger().then(() => this.render())
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
    }

    if (entries.length === 0) {
      el.createDiv({ text: t('log.empty'), cls: 'bz-sync-empty' })
      return
    }

    const list = el.createDiv('bz-sync-log-list')
    for (const entry of entries) {
      const row = makeCard(list, 'bz-sync-log-row')
      const main = row.createDiv('bz-sync-log-main')
      const title = main.createDiv('bz-sync-log-title')
      title.createSpan({ text: t(ACTION_LABEL[entry.action] as Parameters<typeof t>[0]) })
      if (entry.peerName) title.createSpan({ text: ` · ${entry.peerName}`, cls: 'bz-sync-muted' })
      if (entry.path) main.createDiv({ text: entry.path, cls: 'bz-sync-mono bz-sync-muted bz-sync-log-path' })
      if (entry.detail) main.createDiv({ text: entry.detail, cls: 'bz-sync-muted bz-sync-log-detail' })
      row.createDiv({ text: formatDateTime(entry.at), cls: 'bz-sync-log-time' })
    }
  }
}
