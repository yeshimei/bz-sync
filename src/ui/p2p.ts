/** P2P 配对：主机显示六位码，客户端填码后走 WebRTC DataChannel。 */
import { Modal, Setting } from 'obsidian'

import { makeButton, makeCard } from './common'
import type { SyncHost } from './host'

const ACTIVE_MODAL_KEY = '__bzSyncP2PActive'

export class P2PModal extends Modal {
  private host: SyncHost
  private onClosed?: () => void
  private code = ''
  private busy = false
  private timer: number | null = null
  private lastState = ''

  constructor(host: SyncHost, onClosed?: () => void) {
    super(host.app)
    this.host = host
    this.onClosed = onClosed
    const registry = window as unknown as Record<string, P2PModal | undefined>
    const active = registry[ACTIVE_MODAL_KEY]
    if (active && active !== this) active.close()
    registry[ACTIVE_MODAL_KEY] = this
  }

  override onOpen(): void {
    this.containerEl.addClass('bz-sync-modal-container')
    this.modalEl.addClass('bz-sync-modal')
    this.modalEl.addClass('bz-sync-p2p-modal')
    this.render()
    this.timer = window.setInterval(() => this.refresh(), 1000)
  }

  override onClose(): void {
    if (this.timer) window.clearInterval(this.timer)
    this.timer = null
    this.contentEl.empty()
    const registry = window as unknown as Record<string, P2PModal | undefined>
    if (registry[ACTIVE_MODAL_KEY] === this) delete registry[ACTIVE_MODAL_KEY]
    this.onClosed?.()
  }

  private refresh(): void {
    const state = JSON.stringify(this.host.p2pState())
    if (state !== this.lastState) this.render()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    const state = this.host.p2pState()
    this.lastState = JSON.stringify(state)
    el.empty()
    el.createEl('h2', { text: t('p2p.title'), cls: 'bz-sync-title' })
    el.createDiv({ text: t('p2p.hint'), cls: 'bz-sync-muted bz-sync-note' })
    if (state.error && !state.role) el.createDiv({ text: state.error, cls: 'bz-sync-error' })
    if (this.busy) el.createDiv({ text: t('p2p.joining'), cls: 'bz-sync-muted bz-sync-note' })

    if (state.role) {
      const status = makeCard(el, 'bz-sync-p2p-status')
      status.createDiv({
        text: `${t('p2p.status')} · ${state.connected ? t('p2p.connected') : t('p2p.waiting')}`,
        cls: state.connected ? 'bz-sync-ok' : 'bz-sync-muted',
      })
      if (state.role === 'host' && state.code) {
        const row = status.createDiv('bz-sync-code-row')
        row.createDiv({ text: state.code, cls: 'bz-sync-code' })
        status.createDiv({ text: t('p2p.codeDesc'), cls: 'bz-sync-muted' })
      }
      if (state.error) status.createDiv({ text: state.error, cls: 'bz-sync-error' })
      makeButton(status, t('p2p.stop'), () => {
        this.host.stopP2P()
        this.render()
      }, 'bz-sync-btn bz-sync-btn-ghost')
      return
    }

    const hostBox = makeCard(el, 'bz-sync-p2p-host')
    hostBox.createDiv({ text: t('p2p.host'), cls: 'bz-sync-section-title' })
    hostBox.createDiv({ text: t('p2p.hostDesc'), cls: 'bz-sync-muted' })
    makeButton(hostBox, t('p2p.startHost'), () => void this.startHost(), 'bz-sync-btn bz-sync-btn-primary')

    const clientBox = makeCard(el, 'bz-sync-p2p-client')
    clientBox.createDiv({ text: t('p2p.client'), cls: 'bz-sync-section-title' })
    clientBox.createDiv({ text: t('p2p.clientDesc'), cls: 'bz-sync-muted' })
    new Setting(clientBox)
      .setName(t('p2p.code'))
      .addText((text) => {
        text.inputEl.addClass('bz-sync-code-input')
        text.setPlaceholder('000000')
        text.setValue(this.code)
        text.onChange((value) => {
          this.code = value.replace(/\D/g, '').slice(0, 6)
          if (text.inputEl.value !== this.code) text.inputEl.value = this.code
        })
      })
    const footer = clientBox.createDiv('bz-sync-footer')
    const join = makeButton(footer, t('p2p.join'), () => void this.join(), 'bz-sync-btn bz-sync-btn-primary')
    join.disabled = this.busy
    makeButton(footer, t('resolver.cancel'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
  }

  private async startHost(): Promise<void> {
    if (this.busy) return
    this.busy = true
    this.render()
    try {
      await this.host.startP2PHost()
    } catch (error) {
      this.host.notify(this.host.t('p2p.failed', { e: String(error) }), 7000)
    } finally {
      this.busy = false
      this.render()
    }
  }

  private async join(): Promise<void> {
    if (this.busy) return
    if (!/^\d{6}$/.test(this.code)) {
      this.host.notify(this.host.t('p2p.needCode'), 4000)
      return
    }
    this.busy = true
    this.render()
    try {
      await this.host.joinP2P(this.code)
    } catch (error) {
      this.host.notify(this.host.t('p2p.failed', { e: String(error) }), 7000)
    } finally {
      this.busy = false
      this.render()
    }
  }
}
