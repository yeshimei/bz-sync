/** 文件历史版本：按时间列出，恢复前先把当前内容留一份快照。 */
import { Modal } from 'obsidian'

import type { VersionEntry } from '../core/types'
import { formatRelative, makeButton, makeCard } from './common'
import { ConfirmModal } from './center'
import type { SyncHost } from './host'

export class VersionsModal extends Modal {
  private host: SyncHost
  private path: string

  constructor(host: SyncHost, path: string) {
    super(host.app)
    this.host = host
    this.path = path
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    el.createEl('h2', { text: t('versions.title'), cls: 'bz-sync-title' })
    el.createDiv({ text: this.path, cls: 'bz-sync-mono bz-sync-muted bz-sync-note' })

    const versions = this.host.fileVersions(this.path)
    if (versions.length === 0) {
      el.createDiv({ text: t('versions.empty'), cls: 'bz-sync-muted bz-sync-note' })
      const footer = el.createDiv('bz-sync-footer')
      makeButton(footer, t('pair.qrDone'), () => this.close(), 'bz-sync-btn bz-sync-btn-primary')
      return
    }

    for (const version of versions) {
      const row = makeCard(el, 'bz-sync-version-row')
      const main = row.createDiv('bz-sync-version-main')
      main.createDiv({ text: formatRelative(version.at, t), cls: 'bz-sync-version-time' })
      main.createDiv({
        text: `${version.size} B · ${version.hash.slice(0, 8)} · ${this.sourceLabel(version)}`,
        cls: 'bz-sync-mono bz-sync-muted',
      })
      makeButton(row, t('versions.restore'), () => {
        new ConfirmModal(this.host, t('versions.confirm'), () => {
          void this.restore(version)
        }, t('versions.restore'), t('resolver.cancel')).open()
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
    }
  }

  private sourceLabel(version: VersionEntry): string {
    switch (version.source) {
      case 'pull':
        return this.host.t('versions.source.pull')
      case 'push':
        return this.host.t('versions.source.push')
      case 'merge':
        return this.host.t('versions.source.merge')
      case 'delete':
        return this.host.t('versions.source.delete')
      default:
        return this.host.t('versions.source.snapshot')
    }
  }

  private async restore(version: VersionEntry): Promise<void> {
    try {
      await this.host.restoreVersion(this.path, version.hash)
      this.host.notify(this.host.t('versions.restored', { path: this.path }))
      this.close()
    } catch (error) {
      this.host.notify(this.host.t('pair.fail', { e: error instanceof Error ? error.message : String(error) }), 7000)
    }
  }
}
