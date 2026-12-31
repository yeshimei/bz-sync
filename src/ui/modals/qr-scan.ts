/* ============================================================
 * bz sync · 应用内扫码配对弹窗
 *
 * 手机系统相机对 obsidian:// 自定义协议兼容性差（扫了不跳转），
 * 因此在应用内直接 getUserMedia 读取电脑屏幕二维码。
 * 优先用浏览器原生 BarcodeDetector；Android WebView / iOS WKWebView 没有它时，
 * 退回纯 JS 解码（jsQR）逐帧识别视频画面（社区插件 html5-qrcode / zxing 同思路），
 * 解码后走 host.pairFromLink 完成配对；相机不可用 / 权限被拒时给出粘贴链接兜底。
 * ============================================================ */
import jsQR from 'jsqr'

import type { SyncHost } from '../host'
import { BzsModal, button, field, h } from '../kit'

interface BarcodeResult {
  rawValue?: string
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<BarcodeResult[]>
}

type BarcodeDetectorCtor = new (options?: { formats?: string[] }) => BarcodeDetectorLike

export interface QrScanModalOptions {
  onPaired?: () => void
  onLink?: (link: string) => Promise<{ ok: boolean; error?: string }>
  /** 测试/特殊环境注入；不传则运行时读 navigator.mediaDevices.getUserMedia */
  getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | null
  barcodeDetector?: BarcodeDetectorCtor | null
  /** 测试/特殊环境注入：没有 BarcodeDetector 时的页面内解码器（默认走 jsQR） */
  decodeImageData?: (data: ImageData) => string | null | undefined
}

function defaultDecodeImageData(data: ImageData): string | null {
  const found = jsQR(data.data, data.width, data.height, { inversionAttempts: 'attemptBoth' })
  return found?.data ?? null
}

export class QrScanModal extends BzsModal {
  private linkText = ''
  private linkField: ReturnType<typeof field> | null = null
  private statusEl: HTMLElement | null = null
  private videoEl: HTMLVideoElement | null = null
  private stream: MediaStream | null = null
  private detector: BarcodeDetectorLike | null = null
  private decoder: ((data: ImageData) => string | null) | null = null
  private canvas: HTMLCanvasElement | null = null
  private scanTimer: number | null = null
  private scanning = false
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

  private resolveCameraApi(): {
    getUserMedia: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | null
    detectorCtor: BarcodeDetectorCtor | null
  } {
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
    const getUserMedia =
      this.opts.getUserMedia !== undefined
        ? this.opts.getUserMedia
        : mediaDevices
          ? mediaDevices.getUserMedia.bind(mediaDevices)
          : null
    const globalDetector = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
    const detectorCtor =
      this.opts.barcodeDetector !== undefined ? this.opts.barcodeDetector : (globalDetector ?? null)
    return { getUserMedia, detectorCtor }
  }

  private async startCamera(): Promise<void> {
    const { getUserMedia, detectorCtor } = this.resolveCameraApi()
    if (!getUserMedia) {
      this.setStatus(this.host.t('pair.qrCameraUnsupported'))
      return
    }
    let detector: BarcodeDetectorLike | null = null
    if (detectorCtor) {
      try {
        detector = new detectorCtor({ formats: ['qr_code'] })
      } catch {
        detector = null
      }
    }
    try {
      const stream = await getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
      if (this.closed) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      this.stream = stream
      this.detector = detector
      // 原生识别不可用（Android WebView / iOS WKWebView 常态）或识别时报错时，用页面内 jsQR 解码
      const decoder = this.opts.decodeImageData ?? defaultDecodeImageData
      this.decoder = (data) => decoder(data) ?? null
      if (this.videoEl) {
        this.videoEl.srcObject = stream
        try {
          await Promise.resolve(this.videoEl.play()).catch(() => undefined)
        } catch {
          // 测试环境或浏览器自动播放策略拒绝播放时，下一帧 scanTick 会检查 readyState
        }
      }
      this.setStatus(this.host.t('pair.qrCameraHint'))
      this.scanTimer = window.setInterval(() => {
        void this.scanTick()
      }, 350)
    } catch {
      this.setStatus(this.host.t('pair.qrCameraDenied'))
    }
  }

  private decodeVideoFrame(): string | null {
    const video = this.videoEl
    if (!video || !this.decoder) return null
    const vw = video.videoWidth
    const vh = video.videoHeight
    if (!vw || !vh) return null
    const scale = Math.min(1, 720 / Math.max(vw, vh))
    const width = Math.max(1, Math.round(vw * scale))
    const height = Math.max(1, Math.round(vh * scale))
    if (!this.canvas) this.canvas = createEl('canvas')
    this.canvas.width = width
    this.canvas.height = height
    try {
      const ctx = this.canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) return null
      ctx.drawImage(video, 0, 0, width, height)
      const imageData = ctx.getImageData(0, 0, width, height)
      return this.decoder(imageData) ?? null
    } catch {
      return null
    }
  }

  private async scanTick(): Promise<void> {
    if (this.closed || this.scanning || this.submitting || (!this.detector && !this.decoder) || !this.videoEl) return
    if (this.videoEl.readyState < 2) return
    this.scanning = true
    try {
      let raw: string | undefined
      if (this.detector) {
        try {
          const codes = await this.detector.detect(this.videoEl)
          raw = codes?.[0]?.rawValue?.trim()
        } catch {
          // 浏览器给了构造器但底层识别不可用：降级到页面内解码
          this.detector = null
          raw = this.decodeVideoFrame()?.trim()
        }
      } else {
        raw = this.decodeVideoFrame()?.trim()
      }
      if (raw && !this.closed && !this.submitting) {
        await this.submitLink(raw)
      }
    } catch {
      // 单帧模糊/未识别到二维码是常态，下一帧继续
    } finally {
      this.scanning = false
    }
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
    }
  }

  private setStatus(message: string): void {
    if (this.statusEl) this.statusEl.textContent = message
  }

  override onClose(): void {
    this.closed = true
    if (this.scanTimer !== null) {
      window.clearInterval(this.scanTimer)
      this.scanTimer = null
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop()
      this.stream = null
    }
    if (this.videoEl) this.videoEl.srcObject = null
    this.detector = null
    this.decoder = null
    this.canvas = null
    super.onClose()
  }
}
