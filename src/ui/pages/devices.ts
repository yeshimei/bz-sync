/* ============================================================
 * 「设备」页（src/ui/pages/devices.ts）
 *
 * 1:1 对应冻结原型 pageDevices：
 * - 按钮组：添加设备 + 配对码/房间码 + 我的二维码 + 连接 Hub（全部打开真实弹窗）；
 * - 本机配对码横幅：真实 ensurePairCode() + 地址 + 复制 / 刷新；
 * - 已配对设备列表（在线 / 离线状态、地址与最近同步时间；点击进设备详情弹窗，
 *   弹窗内立即同步 / 测试连接 / 移除配对均调用真实 host 方法）；
 * - 直连存储空间成员卡（真实 engine.status().storages[].devices）+ 说明。
 * ============================================================ */

import { BzsModal, ConfirmDangerModal, h } from '../kit'
import type { PeerConfig, StorageDeviceStatus } from '../../core/types'
import type { PageCtx, PageHandle } from '../contract'
import { formatRelative } from '../common'
import { formatPairLanCode } from '../../core/pair-crypto'
import { isClientOnlyPeer } from '../../core/peer-address'
import { vBanner, vBtn, vBtnRow, vCard, vEmptyCompact, vListRow, vNote } from '../v2-widgets'
import { AddDeviceModal } from '../modals/add-device'
import { HubModal } from '../modals/hub'
import { isPeerOnline } from './overview'
import { mountWideDevicesPage } from './devices-wide'

export class DeviceDetailModal extends BzsModal {  private readonly ctx: PageCtx
  private readonly peer: PeerConfig
  private busyText = ''
  private resultText = ''

  constructor(ctx: PageCtx, peer: PeerConfig) {
    super(ctx.app, {
      heading: ctx.t('ui2.deviceDetailTitle'),
      size: 'sm',
      className: 'bz-sync-v2-modal bz-sync-devdetail-modal',
    })
    this.ctx = ctx
    this.peer = peer
  }

  protected override fillBody(): void {
    const { t } = this.ctx
    const p = this.peer
    this.bodyEl.append(
      vBanner({
        icon: p.platform === 'mobile' ? 'smartphone' : 'monitor',
        title: p.name,
        sub: `${p.address}${p.id ? ` · ${p.id.slice(0, 8)}` : ''}`,
      }),
      h('div', {
        cls: 'bz-sync-devdetail-kv',
        children: [
          h('div', { text: t('ui2.lastSeenAt', { time: p.lastSuccessAt ? formatRelative(p.lastSuccessAt, t) : t('ui2.neverSync') }) }),
          ...(p.platform ? [h('div', { text: p.platform === 'mobile' ? 'Mobile' : 'Desktop' })] : []),
          ...(isClientOnlyPeer(p) ? [h('div', { cls: 'bz-sync-devdetail-result', text: t('ui2.clientPeerHint') })] : []),
          ...(this.resultText ? [h('div', { cls: 'bz-sync-devdetail-result', text: this.resultText })] : []),
        ],
      }),
    )
  }

  override onOpen(): void {
    super.onOpen()
    this.renderActions()
  }

  private renderActions(): void {
    const { host, t } = this.ctx
    const p = this.peer
    const clientOnly = isClientOnlyPeer(p)
    this.setFooter([
      ...(clientOnly
        ? []
        : [
            vBtn(this.busyText || t('ui2.testThis'), {
              kind: 'ghost',
              onClick: () => {
                if (this.busyText) return
                this.busyText = t('ui2.checkingConn')
                this.renderActions()
                void host.testPeer(p.id).then((d) => {
                  this.busyText = ''
                  this.resultText = d.ok ? t('ui2.testOkInline', { name: p.name }) : t('ui2.testFailInline', { name: p.name, msg: String(d.code) })
                  this.bodyEl.replaceChildren()
                  this.fillBody()
                  this.renderActions()
                })
              },
            }),
            vBtn(t('ui2.syncThis'), {
              kind: 'pri',
              onClick: () => {
                void host.syncPeer(p.id).then(() => {
                  this.close()
                })
              },
            }),
          ]),
      vBtn(t('ui2.removeThis'), {
        kind: 'danger',
        onClick: () => {
          this.close()
          new ConfirmDangerModal(this.ctx.app, {
            heading: t('ui2.removeThis'),
            description: `${p.name} · ${p.address || ''}`,
            confirmLabel: t('action.remove'),
            cancelLabel: t('action.cancel'),
            onConfirm: () => {
              void host.removePeer(p.id).then(() => host.toast(`${t('action.remove')}: ${p.name}`))
            },
          }).open()
        },
      }),
    ])
  }
}

function host0OpenHub(ctx: PageCtx): boolean {
  if (!ctx.host.openHubModal) return false
  ctx.host.openHubModal()
  return true
}

