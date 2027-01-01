/** 配对二维码弹窗：桌面展示，手机用系统相机扫完直接跳回 Obsidian 完成配对。 */
import { Modal, Setting } from 'obsidian'

import { qrElement } from '../platform/qr-code'
import { formatLanAddress, makeButton, makeCard } from './common'
import { field } from './kit'
import type { SyncHost } from './host'
import { QrScanModal } from './modals/qr-scan'

export class PairQrModal extends Modal {
  private host: SyncHost
  private address = ''
  private linkText = ''
  private linkError = ''

  constructor(host: SyncHost) {
    super(host.app)
    this.host = host
    this.address = host.addresses()[0] ?? ''
  }

  override onOpen(): void {
    this.containerEl.addClass('bz-sync-modal-container')
    this.modalEl.addClass('bz-sync-modal')
    this.modalEl.addClass('bz-sync-qr-modal')
    this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    if (!this.host.server) {
      // 手机端没有本地同步 server，出不了自己的二维码；改为引导连接电脑（应用内扫码 / 粘贴二维码链接）
      el.createEl('h2', { text: t('pair.qrTitle'), cls: 'bz-sync-title' })
      el.createDiv({ text: t('pair.qrClientHint'), cls: 'bz-sync-muted bz-sync-note' })
      const scanRow = el.createDiv('bz-sync-qrscan-actions')
      makeButton(scanRow, t('pair.qrTitle'), () => {
        // 先关掉当前二维码弹窗再开扫码页，避免两个全屏弹窗叠在一起
        this.close()
        new QrScanModal(this.host).open()
      }, 'bz-sync-btn bz-sync-btn-primary')
      el.appendChild(field({
        label: t('pair.qrLinkLabel'),
        placeholder: t('pair.qrLinkPlaceholder'),
        value: this.linkText,
        mono: true,
        onChange: (value) => {
          this.linkText = value
        },
      }).root)
      if (this.linkError) {
        el.createDiv({ text: this.linkError, cls: 'bz-sync-status-error' })
      }
      const footer = el.createDiv('bz-sync-footer')
      makeButton(footer, t('pair.qrLinkConnect'), () => {
        void this.connectLink()
      }, 'bz-sync-btn bz-sync-btn-primary')
      makeButton(footer, t('pair.qrDone'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
      return
    }
    el.createEl('h2', { text: t('pair.qrTitle'), cls: 'bz-sync-title' })
    el.createDiv({ text: t('pair.qrDesc'), cls: 'bz-sync-muted bz-sync-note' })

    const port = this.host.server?.port ?? this.host.settings.port
    const usable = this.host.addressViews().filter((view) => view.usable)
    const addresses = usable.map((view) => `${view.address}:${port}`)
    if (!this.address || !addresses.includes(this.address)) this.address = addresses[0] ?? ''
    if (addresses.length === 0) {
      el.createDiv({ text: t('settings.server.noAddresses'), cls: 'bz-sync-muted bz-sync-note' })
      const footer = el.createDiv('bz-sync-footer')
      makeButton(footer, t('pair.qrDone'), () => this.close(), 'bz-sync-btn bz-sync-btn-primary')
      return
    }
    if (addresses.length > 1) {
      new Setting(el)
        .setName(t('pair.qrAddress'))
        .setDesc(t('pair.qrAddressDesc'))
        .addDropdown((dropdown) => {
          for (const view of usable) {
            dropdown.addOption(`${view.address}:${port}`, formatLanAddress(view, port))
          }
          dropdown.setValue(this.address)
          dropdown.onChange((value) => {
            this.address = value
            this.render()
          })
        })
    }

    const link = this.host.pairLink(this.address)
    const card = makeCard(el, 'bz-sync-qr-card')
    const qrBox = card.createDiv('bz-sync-qr-box')
    qrBox.appendChild(qrElement(link))

    const code = this.host.ensurePairCode().code
    const codeRow = card.createDiv('bz-sync-code-row')
    codeRow.createDiv({ text: code, cls: 'bz-sync-code' })
    makeButton(codeRow, t('settings.server.refresh'), () => {
      this.host.refreshPairCode()
      this.render()
    }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')

    const current = usable.find((view) => `${view.address}:${port}` === this.address)
    card.createDiv({
      text: current ? formatLanAddress(current, port) : this.address,
      cls: 'bz-sync-mono bz-sync-muted',
    })
    card.createDiv({ text: t('pair.qrHint'), cls: 'bz-sync-muted' })

    const footer = el.createDiv('bz-sync-footer')
    makeButton(footer, t('pair.qrCopy'), () => {
      void navigator.clipboard?.writeText(link)
      this.host.notify(t('pair.qrCopied'))
    }, 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(footer, t('pair.qrDone'), () => this.close(), 'bz-sync-btn bz-sync-btn-primary')
  }

  private async connectLink(): Promise<void> {
    const link = this.linkText.trim()
    if (!link) return
    const result = this.host.pairFromLink
      ? await this.host.pairFromLink(link)
      : { ok: false, error: this.host.t('pair.qrScanInvalid') }
    if (result.ok) {
      this.close()
      return
    }
    this.linkError = result.error || this.host.t('pair.qrScanInvalid')
    this.render()
  }
}
