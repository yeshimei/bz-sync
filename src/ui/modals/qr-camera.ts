/* ============================================================
 * bz sync · 应用内扫码相机（QrScanModal 与「添加设备」第二步共用）
 *
 * 优先用浏览器原生 BarcodeDetector；Android WebView / iOS WKWebView
 * 没有它时退回 jsQR 逐帧解码。只负责取景、识别与生命周期清理，
 * 提交链接 / 结果展示由调用方处理。
 * ============================================================ */
import jsQR from 'jsqr'

export interface BarcodeResult {
  rawValue?: string
}

export interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<BarcodeResult[]>
}

export type BarcodeDetectorCtor = new (options?: { formats?: string[] }) => BarcodeDetectorLike

export type QrCameraStatus = 'unsupported' | 'denied' | 'scanning'

export interface QrCameraScannerOptions {
  video: HTMLVideoElement
  /** 测试/特殊环境注入；不传则运行时读 navigator.mediaDevices.getUserMedia */
  getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | null
  barcodeDetector?: BarcodeDetectorCtor | null
  /** 测试/特殊环境注入：没有 BarcodeDetector 时的页面内解码器（默认走 jsQR） */
  decodeImageData?: (data: ImageData) => string | null | undefined
  onCode: (raw: string) => void
  onStatus?: (status: QrCameraStatus) => void
}

export function defaultDecodeImageData(data: ImageData): string | null {
  const found = jsQR(data.data, data.width, data.height, { inversionAttempts: 'attemptBoth' })
  return found?.data ?? null
}

export class QrCameraScanner {
  private stream: MediaStream | null = null
  private detector: BarcodeDetectorLike | null = null
  private decoder: ((data: ImageData) => string | null) | null = null
  private canvas: HTMLCanvasElement | null = null
  private scanTimer: number | null = null
  private scanning = false
  private suspended = false
  private stopped = false

  constructor(private readonly opts: QrCameraScannerOptions) {}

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

  async start(): Promise<void> {
    const { getUserMedia, detectorCtor } = this.resolveCameraApi()
    if (!getUserMedia) {
      this.opts.onStatus?.('unsupported')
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
      if (this.stopped) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      this.stream = stream
      this.detector = detector
      // 原生识别不可用（Android WebView / iOS WKWebView 常态）或识别时报错时，用页面内 jsQR 解码
      const decoder = this.opts.decodeImageData ?? defaultDecodeImageData
      this.decoder = (data) => decoder(data) ?? null
      const video = this.opts.video
      video.srcObject = stream
      try {
        await Promise.resolve(video.play()).catch(() => undefined)
      } catch {
        // 测试环境或浏览器自动播放策略拒绝播放时，下一帧 scanTick 会检查 readyState
      }
      this.opts.onStatus?.('scanning')
      this.scanTimer = window.setInterval(() => {
        void this.scanTick()
      }, 350)
    } catch {
      if (!this.stopped) this.opts.onStatus?.('denied')
    }
  }

  suspend(): void {
    this.suspended = true
  }

  resume(): void {
    this.suspended = false
  }

  private decodeVideoFrame(): string | null {
    const video = this.opts.video
    if (!this.decoder) return null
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
    if (this.stopped || this.suspended || this.scanning || (!this.detector && !this.decoder)) return
    const video = this.opts.video
    if (video.readyState < 2) return
    this.scanning = true
    try {
      let raw: string | undefined
      if (this.detector) {
        try {
          const codes = await this.detector.detect(video)
          raw = codes?.[0]?.rawValue?.trim()
        } catch {
          // 浏览器给了构造器但底层识别不可用：降级到页面内解码
          this.detector = null
          raw = this.decodeVideoFrame()?.trim()
        }
      } else {
        raw = this.decodeVideoFrame()?.trim()
      }
      if (raw && !this.stopped && !this.suspended) this.opts.onCode(raw)
    } catch {
      // 单帧模糊/未识别到二维码是常态，下一帧继续
    } finally {
      this.scanning = false
    }
  }

  stop(): void {
    this.stopped = true
    if (this.scanTimer !== null) {
      window.clearInterval(this.scanTimer)
      this.scanTimer = null
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop()
      this.stream = null
    }
    this.opts.video.srcObject = null
    this.detector = null
    this.decoder = null
    this.canvas = null
  }
}
