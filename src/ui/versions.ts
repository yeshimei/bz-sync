/** 历史版本与恢复中心：来源/批次、只读预览、恢复前快照、同批全部恢复与逐项报告。 */
import { Modal } from 'obsidian'

import type { VersionEntry } from '../core/types'
import { groupPeerSource, groupVersionEntries, planGroupRestore, versionPeerKey } from '../core/version-groups'
import type { VersionPreview } from '../core/version-preview'
import { formatBytes, formatDateTime, formatRelative, makeButton, makeCard, type T } from './common'
import { ConfirmModal } from './center'
import type { SyncHost } from './host'

export interface VersionRestoreReport {
  path: string
  hash: string
  ok: boolean
  error?: string
}

function sourceLabel(t: T, version: VersionEntry): string {
  switch (version.source) {
    case 'pull':
      return t('versions.source.pull')
    case 'push':
      return t('versions.source.push')
    case 'merge':
      return t('versions.source.merge')
    case 'delete':
      return t('versions.source.delete')
    default:
      return t('versions.source.snapshot')
  }
}

function peerLabel(t: T, version: VersionEntry): string {
  const name = version.peerName?.trim() || version.peerId?.trim()
  return name ? t(versionPeerKey(version.source), { name }) : t('versions.peer.local')
}

function roleLabel(t: T, version: VersionEntry): string {
  if (version.role === 'before') return ` · ${t('versions.role.before')}`
  if (version.role === 'after') return ` · ${t('versions.role.after')}`
  return ''
}

function versionMeta(t: T, version: VersionEntry, relative = false): string {
  const when = relative ? formatRelative(version.at, t) : formatDateTime(version.at)
  return `${when} · ${formatBytes(version.size)} · ${version.hash.slice(0, 8)} · ${sourceLabel(t, version)} · ${peerLabel(t, version)}${roleLabel(t, version)}`
}

function errorText(t: T, code: string | undefined): string {
  switch ((code ?? '').toLowerCase()) {
    case 'version-missing':
      return t('versions.error.versionMissing')
    case 'path-not-syncable':
      return t('versions.error.pathNotSyncable')
    case 'bad-path':
      return t('versions.error.badPath')
    case 'disposed':
      return t('versions.error.disposed')
    default:
      return t('versions.error.restoreFailed', { e: code || 'unknown' })
  }
}

function renderPreview(t: T, box: HTMLElement, preview: VersionPreview): void {
  box.empty()
  if (preview.kind === 'missing') {
    box.createDiv({ text: t('versions.preview.missing'), cls: 'bz-sync-muted' })
    return
  }
  if (preview.kind === 'empty') {
    box.createDiv({ text: t('versions.preview.empty'), cls: 'bz-sync-muted' })
    return
  }
  if (preview.kind === 'binary') {
    box.createDiv({
      text: t('versions.preview.binary', { size: formatBytes(preview.bytes) }),
      cls: 'bz-sync-muted',
    })
    return
  }
  box.createEl('pre', { text: preview.text, cls: 'bz-sync-version-preview-text' })
  if (preview.truncated) {
    box.createDiv({ text: t('versions.preview.truncated'), cls: 'bz-sync-muted bz-sync-version-preview-hint' })
  }
}

interface VersionRowOptions {
  showPath?: boolean
  onRestored: () => void
}

function appendVersionRow(host: SyncHost, parent: HTMLElement, version: VersionEntry, options: VersionRowOptions): HTMLElement {
  const t = host.t
  const row = makeCard(parent, 'bz-sync-version-row')
  const main = row.createDiv('bz-sync-version-main')
  if (options.showPath) {
    main.createDiv({ text: version.path, cls: 'bz-sync-mono bz-sync-version-path' })
  }
  main.createDiv({ text: versionMeta(t, version), cls: 'bz-sync-mono bz-sync-muted bz-sync-version-meta' })
  const actions = row.createDiv('bz-sync-actions')
  const previewButton = makeButton(actions, t('versions.preview.show'), () => void togglePreview(), 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
  makeButton(actions, t('versions.restore'), () => {
    new ConfirmModal(host, t('versions.confirm'), () => {
      void (async () => {
        try {
          await host.restoreVersion(version.path, version.hash)
          host.notify(t('versions.restored', { path: version.path }))
          options.onRestored()
        } catch (error) {
          const code = error instanceof Error ? error.message : String(error)
          host.notify(errorText(t, code), 7000)
        }
      })()
    }, t('versions.restore'), t('resolver.cancel')).open()
  }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')

  const previewBox = row.createDiv('bz-sync-version-preview is-hidden')
  let loaded = false
  let visible = false
  const togglePreview = async (): Promise<void> => {
    if (visible) {
      visible = false
      previewBox.addClass('is-hidden')
      previewButton.setText(t('versions.preview.show'))
      return
    }
    if (!loaded) {
      loaded = true
      let preview: VersionPreview
      try {
        preview = await host.previewVersion(version.hash)
      } catch {
        preview = { kind: 'missing', text: '', truncated: false, bytes: 0 }
      }
      renderPreview(t, previewBox, preview)
    }
    visible = true
    previewBox.removeClass('is-hidden')
    previewButton.setText(t('versions.preview.hide'))
  }
  return row
}

/** 单个文件的历史版本（保留并增强：来源/操作/peer、只读预览、恢复前快照、恢复后刷新）。 */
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
    const usage = this.host.versionUsage()
    el.createDiv({
      text: t('versions.usage', { count: usage.count, bytes: formatBytes(usage.bytes) }),
      cls: 'bz-sync-muted bz-sync-note',
    })

    const versions = this.host.fileVersions(this.path)
    if (versions.length === 0) {
      el.createDiv({ text: t('versions.empty'), cls: 'bz-sync-muted bz-sync-note' })
      const footer = el.createDiv('bz-sync-footer')
      makeButton(footer, t('pair.qrDone'), () => this.close(), 'bz-sync-btn bz-sync-btn-primary')
      return
    }

    for (const version of versions) {
      appendVersionRow(this.host, el, version, {
        onRestored: () => this.render(),
      })
    }
  }
}

