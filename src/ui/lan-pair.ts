/** S7 发现一键配对 UI：请求端等待状态弹层 + 对端桌面确认弹层。 */
import { Modal } from 'obsidian'

import type { DiscoveredPeer } from '../platform/discovery'
import type { LanPairPendingView } from '../platform/lan-pairing'
import { makeButton, type T } from './common'
import type { SyncHost } from './host'

export function lanPairErrorText(t: T, error: unknown): string {
  let code = ''
  if (error && typeof error === 'object') {
    const value = error as { code?: unknown; message?: unknown }
    if (typeof value.code === 'string' && value.code) code = value.code
    else if (typeof value.message === 'string') code = value.message
  } else if (typeof error === 'string') {
    code = error
  }
  switch (code.toLowerCase()) {
    case 'pair-self':
      return t('lanPair.error.self')
    case 'already-paired':
      return t('lanPair.error.alreadyPaired')
    case 'device-mismatch':
    case 'pair-device-mismatch':
      return t('lanPair.error.deviceMismatch')
    case 'pair-busy':
      return t('lanPair.error.busy')
    case 'pair-rejected':
      return t('lanPair.error.rejected')
    case 'pair-timeout':
    case 'timeout':
      return t('lanPair.error.timeout')
    case 'pair-cancelled':
      return t('lanPair.status.cancelled')
    case 'pair-expired':
    case 'pair-code-expired':
      return t('lanPair.error.expired')
    case 'pair-code-wrong':
      return t('lanPair.error.wrongCode')
    case 'too-many-attempts':
      return t('lanPair.error.rateLimited')
    default:
      return t('lanPair.error.failed')
  }
}

/** 请求端：显示一次性确认码与等待状态；可取消；允许后自动完成配对并落 peer。 */
export class LanPairModal extends Modal {
  private host: SyncHost
  private peer: DiscoveredPeer
  private controller = new AbortController()
  private closed = false
  private finished = false
  private code = ''
  private status = 'connecting'
  private error = ''

  constructor(host: SyncHost, peer: DiscoveredPeer) {
    super(host.app)
    this.host = host
    this.peer = peer
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
    void this.run()
  }

  override onClose(): void {
    if (!this.closed) {
      this.closed = true
      this.controller.abort()
    }
    this.contentEl.empty()
  }

  private async run(): Promise<void> {
    const t = this.host.t
    try {
      await this.host.pairDiscovered(this.peer, {
        signal: this.controller.signal,
        onCode: (code) => {
          if (this.closed) return
          this.code = code
          this.status = 'waiting'
          this.render()
        },
        onStatus: (status) => {
          if (this.closed) return
          this.status = status
          this.render()
        },
      })
      if (this.closed) return
      this.finished = true
      this.close()
    } catch (error) {
      if (this.closed) return
      this.finished = true
      this.error = lanPairErrorText(t, error)
      this.status = 'error'
      this.render()
    }
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    el.createEl('h2', { text: t('lanPair.targetTitle', { name: this.peer.deviceName }), cls: 'bz-sync-title' })
    el.createDiv({ text: t('lanPair.targetDesc'), cls: 'bz-sync-muted' })
    const codeBox = el.createDiv('bz-sync-pair-code')
    codeBox.createDiv({ text: t('lanPair.codeLabel'), cls: 'bz-sync-muted' })
    codeBox.createDiv({ text: this.code || '------', cls: 'bz-sync-pair-code-value' })
    if (this.error) {
      el.createDiv({ text: this.error, cls: 'bz-sync-error' })
    } else {
      el.createDiv({
        text: this.status === 'allowed'
          ? t('lanPair.status.allowed')
          : this.status === 'waiting'
            ? t('lanPair.status.waiting')
            : t('lanPair.status.connecting'),
        cls: 'bz-sync-muted',
      })
    }
    const footer = el.createDiv('bz-sync-footer')
    makeButton(
      footer,
      this.finished ? t('lanPair.close') : t('lanPair.cancel'),
      () => this.close(),
      'bz-sync-btn bz-sync-btn-ghost',
    )
  }
}

/** 对端桌面：显示请求设备名与相同一次性确认码，允许/拒绝均在本地状态机校验过期与一次性。 */
export class LanPairConfirmModal extends Modal {
  private host: SyncHost
  private request: LanPairPendingView
  private busy = false
  private error = ''

  constructor(host: SyncHost, request: LanPairPendingView) {
    super(host.app)
    this.host = host
    this.request = request
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private async answer(allow: boolean): Promise<void> {
    if (this.busy) return
    this.busy = true
    this.error = ''
    const result = await this.host.respondPairRequest(this.request.id, allow)
    this.busy = false
    if (result.ok) {
      this.close()
      return
    }
    this.error = lanPairErrorText(this.host.t, result.error)
    this.render()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    el.createEl('h2', { text: t('lanPair.requestTitle', { name: this.request.deviceName }), cls: 'bz-sync-title' })
    el.createDiv({ text: t('lanPair.requestDesc'), cls: 'bz-sync-muted' })
    const codeBox = el.createDiv('bz-sync-pair-code')
    codeBox.createDiv({ text: t('lanPair.codeLabel'), cls: 'bz-sync-muted' })
    codeBox.createDiv({ text: this.request.code, cls: 'bz-sync-pair-code-value' })
    el.createDiv({ text: t('lanPair.expiresHint'), cls: 'bz-sync-muted' })
    if (this.error) el.createDiv({ text: this.error, cls: 'bz-sync-error' })
    const footer = el.createDiv('bz-sync-footer')
    makeButton(footer, t('lanPair.reject'), () => void this.answer(false), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(footer, t('lanPair.allow'), () => void this.answer(true), 'bz-sync-btn bz-sync-btn-primary')
  }
}
