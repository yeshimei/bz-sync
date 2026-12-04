/** 回收站：同步替换/删除的文件副本，可还原，也可一次清空。 */
import { Modal } from 'obsidian'

import { formatDateTime, makeButton, makeCard } from './common'
import { ConfirmModal } from './center'
import type { SyncHost } from './host'

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export class TrashModal extends Modal {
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
    const items = await this.host.engine.listTrash()
    const head = el.createDiv('bz-sync-title-row')
    head.createEl('h2', { text: t('trash.title'), cls: 'bz-sync-title' })
    if (items.length > 0) {
      makeButton(
        head,
        t('trash.clear'),
        () => {
          new ConfirmModal(this.host, t('trash.clearConfirm'), () => {
            void this.host.engine.clearTrash().then(() => this.render())
          }).open()
        },
        'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small',
      )
    }

    el.createEl('p', { text: t('trash.hint'), cls: 'bz-sync-muted bz-sync-trash-hint' })
    if (items.length === 0) {
      el.createDiv({ text: t('trash.empty'), cls: 'bz-sync-empty' })
      return
    }

    const list = el.createDiv('bz-sync-trash-list')
    for (const item of items) {
      const row = makeCard(list, 'bz-sync-trash-row')
      const main = row.createDiv('bz-sync-trash-main')
      main.createDiv({ text: item.path, cls: 'bz-sync-trash-path' })
      main.createDiv({ text: `${formatSize(item.size)} · ${formatDateTime(item.at)}`, cls: 'bz-sync-muted bz-sync-trash-meta' })
      makeButton(
        row,
        t('trash.restore'),
        () => {
          void this.host.engine.restoreTrash(item.name).then((path) => {
            if (path) this.host.notify(t('trash.restored', { path }))
            void this.render()
          })
        },
        'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small',
      )
    }
  }
}