export function mountDevicesPage(ctx: PageCtx, root: HTMLElement, options?: { selectedPeerId?: string | null; onSelectedPeerChange?: (id: string) => void }): PageHandle {
  if (ctx.wide) {
    let wideRef: PageHandle | undefined
    const wideHandle = mountWideDevicesPage(ctx, root, options, {
      openAdd: (tab) => ctx.openModal(new AddDeviceModal(ctx, { initialTab: tab, onPaired: () => wideRef?.refresh?.() })),
      openHub: () => {
        if (host0OpenHub(ctx)) return
        new HubModal(ctx.host, () => wideRef?.refresh?.()).open()
      },
      openDetailModal: (p) => ctx.openModal(new DeviceDetailModal(ctx, p)),
    })
    wideRef = wideHandle
    return wideHandle
  }
  const { host, t } = ctx
  let alive = true
  let codeInfo = host.ensurePairCode()

  const refreshAll = (): void => {
    if (alive) render()
  }

  const unsub = host.subscribePeersChanged?.(() => refreshAll())

  const openAdd = (initialTab: 'nearby' | 'code' | 'p2p' | 'hub' = 'nearby'): void => {
    ctx.openModal(new AddDeviceModal(ctx, { initialTab, onPaired: refreshAll }))
  }

  const render = (): void => {
    if (!alive) return
    const peers = host.settings.peers ?? []
    const eng = host.engine.status()

    const memberMap = new Map<string, StorageDeviceStatus & { storageName: string }>()
    for (const st of eng.storages ?? []) {
      for (const dev of st.devices ?? []) {
        const key = dev.deviceId || dev.deviceName
        if (!memberMap.has(key)) memberMap.set(key, { ...dev, storageName: st.storage.name || st.storage.endpoint })
      }
    }
    const members = [...memberMap.values()]

    const btnsTop = vBtnRow([
      vBtn(t('action.addDevice'), { kind: 'pri', icon: 'plus', grow: true, onClick: () => openAdd('nearby') }),
      vBtn(t('ui2.scanPair'), { kind: 'default', icon: 'qr-code', onClick: () => openAdd('code') }),
    ])
    const btnsBottom = vBtnRow([
      vBtn(t('ui2.qrCodeShort'), { kind: 'ghost', icon: 'qr-code', grow: true, onClick: () => host.showPairQr() }),
      vBtn(t('ui2.connectHub'), { kind: 'ghost', icon: 'server', onClick: () => { new HubModal(host, refreshAll).open() } }),
    ])

    const pairCodeText = formatPairLanCode(codeInfo.code)
    const addrText = host.addresses().slice(0, 2).join(' / ')
    const bannerCard = vBanner({
      dot: 'ok',
      title: t('ui2.pairCodeTitle', { code: pairCodeText }),
      sub: addrText ? `${addrText} · ${t('ui2.valid10m')}` : t('ui2.valid10m'),
      right: vBtn(t('ui2.refreshCode'), {
        kind: 'ghost',
        sm: true,
        icon: 'refresh-cw',
        onClick: () => {
          codeInfo = host.refreshPairCode()
          render()
        },
      }),
    })

    const peerRows: HTMLElement[] = peers.length
      ? peers.map((p) => {
          const online = isPeerOnline(p)
          const meta = p.lastSuccessAt ? t('ui2.deviceSubLan', { addr: p.address || p.id.slice(0, 8) }) : `${p.address} · ${t('ui2.neverSync')}`
          return vListRow({
            icon: p.platform === 'mobile' ? 'smartphone' : 'monitor',
            iconMuted: !online,
            title: p.name,
            meta,
            badge: online ? t('ui2.online') : t('ui2.offlineShort'),
            tone: online ? 'ok' : 'base',
            onClick: () => ctx.openModal(new DeviceDetailModal(ctx, p)),
          })
        })
      : [vEmptyCompact('laptop', t('ui2.noDevices'), t('ui2.noDevicesSub'))]

    const memberRows: HTMLElement[] = members.length
      ? members.map((m) => {
          const name = m.deviceName || m.deviceId.slice(0, 8)
          return vListRow({
            icon: 'hard-drive',
            title: m.isSelf ? `${name}（${t('settings.local')}）` : name,
            meta: `${m.storageName} · ${t('ui2.revLabel', { n: m.rev })}`,
            badge: t('ui2.revLabel', { n: m.rev }),
            tone: 'base',
            chev: false,
          })
        })
      : [vEmptyCompact('hard-drive', t('ui2.storageMembers'), t('ui2.storageMembersNote'))]

    root.replaceChildren(
      h('div', {
        cls: 'bz-sync-vpage bz-sync-v2',
        children: [
          btnsTop,
          btnsBottom,
          bannerCard,
          vCard(t('ui2.pairedDevices', { n: peers.length }), peerRows),
          vCard(t('ui2.storageMembers'), memberRows),
          vNote(t('ui2.networkScopeNote')),
        ],
      }),
    )
  }

  render()

  return {
    destroy(): void {
      alive = false
      if (unsub) unsub()
    },
    refresh: render,
  }
}
