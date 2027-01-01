/* ============================================================
 * bz sync · 添加设备三步向导弹窗
 *
 * 1 选择方式：五种方式（附近局域网 / 扫一扫 / 配对码与地址 / Hub 邀请 / 存储空间码）
 *   + 本机配对码条 + 底部通栏「查看本机二维码」；
 * 2 配对验证：按所选方式展示对应表单 / 取景框 / 预览卡；
 * 3 完成：摘要 + 查看设备 / 立即同步。
 * 行为接 host 真实方法；地址+六位码配对走 hello → WS 配对，失败回落 HTTP → addPeer。
 * ============================================================ */
import { helloPeer, pairWithPeer, SyncHttpError } from '../../platform/client'
import { pairWithPeerWs } from '../../platform/ws-client'
import { classifyFailure, normalizeAddress } from '../../core/diagnosis'
import { DEFAULT_PORT } from '../../core/settings'
import { parseHubInviteLink } from '../../core/hub-protocol'
import { formatPairLanCode } from '../../core/pair-crypto'
import { hubErrorI18nKey } from '../../platform/hub-client'
import type { HttpFn } from '../../platform/client'
import { isPrivateLanIPv4, hostOfAddress } from '../../platform/lan-address'
import type { PeerConfig, StorageConfig } from '../../core/types'
import type { DiscoveredPeer } from '../../platform/discovery'
import type { PageCtx } from '../contract'
import { diagnosisText, formatDateTime, platformLabel } from '../common'
import { parseSpaceCodeInput, spaceFingerprint, storageErrorText, storageHostLabel } from '../storage-ui'
import { LanPairModal } from '../lan-pair'
import { vBtn } from '../v2-widgets'
import {
  BzsModal,
  button,
  clear,
  h,
  iconEl,
  segmentedTabs,
} from '../kit'
import {
  defaultDecodeImageData,
  QrCameraScanner,
  type BarcodeDetectorCtor,
} from './qr-camera'

export type AddDeviceMethod = 'nearby' | 'scan' | 'code' | 'hub' | 'storage'
type WizardStep = 1 | 2 | 3
type StatusKind = 'error' | 'ok' | 'muted'
type PeerVia = 'lan' | 'code' | 'scan'

type DoneInfo =
  | { kind: 'peer'; name: string; address: string; platform?: string; peerId?: string; via: PeerVia }
  | { kind: 'hub'; hubUrl: string; vaultId: string }
  | { kind: 'storage'; storageId: string; storageName: string; fingerprint: string; devices?: number; files?: number; autoSync: boolean }

export interface AddDeviceOptions {
  /** 配对 / 加入成功后回调（来源页据此刷新设备列表）。 */
  onPaired?: () => void
  /** 直接进入某个方式的第二步（测试 / 深链用）；默认从第一步「选择方式」开始。 */
  initialMethod?: AddDeviceMethod
  /** 测试注入：扫码相机与解码器 */
  getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | null
  barcodeDetector?: BarcodeDetectorCtor | null
  decodeImageData?: (data: ImageData) => string | null | undefined
}

const WAYS: Array<{ id: AddDeviceMethod; icon: string; titleKey: string; subKey: string }> = [
  { id: 'nearby', icon: 'wifi', titleKey: 'addWizard.way.nearby', subKey: 'addWizard.way.nearbySub' },
  { id: 'scan', icon: 'scan-line', titleKey: 'addWizard.way.scan', subKey: 'addWizard.way.scanSub' },
  { id: 'code', icon: 'key-round', titleKey: 'addWizard.way.code', subKey: 'addWizard.way.codeSub' },
  { id: 'hub', icon: 'server', titleKey: 'addWizard.way.hub', subKey: 'addWizard.way.hubSub' },
  { id: 'storage', icon: 'cloud', titleKey: 'addWizard.way.storage', subKey: 'addWizard.way.storageSub' },
]

const METHOD_META: Record<AddDeviceMethod, { icon: string; titleKey: string }> = {
  nearby: { icon: 'wifi', titleKey: 'addWizard.way.nearby' },
  scan: { icon: 'scan-line', titleKey: 'addWizard.way.scan' },
  code: { icon: 'key-round', titleKey: 'addWizard.way.code' },
  hub: { icon: 'server', titleKey: 'addWizard.way.hub' },
  storage: { icon: 'cloud', titleKey: 'addWizard.way.storage' },
}

