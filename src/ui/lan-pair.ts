/** S7 发现一键配对 UI：请求端输入目标屏幕确认码/等待状态 + 对端桌面确认弹层（码由对端本机生成）。 */
import { Modal } from 'obsidian'

import { formatPairLanCode, normalizePairLanCode } from '../core/pair-crypto'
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
    case 'pair-code-required':
      return t('lanPair.error.codeRequired')
    case 'pair-server-unverified':
      return t('lanPair.error.serverUnverified')
    case 'too-many-attempts':
      return t('lanPair.error.rateLimited')
    default:
      return t('lanPair.error.failed')
  }
}

/** 请求端：提示输入目标设备屏幕上的 12 位字母数字确认码（不在本机生成/显示码），显示等待/已允许/取消状态。 */
export class LanPairModal extends Modal {
  private host: SyncHost
  private peer: DiscoveredPeer
  private controller = new AbortController()
  private closed = false
  private finished = false
  private status = 'connecting'
  private error = ''
  private awaitingCode = false
  private codeInput = ''
  private codeError = ''
  private resolveCode: ((code: string) => void) | null = null
  private onPaired?: () => void

  constructor(host: SyncHost, peer: DiscoveredPeer, onPaired?: () => void) {
    super(host.app)
    this.host = host
    this.peer = peer
    this.onPaired = onPaired
  }

  override onOpen(): void {
    this.containerEl.addClass('bz-sync-modal-container')
    this.modalEl.addClass('bz-sync-modal')
    this.render()
    void this.run()
  }

  override onClose(): void {
    if (!this.closed) {
      this.closed = true
      this.controller.abort()
    }
    const resolve = this.resolveCode
    this.resolveCode = null
    this.awaitingCode = false
    this.codeInput = ''
    resolve?.('')
    this.contentEl.empty()
  }

  private askCode(): Promise<string> {
    if (this.closed) return Promise.resolve('')
    this.awaitingCode = true
    this.codeInput = ''
    this.codeError = ''
    this.status = 'waiting'
    this.render()
    return new Promise<string>((resolve) => {
      this.resolveCode = resolve
    })
  }

  private submitCode(): void {
    const code = normalizePairLanCode(this.codeInput)
    if (!code) {
      this.codeError = this.host.t('lanPair.codeInvalid')
      this.render()
      return
    }
    this.codeInput = ''
    const resolve = this.resolveCode
    this.resolveCode = null
    this.awaitingCode = false
    this.codeError = ''
    resolve?.(code)
    this.render()
  }

  private async run(): Promise<void> {
    const t = this.host.t
    try {
      await this.host.pairDiscovered(this.peer, {
        signal: this.controller.signal,
        requestCode: () => this.askCode(),
        onStatus: (status) => {
          if (this.closed) return
          this.status = status
          this.render()
        },
      })
      this.finished = true
      this.codeInput = ''
      if (!this.closed) this.close()
      // 配对成功后立即刷新来源页设备区（设置页/中心）；弹层已先关闭，不重建/重开配对弹层
      try {
        this.onPaired?.()
      } catch {
        /* 刷新失败不影响已成功的配对 */
      }
    } catch (error) {
      if (this.closed) return
      this.finished = true
      this.awaitingCode = false
      this.codeInput = ''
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

    if (this.awaitingCode && !this.finished) {
      const box = el.createDiv('bz-sync-pair-code')
      box.createDiv({ text: t('lanPair.codePrompt'), cls: 'bz-sync-muted' })
      const input = box.createEl('input', { cls: 'bz-sync-code-input' })
      input.type = 'text'
      // 允许 XXXX-XXXX-XXXX 分组输入（14 字符）；归一化去连字符/空白并转大写，最多 12 位有效字符
      input.maxLength = 14
      input.autocomplete = 'off'
      input.placeholder = t('lanPair.codePlaceholder')
      input.value = this.codeInput
      input.addEventListener('input', () => {
        const cleaned = input.value
          .toUpperCase()
          .replace(/[^0-9A-HJKMNP-TV-Z\s-]/g, '')
          .slice(0, 14)
        this.codeInput = cleaned
        input.value = cleaned
        this.codeError = ''
      })
      makeButton(box, t('lanPair.codeSubmit'), () => this.submitCode(), 'bz-sync-btn bz-sync-btn-primary')
      if (this.codeError) {
        el.createDiv({ text: this.codeError, cls: 'bz-sync-error' })
      } else {
        el.createDiv({
          text: this.status === 'allowed' ? t('lanPair.status.allowed') : t('lanPair.status.waiting'),
          cls: 'bz-sync-muted',
        })
      }
    } else if (this.error) {
      el.createDiv({ text: this.error, cls: 'bz-sync-error' })
      if (this.host.isMobile) {
        el.createDiv({ text: t('lanPair.localNetworkHint'), cls: 'bz-sync-muted bz-sync-note' })
      }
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

    el.createDiv({ text: t('lanPair.securityHint'), cls: 'bz-sync-muted bz-sync-note' })
    const footer = el.createDiv('bz-sync-footer')
    makeButton(
      footer,
      this.finished ? t('lanPair.close') : t('lanPair.cancel'),
      () => this.close(),
      'bz-sync-btn bz-sync-btn-ghost',
    )
  }
}

/** 对端桌面：显示请求设备名与本机生成的一次性 12 位确认码（XXXX-XXXX-XXXX 分组）；过期/消失自动关闭并清码。 */
export class LanPairConfirmModal extends Modal {
  private host: SyncHost
  private request: LanPairPendingView
  private busy = false
  private error = ''
  private timer: number | null = null
  private answered = false

  constructor(host: SyncHost, request: LanPairPendingView) {
    super(host.app)
    this.host = host
    this.request = request
  }

  override onOpen(): void {
    this.containerEl.addClass('bz-sync-modal-container')
    this.modalEl.addClass('bz-sync-modal')
    this.render()
    this.timer = window.setInterval(() => {
      const current = this.host.pendingPairRequests().find((item) => item.id === this.request.id)
      if (!current) {
        this.close()
        return
      }
      this.request = current
    }, 1_000)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
  }

  override onClose(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer)
      this.timer = null
    }
    // 未作答就关闭/过期消失：拒绝待确认请求并让目标端清掉本机确认码，不留下无法再打开的 pending
    if (!this.answered) {
      this.answered = true
      void this.host.respondPairRequest(this.request.id, false)
    }
    // 关闭后不在本机内存保留确认码
    this.request = { ...this.request, code: '' }
    this.contentEl.empty()
  }

  private async answer(allow: boolean): Promise<void> {
    if (this.busy) return
    this.busy = true
    this.error = ''
    const result = await this.host.respondPairRequest(this.request.id, allow)
    this.busy = false
    if (result.ok) {
      this.answered = true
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
    codeBox.createDiv({ text: formatPairLanCode(this.request.code), cls: 'bz-sync-pair-code-value' })
    el.createDiv({ text: t('lanPair.expiresHint'), cls: 'bz-sync-muted' })
    el.createDiv({ text: t('lanPair.securityHint'), cls: 'bz-sync-muted bz-sync-note' })
    if (this.error) el.createDiv({ text: this.error, cls: 'bz-sync-error' })
    const footer = el.createDiv('bz-sync-footer')
    makeButton(footer, t('lanPair.reject'), () => void this.answer(false), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(footer, t('lanPair.allow'), () => void this.answer(true), 'bz-sync-btn bz-sync-btn-primary')
  }
}