/** 全局恢复中心：按来源设备+批次分组，展开只读预览，支持同批全部恢复与逐项成功/失败报告。 */
export class RestoreCenterModal extends Modal {
  private host: SyncHost
  private report: VersionRestoreReport[] = []

  constructor(host: SyncHost) {
    super(host.app)
    this.host = host
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private async restoreBatch(entries: Array<{ path: string; hash: string }>): Promise<void> {
    const reports = await this.host.restoreVersions(entries.map((entry) => ({ path: entry.path, hash: entry.hash })))
    this.report = reports
    this.render()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    el.createEl('h2', { text: t('versions.centerTitle'), cls: 'bz-sync-title' })
    el.createDiv({ text: t('versions.centerDesc'), cls: 'bz-sync-muted bz-sync-note' })
    const usage = this.host.versionUsage()
    el.createDiv({
      text: t('versions.usage', { count: usage.count, bytes: formatBytes(usage.bytes) }),
      cls: 'bz-sync-muted bz-sync-note',
    })

    if (this.report.length > 0) {
      const reportBox = makeCard(el, 'bz-sync-version-report')
      const okCount = this.report.filter((item) => item.ok).length
      reportBox.createDiv({
        text: t('versions.batchResult', { ok: okCount, fail: this.report.length - okCount }),
        cls: 'bz-sync-version-report-summary',
      })
      for (const item of this.report) {
        reportBox.createDiv({
          text: item.ok
            ? t('versions.batchItemOk', { path: item.path })
            : t('versions.batchFailedItem', { path: item.path, e: errorText(t, item.error) }),
          cls: item.ok ? 'bz-sync-version-report-item' : 'bz-sync-error',
        })
      }
      const footer = reportBox.createDiv('bz-sync-footer')
      makeButton(footer, t('versions.report.dismiss'), () => {
        this.report = []
        this.render()
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
    }

    const versions = this.host.allVersions()
    if (versions.length === 0) {
      el.createDiv({ text: t('versions.empty'), cls: 'bz-sync-muted bz-sync-note' })
      const footer = el.createDiv('bz-sync-footer')
      makeButton(footer, t('pair.qrDone'), () => this.close(), 'bz-sync-btn bz-sync-btn-primary')
      return
    }

    const groups = groupVersionEntries(versions, (peerId) =>
      this.host.settings.peers.find((peer) => peer.id === peerId)?.name,
    )
    for (const group of groups) {
      const card = makeCard(el, 'bz-sync-version-group')
      const head = card.createDiv('bz-sync-version-group-head')
      const groupSource = groupPeerSource(group.entries)
      const deviceName = group.peerName ?? group.peerId ?? t('versions.peer.remote')
      const device = group.isLocal
        ? (groupSource ? t('versions.peer.local') : t('versions.peer.batchLocal'))
        : groupSource
          ? t(versionPeerKey(groupSource), { name: deviceName })
          : t('versions.peer.batch', { name: deviceName })
      head.createDiv({ text: device, cls: 'bz-sync-version-group-device' })
      const countText = group.legacy
        ? t('versions.group.legacy', { n: group.entries.length })
        : t('versions.group.batch', { n: group.entries.length })
      head.createDiv({ text: countText, cls: 'bz-sync-muted bz-sync-version-group-meta' })
      makeButton(head, t('versions.restoreAll'), () => {
        // H1：同组同路径只恢复该批最终结果态（after 优先/最新），确认数量为实际路径数
        const items = planGroupRestore(group).map((entry) => ({ path: entry.path, hash: entry.version.hash }))
        new ConfirmModal(
          this.host,
          t('versions.confirmBatch', { n: items.length }),
          () => void this.restoreBatch(items),
          t('versions.restoreAll'),
          t('resolver.cancel'),
        ).open()
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
      const rows = card.createDiv('bz-sync-version-rows')
      for (const entry of group.entries) {
        appendVersionRow(this.host, rows, entry.version, {
          showPath: true,
          onRestored: () => this.render(),
        })
      }
    }
  }
}
