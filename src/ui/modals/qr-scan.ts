/* ============================================================
 * bz sync · 应用内扫码配对弹窗
 *
 * 手机系统相机对 obsidian:// 自定义协议兼容性差（扫了不跳转），
 * 因此在应用内直接用 getUserMedia + BarcodeDetector 读取电脑屏幕二维码，
 * 解码后走 host.pairFromLink 完成配对；相机不可用 / 权限被拒时给出粘贴链接兜底。
 * ============================================================ */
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
}

export class QrScanModal extends BzsModal {
  private linkText = ''
  private linkField: ReturnType<typeof field> | null = null
  private statusEl: HTMLElement | null = null
  private videoEl: HTMLVideoElement | null = null
  private stream: MediaStream | null = null
  private detector: BarcodeDetectorLike | null = null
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
    if (!getUserMedia || !detectorCtor) {
      this.setStatus(this.host.t('pair.qrCameraUnsupported'))
      return
    }
    let detector: BarcodeDetectorLike
    try {
      detector = new detectorCtor({ formats: ['qr_code'] })
    } catch {
      this.setStatus(this.host.t('pair.qrCameraUnsupported'))
      return
    }
    try {
      const stream = await getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
      if (this.closed) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      this.stream = stream
      this.detector = detector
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

  private async scanTick(): Promise<void> {
    if (this.closed || this.scanning || this.submitting || !this.detector || !this.videoEl) return
    if (this.videoEl.readyState < 2) return
    this.scanning = true
    try {
      const codes = await this.detector.detect(this.videoEl)
      const raw = codes?.[0]?.rawValue?.trim()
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
    super.onClose()
  }
}
