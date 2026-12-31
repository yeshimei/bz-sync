/* ============================================================
 * bz sync · 添加设备弹窗
 *
 * 三种配对方式分段切换：附近发现 / 配对码+本机二维码 / P2P 房间码。
 * 行为接 host 真实方法；地址+六位码配对走旧 PairModal 同一调用顺序
 * （hello → WS 配对，失败回落 HTTP → addPeer）。
 * ============================================================ */
import { helloPeer, pairWithPeer, SyncHttpError } from '../../platform/client'
import { pairWithPeerWs } from '../../platform/ws-client'
import { classifyFailure, normalizeAddress } from '../../core/diagnosis'
import { DEFAULT_PORT } from '../../core/settings'
import type { HttpFn } from '../../platform/client'
import { isPrivateLanIPv4, hostOfAddress } from '../../platform/lan-address'
import { hubErrorI18nKey } from '../../platform/hub-client'
import type { PeerConfig } from '../../core/types'
import type { DiscoveredPeer } from '../../platform/discovery'
import type { PageCtx } from '../contract'
import { diagnosisText, formatLanAddress, platformLabel } from '../common'
import { LanPairModal } from '../lan-pair'
import { QrScanModal } from './qr-scan'
import {
  BzsModal,
  button,
  clear,
  empty,
  field,
  h,
  iconEl,
  row,
  segmentedTabs,
  stack,
} from '../kit'

type TabId = 'nearby' | 'code' | 'p2p' | 'hub'

export interface AddDeviceOptions {
  /** 配对成功后回调（来源页据此刷新设备列表）。 */
  onPaired?: () => void
  /** 初始打开的子页（默认 nearby；code=配对码、p2p=房间码、hub=Hub 邀请）。 */
  initialTab?: 'nearby' | 'code' | 'p2p' | 'hub'
}

type StatusKind = 'error' | 'ok' | 'muted'