export class AddDeviceModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly opts: AddDeviceOptions
  private step: WizardStep = 1
  private method: AddDeviceMethod = 'nearby'
  private address = ''
  private pairCode = ''
  private hubInviteText = ''
  private hubPreviewEl: HTMLElement | null = null
  private storageId = ''
  private storageInput = ''
  private storagePreview: { ok: boolean; spaceCode?: string; devices?: number; files?: number; code?: string } | null = null
  private storagePreviewRaw = ''
  private busy = false
  private status: { kind: StatusKind; text: string } | null = null
  private done: DoneInfo | null = null
  private timer: number | null = null
  private lastNearbySignature = ''
  private lastDiscoveryKickAt = 0
  private scanner: QrCameraScanner | null = null
  private scanVideoEl: HTMLVideoElement | null = null
  private scanStatusEl: HTMLElement | null = null
  private albumInput: HTMLInputElement | null = null

  constructor(ctx: PageCtx, options: AddDeviceOptions = {}) {
    super(ctx.app, {
      heading: ctx.t('addDevice.title'),
      size: 'md',
      fullMobile: true,
      className: 'bz-sync-v2-modal bz-sync-v2-form-modal bz-sync-adddevice-modal bz-sync-add-modal',
    })
    this.ctx = ctx
    this.opts = options
  }

  override onOpen(): void {
    super.onOpen()
    if (this.opts.initialMethod) {
      this.method = this.opts.initialMethod
      this.step = 2
      this.prepareMethod()
    }
    this.render()
    if (this.step === 2 && this.method === 'nearby') this.triggerDiscovery()
    if (this.step === 2 && this.method === 'scan') this.startScan()
    this.timer = window.setInterval(() => this.refreshState(), 1000)
  }

  override onClose(): void {
    if (this.timer !== null) window.clearInterval(this.timer)
    this.timer = null
    this.stopScan()
    super.onClose()
  }

  // ───────────────────────────── 状态与数据 ─────────────────────────────

  private storages(): StorageConfig[] {
    return this.ctx.host.settings.storages ?? []
  }

  private ensureStorageSelection(): void {
    const list = this.storages()
    if (!list.some((item) => item.id === this.storageId)) {
      this.storageId = list[0]?.id ?? ''
      this.storagePreview = null
      this.storagePreviewRaw = ''
    }
  }

  private prepareMethod(): void {
    this.status = null
    if (this.method === 'storage') this.ensureStorageSelection()
  }

  private nearbyCandidates(): DiscoveredPeer[] {
    const pairedIds = new Set(this.ctx.host.settings.peers.map((peer) => peer.id))
    return this.ctx.host
      .discoveredPeers()
      .filter((peer) => !pairedIds.has(peer.deviceId) && isPrivateLanIPv4(hostOfAddress(peer.address)))
  }

  private nearbySignature(): string {
    return this.nearbyCandidates()
      .map((peer) => `${peer.deviceId}|${peer.address}|${peer.deviceName}|${peer.platform}`)
      .join(';')
  }

  private triggerDiscovery(): void {
    this.lastDiscoveryKickAt = Date.now()
    const host = this.ctx.host
    if (!host.refreshDiscovered) return
    void host
      .refreshDiscovered()
      .then(() => {
        if (!this.busy) this.refreshState()
      })
      .catch(() => {
        // 探测失败保持现有列表，下一轮定时器再试
      })
  }

  /** 定时刷新附近设备列表；状态变化才重绘，避免打断输入。 */
  private refreshState(): void {
    if (this.step !== 2 || this.method !== 'nearby') return
    const signature = this.nearbySignature()
    if (signature !== this.lastNearbySignature) {
      this.lastNearbySignature = signature
      this.render()
    }
    // 停留在附近页时每 12 秒补扫一轮，电脑中途开机或首轮超时时也能自动出现
    if (!this.busy && Date.now() - this.lastDiscoveryKickAt >= 12000) this.triggerDiscovery()
  }

  private openMethod(method: AddDeviceMethod): void {
    this.stopScan()
    this.method = method
    this.step = 2
    this.prepareMethod()
    this.render()
    if (method === 'nearby') {
      this.triggerDiscovery()
    } else if (method === 'scan') {
      this.startScan()
    }
  }

  private goStep1(): void {
    this.stopScan()
    this.step = 1
    this.status = null
    this.render()
  }

  private enterDone(info: DoneInfo): void {
    this.stopScan()
    this.done = info
    this.step = 3
    this.status = null
    try {
      this.opts.onPaired?.()
    } catch {
      /* 刷新失败不影响已成功的结果 */
    }
    this.render()
  }

  private finishPeer(peer: { name?: string; address?: string; platform?: string; peerId?: string }, via: PeerVia): void {
    this.enterDone({
      kind: 'peer',
      name: peer.name ?? '',
      address: peer.address ?? '',
      platform: peer.platform,
      peerId: peer.peerId,
      via,
    })
  }

  private finishHub(hubUrl: string, vaultId: string): void {
    this.enterDone({ kind: 'hub', hubUrl, vaultId })
  }

  private finishStorage(previewCode: string, devices: number | undefined, files: number | undefined): void {
    const cfg = this.storages().find((item) => item.id === this.storageId)
    this.enterDone({
      kind: 'storage',
      storageId: this.storageId,
      storageName: cfg ? cfg.name || cfg.endpoint : this.storageId,
      fingerprint: spaceFingerprint(previewCode),
      devices,
      files,
      autoSync: cfg ? cfg.autoSync !== false : true,
    })
  }

  // ───────────────────────────── 渲染 ─────────────────────────────

  private render(): void {
    clear(this.bodyEl)
    this.hubPreviewEl = null
    this.bodyEl.append(this.renderStepper())
    if (this.step === 1) this.renderStep1()
    else if (this.step === 2) this.renderStep2()
    else this.renderStep3()
    this.renderFooter()
    if (this.step === 2 && this.method === 'nearby') this.lastNearbySignature = this.nearbySignature()
  }

  private renderStepper(): HTMLElement {
    const { t } = this.ctx
    const labels = [t('addWizard.step.choose'), t('addWizard.step.verify'), t('addWizard.step.done')]
    const nodes: HTMLElement[] = []
    labels.forEach((label, index) => {
      const n = index + 1
      const state = n < this.step ? 'is-done' : n === this.step ? 'is-current' : ''
      nodes.push(
        h('span', {
          cls: ['bz-sync-add-step', state].filter(Boolean),
          children: [
            h('span', {
              cls: 'bz-sync-add-step-dot',
              children: n < this.step ? [iconEl('check')] : [String(n)],
            }),
            h('span', { cls: 'bz-sync-add-step-label', text: label }),
          ],
        }),
      )
      if (n < 3) {
        nodes.push(h('span', { cls: ['bz-sync-add-stepline', n < this.step ? 'is-done' : ''].filter(Boolean) }))
      }
    })
    return h('div', { cls: 'bz-sync-add-stepper', children: nodes })
  }

  private methodBar(): HTMLElement {
    const meta = METHOD_META[this.method]
    const { t } = this.ctx
    return h('div', {
      cls: 'bz-sync-add-method',
      children: [
        h('span', { cls: 'bz-sync-add-method-ico', children: [iconEl(meta.icon)] }),
        h('span', { cls: 'bz-sync-add-method-name', text: t(meta.titleKey) }),
        h('button', {
          cls: 'bz-sync-add-method-switch',
          attr: { type: 'button' },
          text: t('addWizard.changeMethod'),
          events: { click: () => this.goStep1() },
        }),
      ],
    })
  }

  private renderStep1(): void {
    const { host, t } = this.ctx
    const ways = h(
      'div',
      {
        cls: 'bz-sync-add-ways',
        children: WAYS.map((way) =>
          h('button', {
            cls: 'bz-sync-add-way',
            attr: { type: 'button' },
            events: { click: () => this.openMethod(way.id) },
            children: [
              h('span', { cls: 'bz-sync-add-way-ico', children: [iconEl(way.icon)] }),
              h('span', {
                cls: 'bz-sync-add-way-main',
                children: [
                  h('span', { cls: 'bz-sync-add-way-title', text: t(way.titleKey) }),
                  h('span', { cls: 'bz-sync-add-way-sub', text: t(way.subKey) }),
                ],
              }),
              h('span', { cls: 'bz-sync-add-way-chev', children: [iconEl('chevron-right')] }),
            ],
          }),
        ),
      },
    )
    this.bodyEl.append(ways)

    const localText = h('span', { cls: 'bz-sync-add-local-text' })
    if (host.server) {
      const info = host.ensurePairCode()
      const usable = host.addressViews().filter((view) => view.usable)
      const port = host.server.port ?? host.settings.port
      const addr = usable[0] ? `${usable[0].address}:${port}` : ''
      localText.append(
        `${t('addWizard.localCode')} `,
        h('span', { cls: 'bz-sync-mono', text: formatPairLanCode(info.code) }),
      )
      if (addr) {
        localText.append(
          ` · ${t('addWizard.localAddress')} `,
          h('span', { cls: 'bz-sync-mono bz-sync-add-local-addr', text: addr }),
        )
      }
    } else {
      localText.textContent = t('addWizard.localClient')
    }
    this.bodyEl.append(
      h('div', {
        cls: 'bz-sync-add-local',
        children: [
          h('span', { cls: 'bz-sync-add-local-dot' }),
          localText,
          h('button', {
            cls: 'bz-sync-add-local-link',
            attr: { type: 'button' },
            text: t('addWizard.localQr'),
            events: { click: () => host.showPairQr() },
          }),
        ],
      }),
    )
  }

  private renderStep2(): void {
    this.bodyEl.append(this.methodBar())
    if (this.method === 'nearby') this.renderNearby()
    else if (this.method === 'scan') this.renderScan()
    else if (this.method === 'code') this.renderCode()
    else if (this.method === 'hub') this.renderHub()
    else this.renderStorage()
    if (this.status && this.method !== 'scan') this.appendStatus()
  }

  private appendStatus(): void {
    if (!this.status) return
    const { t } = this.ctx
    this.bodyEl.append(
      h('div', {
        cls: [
          'bz-sync-status-line',
          this.status.kind === 'error' ? 'bz-sync-status-error' : this.status.kind === 'ok'
            ? 'bz-sync-status-ok'
            : 'bz-sync-status-muted',
        ],
        text: this.status.text,
      }),
    )
    if (this.status.kind === 'error' && this.ctx.host.isMobile) {
      this.bodyEl.append(h('div', { cls: 'bz-sync-row-meta bz-sync-note-line', text: t('lanPair.localNetworkHint') }))
    }
  }

  private textField(label: string, input: HTMLElement): HTMLElement {
    return h('div', {
      cls: 'bz-sync-field',
      children: [h('label', { cls: 'bz-sync-field-label', text: label }), input],
    })
  }

  private makeInput(cls: string, value: string, placeholder: string, onInput: (value: string) => void): HTMLInputElement {
    const el = h('input', {
      cls: ['bz-sync-input', cls].filter(Boolean),
      attr: { type: 'text', placeholder, spellcheck: 'false', autocomplete: 'off' },
      events: {
        input: (event) => onInput((event.target as HTMLInputElement).value),
      },
    })
    el.value = value
    return el
  }

  private renderNearby(): void {
    const { t } = this.ctx
    const nearby = this.nearbyCandidates()
    this.bodyEl.append(
      h('div', {
        cls: 'bz-sync-add-search',
        children: [h('span', { cls: 'bz-sync-add-pulse' }), h('span', { text: t('addWizard.nearbySearching') })],
      }),
    )
    if (nearby.length === 0) {
      this.bodyEl.append(
        h('div', {
          cls: 'bz-sync-add-found',
          children: [h('div', { cls: 'bz-sync-add-found-empty', text: t('addDevice.nearbyEmpty') })],
        }),
      )
    } else {
      this.bodyEl.append(
        h('div', {
          cls: 'bz-sync-add-found',
          children: nearby.map((found) =>
            h('div', {
              cls: 'bz-sync-add-found-row',
              children: [
                h('span', {
                  cls: 'bz-sync-add-found-ico',
                  children: [iconEl(found.platform === 'mobile' ? 'smartphone' : 'monitor')],
                }),
                h('span', {
                  cls: 'bz-sync-add-found-main',
                  children: [
                    h('span', { cls: 'bz-sync-add-found-name', text: found.deviceName }),
                    h('span', {
                      cls: 'bz-sync-add-found-meta',
                      text: `${found.address} · ${platformLabel(t, found.platform)} · ${t('addWizard.sameWifi')}`,
                    }),
                  ],
                }),
                button('primary', {
                  cls: 'bz-sync-add-found-act',
                  label: t('action.pair'),
                  onClick: () => {
                    new LanPairModal(this.ctx.host, found, () =>
                      this.finishPeer({
                        name: found.deviceName,
                        address: found.address,
                        platform: found.platform,
                        peerId: found.deviceId,
                      }, 'lan'),
                    ).open()
                  },
                }),
              ],
            }),
          ),
        }),
      )
    }
    this.bodyEl.append(h('p', { cls: 'bz-sync-add-hint', text: t('addWizard.nearbyHint') }))
  }

  private renderScan(): void {
    const { t } = this.ctx
    const video = h('video', { cls: 'bz-sync-add-scan-video' })
    video.autoplay = true
    video.muted = true
    video.setAttribute('playsinline', '')
    this.scanVideoEl = video
    this.scanStatusEl = h('span', { text: t('addWizard.scanHint') })
    const albumInput = h('input', {
      cls: 'bz-sync-add-file',
      attr: { type: 'file', accept: 'image/*' },
      events: {
        change: (event) => {
          const input = event.target as HTMLInputElement
          const file = input.files?.[0] ?? null
          input.value = ''
          void this.onPickAlbum(file)
        },
      },
    })
    this.albumInput = albumInput
    this.bodyEl.append(
      h('div', {
        cls: 'bz-sync-add-scan',
        children: [
          video,
          h('span', { cls: 'bz-sync-add-scan-ico', children: [iconEl('qr-code')] }),
          h('span', { cls: 'bz-sync-add-corner tl' }),
          h('span', { cls: 'bz-sync-add-corner tr' }),
          h('span', { cls: 'bz-sync-add-corner bl' }),
          h('span', { cls: 'bz-sync-add-corner br' }),
          h('span', { cls: 'bz-sync-add-scanline' }),
        ],
      }),
      h('p', {
        cls: 'bz-sync-add-scan-status',
        children: [h('span', { cls: 'bz-sync-add-pulse' }), this.scanStatusEl],
      }),
      h('p', { cls: 'bz-sync-add-hint bz-sync-add-center', text: t('addWizard.scanNote') }),
      albumInput,
    )
  }

  private renderCode(): void {
    const { t } = this.ctx
    this.bodyEl.append(
      h('p', { cls: 'bz-sync-add-lead', text: t('addWizard.codeLead') }),
      this.textField(
        t('addDevice.address'),
        this.makeInput('bz-sync-add-input bz-sync-input-mono', this.address, '192.168.1.5:8747', (value) => {
          this.address = value
        }),
      ),
      this.textField(
        t('addWizard.pairCodeLabel'),
        (() => {
          const el = h('input', {
            cls: 'bz-sync-input bz-sync-add-otp',
            attr: { type: 'text', placeholder: t('addDevice.codeHint'), maxlength: '6', inputmode: 'numeric', spellcheck: 'false', autocomplete: 'off' },
            events: {
              input: (event) => {
                const input = event.target as HTMLInputElement
                this.pairCode = input.value.replace(/\D/g, '').slice(0, 6)
                if (input.value !== this.pairCode) input.value = this.pairCode
              },
              keydown: (event) => {
                if ((event as KeyboardEvent).key === 'Enter') void this.connectByAddress()
              },
            },
          })
          el.value = this.pairCode
          return el
        })(),
      ),
      h('p', { cls: 'bz-sync-add-hint', text: t('addWizard.codeHint') }),
    )
  }

  private renderHub(): void {
    const { t } = this.ctx
    const input = this.makeInput('bz-sync-add-input bz-sync-input-mono', this.hubInviteText, t('hub.join.placeholder'), (value) => {
      this.hubInviteText = value
      this.updateHubPreview()
    })
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') void this.joinHub()
    })
    this.hubPreviewEl = h('div', { cls: 'bz-sync-add-previewbox' })
    this.bodyEl.append(
      h('p', { cls: 'bz-sync-add-lead', text: t('addWizard.hubLead') }),
      this.textField(t('hub.invite.linkLabel'), input),
      this.hubPreviewEl,
    )
    this.updateHubPreview()
  }

  private kvRow(k: string, v: string, cls?: string): HTMLElement {
    return h('div', {
      cls: 'bz-sync-add-kv',
      children: [
        h('span', { cls: 'bz-sync-add-kv-k', text: k }),
        h('span', { cls: ['bz-sync-add-kv-v', cls].filter(Boolean).join(' '), text: v }),
      ],
    })
  }

  private previewCard(title: string, rows: HTMLElement[]): HTMLElement {
    return h('div', {
      cls: 'bz-sync-add-card',
      children: [
        h('div', {
          cls: 'bz-sync-add-card-h',
          children: [iconEl('shield-check'), h('span', { text: title })],
        }),
        ...rows,
      ],
    })
  }

  private updateHubPreview(): void {
    const box = this.hubPreviewEl
    if (!box) return
    clear(box)
    const raw = this.hubInviteText.trim()
    if (!raw) return
    const parsed = parseHubInviteLink(raw, { now: Date.now() })
    if (!parsed.ok) {
      const key = hubErrorI18nKey(parsed.reason === 'expired' ? 'invite-expired' : 'invite-invalid')
      box.append(h('div', { cls: 'bz-sync-error-text', text: this.ctx.host.t(key) }))
      return
    }
    const { t } = this.ctx
    box.append(
      this.previewCard(t('addWizard.hubRecognized'), [
        this.kvRow(t('addWizard.hubAddress'), parsed.invite.hubUrl, 'bz-sync-mono'),
        this.kvRow(t('addWizard.hubSpace'), parsed.invite.vaultId, 'bz-sync-mono'),
        this.kvRow(t('addWizard.expiresAt'), formatDateTime(parsed.invite.expiresAt)),
        this.kvRow(t('addWizard.e2ee'), t('addWizard.enabled'), 'bz-sync-add-ok'),
      ]),
    )
  }

  private renderStorage(): void {
    const { t } = this.ctx
    const list = this.storages()
    this.bodyEl.append(h('p', { cls: 'bz-sync-add-lead', text: t('addWizard.storageLead') }))
    if (list.length === 0) {
      this.bodyEl.append(
        this.previewCard(t('addWizard.way.storage'), [
          h('p', { cls: 'bz-sync-add-hint', text: t('addWizard.storageNone') }),
        ]),
      )
      return
    }
    if (list.length > 1) {
      this.bodyEl.append(
        h('div', { cls: 'bz-sync-add-picker' }, [
          h('div', { cls: 'bz-sync-field-label', text: t('addWizard.storagePick') }),
          segmentedTabs({
            active: this.storageId,
            options: list.map((item) => ({ id: item.id, label: item.name || storageHostLabel(item.endpoint) })),
            onChange: (id) => {
              this.storageId = id
              this.storagePreview = null
              this.storagePreviewRaw = ''
              this.status = null
              this.render()
            },
          }),
        ]),
      )
    }
    const area = h('textarea', {
      cls: 'bz-sync-input bz-sync-add-input bz-sync-add-codearea bz-sync-input-mono',
      attr: { rows: '2', placeholder: t('storage.space.joinPlaceholder'), spellcheck: 'false' },
      events: {
        input: (event) => {
          this.storageInput = (event.target as HTMLTextAreaElement).value
          this.renderFooter()
        },
      },
    })
    area.value = this.storageInput
    this.bodyEl.append(this.textField(t('addWizard.storageCodeLabel'), area))

    const cfg = list.find((item) => item.id === this.storageId)
    if (this.storagePreview?.ok && cfg) {
      const code = this.storagePreview.spaceCode ?? parseSpaceCodeInput(this.storageInput) ?? ''
      const kindLabel = cfg.kind === 's3' ? 'S3' : 'WebDAV'
      const rows = [
        this.kvRow(t('addWizard.storageType'), kindLabel),
        this.kvRow(t('addWizard.storageEndpoint'), storageHostLabel(cfg.endpoint), 'bz-sync-mono'),
        this.kvRow(t('addWizard.storageFingerprint'), spaceFingerprint(code), 'bz-sync-mono'),
        this.kvRow(t('addWizard.storageDevices'), t('addWizard.storageCountDevices', { n: this.storagePreview.devices ?? 0 })),
        this.kvRow(t('addWizard.storageFiles'), t('addWizard.storageCountFiles', { n: this.storagePreview.files ?? 0 })),
      ]
      this.bodyEl.append(this.previewCard(t('addWizard.storagePreviewTitle'), rows))
    }
  }

  private renderStep3(): void {
    const info = this.done
    if (!info) return
    const { t } = this.ctx
    let title = ''
    let sub = ''
    const rows: HTMLElement[] = []
    if (info.kind === 'peer') {
      title = info.name ? t('addWizard.donePeerTitle', { name: info.name }) : t('addWizard.doneGenericTitle')
      sub = t('addWizard.donePeerSub')
      const deviceVal = h('span', { cls: 'bz-sync-add-sumv' })
      if (info.name) {
        deviceVal.append(iconEl(info.platform === 'mobile' ? 'smartphone' : 'monitor'), h('span', { text: info.name }))
      } else {
        deviceVal.textContent = '—'
      }
      rows.push(
        h('div', { cls: 'bz-sync-add-sumrow', children: [h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumDevice') }), deviceVal] }),
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumAddress') }),
            h('span', { cls: 'bz-sync-add-sumv bz-sync-mono', text: info.address || '—' }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumTransport') }),
            h('span', { cls: 'bz-sync-add-sumv', text: t('addWizard.transportLan') }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumAutoSync') }),
            h('span', { cls: 'bz-sync-add-sumv bz-sync-add-ok', text: t('addWizard.opened') }),
          ],
        }),
      )
    } else if (info.kind === 'hub') {
      title = t('addWizard.doneHubTitle')
      sub = t('addWizard.doneHubSub')
      rows.push(
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.hubAddress') }),
            h('span', { cls: 'bz-sync-add-sumv bz-sync-mono', text: info.hubUrl }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.hubSpace') }),
            h('span', { cls: 'bz-sync-add-sumv bz-sync-mono', text: info.vaultId }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumTransport') }),
            h('span', { cls: 'bz-sync-add-sumv', text: t('addWizard.transportHub') }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumAutoSync') }),
            h('span', { cls: 'bz-sync-add-sumv bz-sync-add-ok', text: t('addWizard.opened') }),
          ],
        }),
      )
    } else {
      title = t('addWizard.doneStorageTitle')
      sub = t('addWizard.doneStorageSub')
      rows.push(
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumFingerprint') }),
            h('span', { cls: 'bz-sync-add-sumv bz-sync-mono', text: info.fingerprint }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumStorage') }),
            h('span', { cls: 'bz-sync-add-sumv', text: info.storageName }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumMembers') }),
            h('span', {
              cls: 'bz-sync-add-sumv',
              text: info.devices === undefined ? '—' : t('addWizard.storageCountDevices', { n: info.devices }),
            }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-add-sumrow',
          children: [
            h('span', { cls: 'bz-sync-add-sumk', text: t('addWizard.sumAutoSync') }),
            h('span', {
              cls: ['bz-sync-add-sumv', info.autoSync ? 'bz-sync-add-ok' : ''].filter(Boolean).join(' '),
              text: info.autoSync ? t('addWizard.opened') : t('addWizard.off'),
            }),
          ],
        }),
      )
    }
    this.bodyEl.append(
      h('div', {
        cls: 'bz-sync-add-done',
        children: [
          h('span', { cls: 'bz-sync-add-done-badge', children: [iconEl('check')] }),
          h('div', { cls: 'bz-sync-add-done-title', text: title }),
          h('div', { cls: 'bz-sync-add-done-sub', text: sub }),
        ],
      }),
      h('div', { cls: 'bz-sync-add-summary', children: rows }),
    )
  }

  private storagePreviewReady(): boolean {
    return Boolean(this.storagePreview?.ok && this.storagePreviewRaw === this.storageInput.trim())
  }

  private renderFooter(): void {
    const { host, t } = this.ctx
    if (this.step === 1) {
      this.setFooter([
        vBtn(t('addWizard.viewMyQr'), {
          kind: 'pri',
          icon: 'qr-code',
          grow: true,
          cls: 'bz-sync-add-qrbtn',
          onClick: () => host.showPairQr(),
        }),
      ])
      return
    }
    if (this.step === 3) {
      this.setFooter([
        vBtn(t('addWizard.viewDevices'), { kind: 'default', onClick: () => this.close() }),
        vBtn(this.busy ? t('addWizard.syncing') : t('addWizard.syncNow'), {
          kind: 'pri',
          icon: 'refresh-cw',
          grow: true,
          disabled: this.busy,
          onClick: () => void this.syncNow(),
        }),
      ])
      return
    }
    if (this.method === 'nearby') {
      this.setFooter([
        vBtn(t('addWizard.rescan'), {
          icon: 'refresh-cw',
          grow: true,
          onClick: () => {
            this.triggerDiscovery()
            this.render()
          },
        }),
      ])
      return
    }
    if (this.method === 'scan') {
      this.setFooter([
        vBtn(t('addWizard.pickAlbum'), {
          icon: 'image',
          grow: true,
          onClick: () => this.albumInput?.click(),
        }),
        vBtn(t('addWizard.manualCode'), {
          icon: 'keyboard',
          grow: true,
          onClick: () => this.openMethod('code'),
        }),
      ])
      return
    }
    if (this.method === 'code') {
      this.setFooter([
        vBtn(t('action.connect'), {
          kind: 'pri',
          grow: true,
          disabled: this.busy,
          onClick: () => void this.connectByAddress(),
        }),
      ])
      return
    }
    if (this.method === 'hub') {
      this.setFooter([
        vBtn(this.busy ? t('hub.action.joining') : t('addWizard.joinHub'), {
          kind: 'pri',
          grow: true,
          disabled: this.busy,
          onClick: () => void this.joinHub(),
        }),
      ])
      return
    }
    if (this.storages().length === 0) {
      this.setFooter([
        vBtn(t('addWizard.storageGoSettings'), {
          kind: 'default',
          grow: true,
          onClick: () => {
            this.close()
            if (this.ctx.openSettingsGroup) this.ctx.openSettingsGroup('storageGrp')
            else this.ctx.go('settings')
          },
        }),
      ])
      return
    }
    const label = this.busy
      ? t(this.storagePreviewReady() ? 'storage.space.joining' : 'storage.space.previewing')
      : this.storagePreviewReady()
        ? t('addWizard.storageJoin')
        : t('addWizard.storagePreview')
    this.setFooter([
      vBtn(label, {
        kind: 'pri',
        grow: true,
        disabled: this.busy,
        onClick: () => void this.storagePrimary(),
      }),
    ])
  }

  // ───────────────────────────── 交互行为 ─────────────────────────────

  private setScanStatus(message: string): void {
    if (this.scanStatusEl) this.scanStatusEl.textContent = message
  }

  private startScan(): void {
    if (this.scanner || !this.scanVideoEl) return
    const { t } = this.ctx
    const scanner = new QrCameraScanner({
      video: this.scanVideoEl,
      getUserMedia: this.opts.getUserMedia,
      barcodeDetector: this.opts.barcodeDetector,
      decodeImageData: this.opts.decodeImageData,
      onCode: (raw) => {
        if (!this.busy) void this.submitScannedLink(raw)
      },
      onStatus: (status) => {
        if (this.step !== 2 || this.method !== 'scan') return
        if (status === 'unsupported') this.setScanStatus(t('pair.qrCameraUnsupported'))
        else if (status === 'denied') this.setScanStatus(t('pair.qrCameraDenied'))
        else if (status === 'scanning' && !this.busy) this.setScanStatus(t('addWizard.scanHint'))
      },
    })
    this.scanner = scanner
    void scanner.start()
  }

  private stopScan(): void {
    this.scanner?.stop()
    this.scanner = null
    this.scanVideoEl = null
    this.scanStatusEl = null
    this.albumInput = null
  }

  private async submitScannedLink(raw: string): Promise<void> {
    const { host, t } = this.ctx
    const link = raw.trim()
    if (!link || this.busy) return
    if (!host.pairFromLink) {
      this.setScanStatus(t('pair.qrScanInvalid'))
      return
    }
    this.busy = true
    this.scanner?.suspend()
    this.setScanStatus(t('pair.connecting'))
    try {
      const before = new Set(host.settings.peers.map((peer) => peer.id))
      const result = await host.pairFromLink(link)
      if (this.step !== 2 || this.method !== 'scan') return
      if (result.ok) {
        const added = host.settings.peers.find((peer) => !before.has(peer.id))
        this.finishPeer(
          added
            ? { name: added.name, address: added.address, platform: added.platform, peerId: added.id }
            : {},
          'scan',
        )
      } else {
        this.setScanStatus(result.error || t('pair.qrScanInvalid'))
      }
    } catch (error) {
      if (this.step === 2 && this.method === 'scan') {
        this.setScanStatus(error instanceof Error && error.message ? error.message : t('pair.qrScanInvalid'))
      }
    } finally {
      this.busy = false
      if (this.scanner) this.scanner.resume()
    }
  }

  private async onPickAlbum(file: File | null): Promise<void> {
    if (!file || this.busy) return
    const { t } = this.ctx
    this.setScanStatus(t('addWizard.scanReading'))
    const raw = await this.decodeImageFile(file)
    if (this.step !== 2 || this.method !== 'scan') return
    if (!raw) {
      this.setScanStatus(t('addWizard.pickAlbumFail'))
      return
    }
    await this.submitScannedLink(raw)
  }

  /** 从相册图片解码二维码：优先 BarcodeDetector，缺失时用页面内 jsQR。 */
  private async decodeImageFile(file: File): Promise<string | null> {
    try {
      if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null
      const url = URL.createObjectURL(file)
      try {
        const img = new Image()
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve()
          img.onerror = () => reject(new Error('image-load-failed'))
          img.src = url
        })
        const naturalW = img.naturalWidth || img.width || 1
        const naturalH = img.naturalHeight || img.height || 1
        const scale = Math.min(1, 1024 / Math.max(naturalW, naturalH))
        const width = Math.max(1, Math.round(naturalW * scale))
        const height = Math.max(1, Math.round(naturalH * scale))
        const canvas = createEl('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) return null
        ctx.drawImage(img, 0, 0, width, height)
        const decode = this.opts.decodeImageData ?? defaultDecodeImageData
        const decoded = decode(ctx.getImageData(0, 0, width, height)) ?? null
        return decoded?.trim() ? decoded.trim() : null
      } finally {
        URL.revokeObjectURL(url)
      }
    } catch {
      return null
    }
  }

  private async joinHub(): Promise<void> {
    const { host, t } = this.ctx
    if (this.busy || !host.joinHubInvite) return
    const link = this.hubInviteText.trim()
    const parsed = parseHubInviteLink(link, { now: Date.now() })
    if (!parsed.ok) {
      if (!link) {
        this.status = { kind: 'error', text: host.t(hubErrorI18nKey('invite-invalid')) }
        this.render()
      } else {
        // 非空但无效的链接：输入框下方的实时预览已给出具体原因（格式 / 过期）
        this.updateHubPreview()
      }
      return
    }
    this.busy = true
    this.status = { kind: 'muted', text: t('hub.action.joining') }
    this.render()
    let result: { ok: boolean; code?: string } | undefined
    try {
      result = await host.joinHubInvite(link)
    } catch {
      this.busy = false
      this.status = { kind: 'error', text: t(hubErrorI18nKey('network')) }
      this.render()
      return
    } finally {
      this.busy = false
    }
    if (result?.ok) {
      host.notify(t('hub.join.success'))
      this.finishHub(parsed.invite.hubUrl, parsed.invite.vaultId)
      return
    }
    this.status = { kind: 'error', text: t(hubErrorI18nKey(result?.code ?? 'invite-invalid')) }
    this.render()
  }

  private async storagePrimary(): Promise<void> {
    if (this.storagePreviewReady()) await this.joinStorage()
    else await this.runStoragePreview()
  }

  private async runStoragePreview(): Promise<void> {
    const { host, t } = this.ctx
    if (this.busy || !this.storageId) return
    this.status = null
    this.storagePreview = null
    this.storagePreviewRaw = ''
    const code = parseSpaceCodeInput(this.storageInput)
    if (!code) {
      this.status = { kind: 'error', text: t('storage.space.badCode') }
      this.render()
      return
    }
    this.busy = true
    this.status = { kind: 'muted', text: t('storage.space.previewing') }
    this.render()
    let result: { ok: boolean; spaceCode?: string; devices?: number; files?: number; code?: string }
    try {
      result = (await host.previewStorageJoin?.(this.storageId, code)) ?? { ok: false, code: 'raw-http-unavailable' }
    } finally {
      this.busy = false
    }
    if (result.ok) {
      this.storagePreview = { ...result, spaceCode: result.spaceCode ?? code }
      this.storagePreviewRaw = this.storageInput.trim()
      this.status = null
    } else {
      this.status = { kind: 'error', text: storageErrorText(t, result.code) }
    }
    this.render()
  }

  private async joinStorage(): Promise<void> {
    const { host, t } = this.ctx
    if (this.busy || !this.storageId || !this.storagePreview?.ok) return
    this.busy = true
    this.status = { kind: 'muted', text: t('storage.space.joining') }
    this.render()
    let ok = false
    try {
      ok = (await host.joinStorageSpace?.(this.storageId, this.storageInput)) ?? false
    } finally {
      this.busy = false
    }
    if (ok) {
      const code = this.storagePreview.spaceCode ?? parseSpaceCodeInput(this.storageInput) ?? ''
      this.finishStorage(code, this.storagePreview.devices, this.storagePreview.files)
      return
    }
    this.status = { kind: 'error', text: t('storage.space.badCode') }
    this.render()
  }

  private async syncNow(): Promise<void> {
    const { host } = this.ctx
    const info = this.done
    if (this.busy || !info) return
    this.busy = true
    this.renderFooter()
    try {
      if (info.kind === 'peer' && info.peerId) await host.syncPeer(info.peerId)
      else if (info.kind === 'hub') await host.syncHubNow?.()
      else if (info.kind === 'storage') await host.syncStorage?.(info.storageId)
    } catch {
      /* 同步失败由宿主自己的状态与提示展示 */
    } finally {
      this.busy = false
    }
    this.close()
  }

  /** 地址 + 六位码配对：hello 核对身份 → WS 配对，网络回落 HTTP；成功落 peer 后进入完成步骤。 */
  private async connectByAddress(): Promise<void> {
    const { host, t } = this.ctx
    if (this.busy) return

    const rawAddress = this.address.trim()
    if (!rawAddress) {
      this.status = { kind: 'error', text: t('pair.needAddress') }
      this.render()
      return
    }
    let address = normalizeAddress(rawAddress)
    if (!address) address = await this.probeBareAddress(rawAddress, host.engine.deps.http)
    if (!address) {
      this.status = { kind: 'error', text: diagnosisText(t, 'address-invalid') }
      this.render()
      return
    }
    if (!/^\d{6}$/.test(this.pairCode)) {
      this.status = { kind: 'error', text: t('pair.needCode') }
      this.render()
      return
    }

    this.busy = true
    this.status = { kind: 'muted', text: t('pair.connecting') }
    this.render()

    try {
      const hello = await helloPeer({
        address,
        http: host.engine.deps.http,
        timeoutMs: 6000,
      })
      if (hello.deviceId === host.engine.deps.state.deviceId) {
        this.status = { kind: 'error', text: t('pair.self') }
        return
      }
      if (host.settings.peers.some((peer) => peer.id === hello.deviceId)) {
        this.status = { kind: 'error', text: t('pair.already') }
        return
      }

      let paired: {
        token: string
        peerId: string
        deviceId: string
        deviceName: string
        platform: 'desktop' | 'mobile'
      }
      let transport: PeerConfig['transport'] = 'ws'
      try {
        paired = await pairWithPeerWs({
          address,
          code: this.pairCode,
          deviceId: host.engine.deps.state.deviceId,
          deviceName: host.settings.deviceName,
          platform: host.isMobile ? 'mobile' : 'desktop',
          encryption: host.settings.encryption,
          expectedDeviceId: hello.deviceId,
          timeoutMs: 8000,
        })
      } catch (error) {
        const code = error instanceof SyncHttpError ? error.code : ''
        if (!['network', 'timeout', 'ws-unavailable', 'closed'].includes(code)) throw error
        paired = await pairWithPeer({
          address,
          code: this.pairCode,
          deviceId: host.engine.deps.state.deviceId,
          deviceName: host.settings.deviceName,
          platform: host.isMobile ? 'mobile' : 'desktop',
          encryption: host.settings.encryption,
          expectedDeviceId: hello.deviceId,
          http: host.engine.deps.http,
        })
        transport = 'http'
      }

      const peer: PeerConfig = {
        id: paired.peerId,
        name: paired.deviceName,
        address,
        token: paired.token,
        platform: paired.platform,
        hasServer: true,
        autoSync: true,
        transport,
      }
      await host.addPeer(peer)
      host.notify(t('pair.success', { name: paired.deviceName }))
      this.busy = false
      this.finishPeer(
        { name: paired.deviceName, address, platform: paired.platform, peerId: paired.peerId },
        'code',
      )
      return
    } catch (error) {
      this.status = { kind: 'error', text: diagnosisText(t, classifyFailure(error)) }
    } finally {
      this.busy = false
      if (this.step === 2 && !this.done) this.render()
    }
  }

  /** 用户只填 IP 不带端口时，按偏好端口与常见顺延端口做 hello 探测，找到真实同步端口。 */
  private async probeBareAddress(rawAddress: string, http: HttpFn): Promise<string> {
    const bare = rawAddress.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')
    if (!bare || bare.includes(':')) return ''
    const ports: number[] = []
    for (const port of [this.ctx.host.settings.port, DEFAULT_PORT, DEFAULT_PORT + 1]) {
      if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535 && !ports.includes(port)) {
        ports.push(port)
      }
    }
    for (const port of ports) {
      const candidate = normalizeAddress(`${bare}:${port}`)
      if (!candidate) return ''
      try {
        await helloPeer({ address: candidate, http, timeoutMs: 2000 })
        return candidate
      } catch {
        // 该端口未开同步服务，继续尝试下一个
      }
    }
    return ''
  }
}
