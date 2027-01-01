/* ============================================================
 * bz sync · 应用内扫码配对弹窗
 *
 * 手机系统相机对 obsidian:// 自定义协议兼容性差（扫了不跳转），
 * 因此在应用内直接 getUserMedia 读取电脑屏幕二维码。
 * 优先用浏览器原生 BarcodeDetector；Android WebView / iOS WKWebView 没有它时，
 * 退回纯 JS 解码（jsQR）逐帧识别视频画面（社区插件 html5-qrcode / zxing 同思路），
 * 解码后走 host.pairFromLink 完成配对；相机不可用 / 权限被拒时给出粘贴链接兜底。
 * 取景与解码在 qr-camera.ts，和「添加设备」三步向导的扫码步骤共用。
 * ============================================================ */
import type { SyncHost } from '../host'
import { BzsModal, button, field, h } from '../kit'
import { QrCameraScanner, type BarcodeDetectorCtor } from './qr-camera'

export interface QrScanModalOptions {
  onPaired?: () => void
  onLink?: (link: string) => Promise<{ ok: boolean; error?: string }>
  /** 测试/特殊环境注入；不传则运行时读 navigator.mediaDevices.getUserMedia */
  getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | null
  barcodeDetector?: BarcodeDetectorCtor | null
  /** 测试/特殊环境注入：没有 BarcodeDetector 时的页面内解码器（默认走 jsQR） */
  decodeImageData?: (data: ImageData) => string | null | undefined
}

export class QrScanModal extends BzsModal {
  private linkText = ''
  private linkField: ReturnType<typeof field> | null = null
  private statusEl: HTMLElement | null = null
  private videoEl: HTMLVideoElement | null = null
  private scanner: QrCameraScanner | null = null
  private submitting = false
  private closed = false

  constructor(
    private readonly host: SyncHost,
    private readonly opts: QrScanModalOptions = {},
  ) {
    super(host.app, {
      heading: host.t('pair.qrTitle'),
      size: 'md',
      fullMobile: true,
      className: 'bz-sync-qrscan-modal bz-sync-v2-modal',
    })
  }

  override onOpen(): void {
    super.onOpen()
    this.closed = false
    void this.startCamera()
  }

  protected override fillBody(): void {
    const t = this.host.t
    this.bodyEl.empty()
    this.bodyEl.append(
      h('div', { cls: 'bz-sync-qrscan-stage' }, [this.createVideo()]),
      (this.statusEl = h('p', { cls: 'bz-sync-qrscan-status', text: t('pair.qrCameraHint') })),
    )
    const fieldHandle = field({
      label: t('pair.qrLinkLabel'),
      placeholder: t('pair.qrLinkPlaceholder'),
      value: this.linkText,
      mono: true,
      onChange: (value) => {
        this.linkText = value
        this.linkField?.setError(undefined)
      },
      onEnter: () => {
        void this.submitLink()
      },
    })
    this.linkField = fieldHandle
    this.bodyEl.append(fieldHandle.root)
    this.setFooter([
      button('plain', { label: t('pair.qrDone'), onClick: () => this.close() }),
      button('primary', {
        label: t('pair.qrLinkConnect'),
        onClick: () => {
          void this.submitLink()
        },
      }),
    ])
  }

  private createVideo(): HTMLVideoElement {
    const video = createEl('video', { cls: 'bz-sync-qrscan-video' })
    video.autoplay = true
    video.muted = true
    video.setAttribute('playsinline', '')
    this.videoEl = video
    return video
  }

  private async startCamera(): Promise<void> {
    if (!this.videoEl) return
    const scanner = new QrCameraScanner({
      video: this.videoEl,
      getUserMedia: this.opts.getUserMedia,
      barcodeDetector: this.opts.barcodeDetector,
      decodeImageData: this.opts.decodeImageData,
      onCode: (raw) => {
        if (!this.submitting) void this.submitLink(raw)
      },
      onStatus: (status) => {
        if (status === 'unsupported') this.setStatus(this.host.t('pair.qrCameraUnsupported'))
        else if (status === 'denied') this.setStatus(this.host.t('pair.qrCameraDenied'))
        else if (status === 'scanning' && !this.submitting) this.setStatus(this.host.t('pair.qrCameraHint'))
      },
    })
    this.scanner = scanner
    await scanner.start()
  }

  async submitLink(text?: string): Promise<void> {
    const link = (text ?? this.linkText).trim()
    if (!link || this.submitting || this.closed) return
    const onLink =
      this.opts.onLink ?? (this.host.pairFromLink ? (value: string) => this.host.pairFromLink!(value) : null)
    if (!onLink) {
      const message = this.host.t('pair.qrScanInvalid')
      this.linkField?.setError(message)
      this.setStatus(message)
      return
    }
    this.submitting = true
    this.scanner?.suspend()
    try {
      const result = await onLink(link)
      if (this.closed) return
      if (result.ok) {
        this.close()
        this.opts.onPaired?.()
        return
      }
      const message = result.error || this.host.t('pair.qrScanInvalid')
      this.linkField?.setError(message)
      this.setStatus(message)
    } catch (error) {
      if (this.closed) return
      const message = error instanceof Error && error.message ? error.message : this.host.t('pair.qrScanInvalid')
      this.linkField?.setError(message)
      this.setStatus(message)
    } finally {
      this.submitting = false
      this.scanner?.resume()
    }
  }

  private setStatus(message: string): void {
    if (this.statusEl) this.statusEl.textContent = message
  }

  override onClose(): void {
    this.closed = true
    this.scanner?.stop()
    this.scanner = null
    this.videoEl = null
    super.onClose()
  }
}