export class AddDeviceModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly opts: AddDeviceOptions
  private tab: TabId = 'nearby'
  private address = ''
  private pairCode = ''
  private p2pCode = ''
  private busy = false
  private status: { kind: StatusKind; text: string } | null = null
  private timer: number | null = null
  private lastP2pState = ''
  private lastNearbySignature = ''
  private lastDiscoveryKickAt = 0

  constructor(ctx: PageCtx, options: AddDeviceOptions = {}) {
    super(ctx.app, { heading: ctx.t('addDevice.title'), size: 'md', fullMobile: true, className: 'bz-sync-v2-modal bz-sync-v2-form-modal bz-sync-adddevice-modal' })
    this.ctx = ctx
    this.opts = options
    this.tab = options.initialTab ?? 'nearby'
  }

  override onOpen(): void {
    super.onOpen()
    this.render()
    if (this.tab === 'nearby') this.triggerDiscovery()
    this.timer = window.setInterval(() => this.refreshState(), 1000)
  }

  override onClose(): void {
    if (this.timer !== null) window.clearInterval(this.timer)
    this.timer = null
    super.onClose()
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

  /** 定时刷新 P2P 状态与附近设备列表；状态变化才重绘，避免打断输入。 */
  private refreshState(): void {
    if (this.tab === 'p2p') {
      const snapshot = JSON.stringify(this.ctx.host.p2pState())
      if (snapshot !== this.lastP2pState) {
        this.lastP2pState = snapshot
        this.render()
      }
      return
    }
    if (this.tab !== 'nearby') return
    const signature = this.nearbySignature()
    if (signature !== this.lastNearbySignature) {
      this.lastNearbySignature = signature
      this.render()
    }
    // 停留在附近页时每 12 秒补扫一轮，电脑中途开机或首轮超时时也能自动出现
    if (!this.busy && Date.now() - this.lastDiscoveryKickAt >= 12000) this.triggerDiscovery()
  }

  private render(): void {
    clear(this.bodyEl)
    const t = this.ctx.t

    this.bodyEl.append(
      segmentedTabs({
        active: this.tab,
        options: [
          { id: 'nearby', label: t('addDevice.nearby') },
          { id: 'code', label: t('addDevice.code') },
          { id: 'p2p', label: t('addDevice.p2p') },
          { id: 'hub', label: t('hub.addDeviceTab') },
        ],
        onChange: (id) => {
          this.tab = id as TabId
          this.render()
        },
      }),
    )

    if (this.tab === 'nearby') this.renderNearby()
    else if (this.tab === 'code') this.renderCode()
    else if (this.tab === 'hub') this.renderHub()
    else this.renderP2P()

    if (this.status) {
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

    this.renderFooter()
    if (this.tab === 'nearby') this.lastNearbySignature = this.nearbySignature()
  }


  private hubInviteText = ''

  private renderHub(): void {
    const { t } = this.ctx
    this.bodyEl.append(
      h('div', { cls: 'bz-sync-row-meta', text: t('hub.addDevice.desc') }),
      field({
        label: t('hub.invite.linkLabel'),
        value: this.hubInviteText,
        placeholder: t('hub.join.placeholder'),
        mono: true,
        onChange: (v) => (this.hubInviteText = v),
      }).root,
      button('primary', {
        label: this.busy ? t('hub.action.joining') : t('hub.action.join'),
        disabled: this.busy,
        onClick: () => void this.joinHub(),
      }),
    )
  }

  private async joinHub(): Promise<void> {
    const { host, t } = this.ctx
    if (!host.joinHubInvite) return
    this.busy = true
    this.status = { kind: 'muted', text: t('hub.action.joining') }
    this.render()
    try {
      const res = await host.joinHubInvite(this.hubInviteText)
      if (res.ok) {
        host.notify(t('hub.join.success'))
        this.close()
        try {
          this.opts.onPaired?.()
        } catch {
          /* ignore refresh errors */
        }
      } else {
        this.status = { kind: 'error', text: t(hubErrorI18nKey(res.code ?? 'invite-invalid')) }
      }
    } finally {
      this.busy = false
      this.render()
    }
  }

  private renderNearby(): void {
    const { t } = this.ctx
    const nearby = this.nearbyCandidates()

    if (nearby.length === 0) {
      this.bodyEl.append(
        empty({
          icon: 'monitor',
          title: t('addDevice.nearbyEmpty'),
          actions: [
            button('primary', {
              label: t('settings.server.refresh'),
              onClick: () => this.triggerDiscovery(),
            }),
            button('plain', {
              label: t('addDevice.code'),
              onClick: () => {
                this.tab = 'code'
                this.render()
              },
            }),
          ],
        }),
      )
      this.bodyEl.append(h('div', { cls: 'bz-sync-row-meta bz-sync-note-line', text: t('addDevice.nearbyHint') }))
      return
    }

    this.bodyEl.append(
      stack(
        nearby.map((found) =>
          row({
            leading: iconEl(found.platform === 'mobile' ? 'smartphone' : 'monitor'),
            title: found.deviceName,
            meta: `${found.address} · ${platformLabel(t, found.platform)}`,
            actions: [
              button('ghost', {
                label: t('action.pair'),
                onClick: () => {
                  new LanPairModal(this.ctx.host, found, () => this.opts.onPaired?.()).open()
                },
              }),
            ],
          }),
        ),
      ),
    )
  }

  private renderCode(): void {
    const { host, t } = this.ctx

    if (host.server) {
      const info = host.ensurePairCode()
      const usable = host.addressViews().filter((view) => view.usable)
      const port = host.server.port ?? host.settings.port
      this.bodyEl.append(
        h('div', {
          cls: 'bz-sync-pair-code-box',
          children: [
            h('div', { cls: 'bz-sync-row-meta', text: t('pair.localTitle') }),
            h('div', {
              cls: 'bz-sync-code-row',
              children: [
                h('div', { cls: 'bz-sync-code', text: info.code }),
                button('ghost', {
                  label: t('settings.server.refresh'),
                  onClick: () => {
                    host.refreshPairCode()
                    this.render()
                  },
                }),
                button('plain', { label: t('pair.qrButton'), onClick: () => host.showPairQr() }),
              ],
            }),
            h('div', {
              cls: 'bz-sync-row-meta bz-sync-pair-addresses',
              text: usable.length > 0 ? usable.map((view) => formatLanAddress(view, port)).join('  ·  ') : t('settings.server.noAddresses'),
            }),
          ],
        }),
      )
    } else {
      this.bodyEl.append(
        h('div', { cls: 'bz-sync-row-meta bz-sync-note-line', text: t('pair.qrClientHint') }),
        button('primary', {
          cls: 'bz-sync-qrscan-open-btn',
          icon: 'qr-code',
          label: t('pair.qrTitle'),
          onClick: () => this.openQrScan(),
        }),
      )
    }

    this.bodyEl.append(
      field({
        label: t('addDevice.address'),
        mono: true,
        placeholder: '192.168.1.5:8747',
        value: this.address,
        onChange: (value) => {
          this.address = value
        },
        onEnter: () => void this.connectByAddress(),
      }).root,
      field({
        label: t('addDevice.pairCode'),
        mono: true,
        placeholder: t('addDevice.codeHint'),
        value: this.pairCode,
        onChange: (value) => {
          this.pairCode = value.replace(/\D/g, '').slice(0, 6)
        },
        onEnter: () => void this.connectByAddress(),
      }).root,
    )
  }

  private renderP2P(): void {
    const { host, t } = this.ctx
    const state = host.p2pState()
    this.lastP2pState = JSON.stringify(state)

    if (state.role) {
      this.bodyEl.append(
        h('div', {
          cls: 'bz-sync-p2p-status',
          children: [
            h('div', {
              cls: state.connected ? 'bz-sync-status-ok' : 'bz-sync-row-meta',
              text: `${t('p2p.status')} · ${state.connected ? t('p2p.connected') : t('p2p.waiting')}`,
            }),
            state.role === 'host' && state.code
              ? h('div', { cls: 'bz-sync-code-row', children: [h('div', { cls: 'bz-sync-code', text: state.code })] })
              : undefined,
            state.error ? h('div', { cls: 'bz-sync-status-error', text: state.error }) : undefined,
            button('ghost', { label: t('p2p.stop'), onClick: () => host.stopP2P() }),
          ],
        }),
      )
      return
    }

    this.bodyEl.append(
      h('div', {
        cls: 'bz-sync-p2p-host',
        children: [
          h('div', { cls: 'bz-sync-row-title', text: t('p2p.host') }),
          h('div', { cls: 'bz-sync-row-meta', text: t('p2p.hostDesc') }),
          button('primary', {
            label: t('p2p.startHost'),
            disabled: this.busy,
            onClick: () => void this.startHost(),
          }),
        ],
      }),
      field({
        label: t('addDevice.p2pCode'),
        mono: true,
        placeholder: '000000',
        value: this.p2pCode,
        onChange: (value) => {
          this.p2pCode = value.replace(/\D/g, '').slice(0, 6)
        },
        onEnter: () => void this.joinP2P(),
      }).root,
    )
  }

  private renderFooter(): void {
    const t = this.ctx.t
    const cancel = button('ghost', { label: t('action.cancel'), onClick: () => this.close() })

    if (this.tab === 'nearby') {
      this.setFooter([cancel])
      return
    }

    if (this.tab === 'code') {
      this.setFooter([
        cancel,
        button('primary', {
          label: t('action.connect'),
          disabled: this.busy,
          onClick: () => void this.connectByAddress(),
        }),
      ])
      return
    }

    const state = this.ctx.host.p2pState()
    this.setFooter([
      cancel,
      button('primary', {
        label: t('p2p.join'),
        disabled: this.busy || state.role !== null,
        onClick: () => void this.joinP2P(),
      }),
    ])
  }

  private async startHost(): Promise<void> {
    if (this.busy) return
    this.busy = true
    this.render()
    try {
      await this.ctx.host.startP2PHost()
    } catch (error) {
      this.status = { kind: 'error', text: this.ctx.t('p2p.failed', { e: String(error) }) }
    } finally {
      this.busy = false
      this.render()
    }
  }

  private async joinP2P(): Promise<void> {
    if (this.busy) return
    if (!/^\d{6}$/.test(this.p2pCode)) {
      this.status = { kind: 'error', text: this.ctx.t('p2p.needCode') }
      this.render()
      return
    }
    this.busy = true
    this.status = { kind: 'muted', text: this.ctx.t('addDevice.connecting') }
    this.render()
    try {
      await this.ctx.host.joinP2P(this.p2pCode)
    } catch (error) {
      this.status = { kind: 'error', text: this.ctx.t('p2p.failed', { e: String(error) }) }
    } finally {
      this.busy = false
      this.render()
    }
  }

  /** 地址 + 六位码配对：hello 核对身份 → WS 配对，网络回落 HTTP；成功落 peer。 */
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
      this.close()
      try {
        this.opts.onPaired?.()
      } catch {
        /* 刷新失败不影响已成功的配对 */
      }
    } catch (error) {
      this.status = { kind: 'error', text: diagnosisText(t, classifyFailure(error)) }
    } finally {
      this.busy = false
      this.render()
    }
  }

  private openQrScan(): void {
    new QrScanModal(this.ctx.host, {
      onPaired: () => {
        this.close()
        this.opts.onPaired?.()
      },
    }).open()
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
