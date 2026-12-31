/* ============================================================
 * bz sync · 设备页
 *
 * 设备列表（平台图标 / 名称 / 平台·在线状态·上次同步）+ 空态添加入口；
 * 测试连接、立即同步、移除均走 host 真实方法；移除走二次确认。
 * ============================================================ */
import {
  button,
  card,
  cardHeader,
  ConfirmDangerModal,
  dot,
  empty,
  h,
  iconEl,
  row,
  stack,
  type DotTone,
} from '../kit'
import type { PageCtx, PageHandle } from '../contract'
import { diagnosisText, formatRelative, platformLabel } from '../common'
import { peerConnectionState, type Diagnosis } from '../../core/diagnosis'
import type { PeerConfig } from '../../core/types'
import { AddDeviceModal } from '../modals/add-device'

export function mountDevicesPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx

  const testing = new Set<string>()
  const results = new Map<string, Diagnosis>()
  let timer: number | null = null
  let unsubscribe: (() => void) | null = null

  const refresh = (): void => render()

  const openAddDevice = (): void => {
    ctx.openModal(new AddDeviceModal(ctx, { onPaired: refresh }))
  }

  const confirmRemove = (peer: PeerConfig): void => {
    new ConfirmDangerModal(ctx.app, {
      heading: t('confirm.dangerTitle'),
      description: t('confirm.removePeer', { name: peer.name }),
      confirmLabel: t('action.remove'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => {
        void host
          .removePeer(peer.id)
          .then(() => {
            results.delete(peer.id)
            refresh()
          })
          .catch(() => undefined)
      },
    }).open()
  }

  const testPeer = (peer: PeerConfig): void => {
    if (testing.has(peer.id)) return
    testing.add(peer.id)
    render()
    void host
      .testPeer(peer.id)
      .then((result) => {
        results.set(peer.id, result)
      })
      .catch(() => {
        /* 宿主已提示失败，界面保留上次持久化记录 */
      })
      .finally(() => {
        testing.delete(peer.id)
        render()
      })
  }

  const peerRow = (peer: PeerConfig): HTMLElement => {
    const status = host.engine.status().peers.find((entry) => entry.peer.id === peer.id)
    const syncing = Boolean(status?.syncing)
    const state = peerConnectionState(peer, syncing)
    const tone: DotTone =
      state === 'ok' ? 'ok' : state === 'failed' ? 'danger' : state === 'syncing' ? 'warn' : 'idle'
    const stateText =
      state === 'ok'
        ? t('devices.online')
        : state === 'failed'
          ? t('devices.offline')
          : state === 'syncing'
            ? t('state.syncing')
            : t('devices.never')

    const lastSync = peer.lastSuccessAt
      ? t('devices.lastSync', { t: formatRelative(peer.lastSuccessAt, t) })
      : t('devices.never')

    const meta = h('div', { cls: 'bz-sync-row-meta' }, [
      h('span', { text: platformLabel(t, peer.platform) }),
      h('span', { cls: 'bz-sync-device-sep', text: '·' }),
      dot(tone),
      h('span', { cls: 'bz-sync-device-state', text: stateText }),
      h('span', { cls: 'bz-sync-device-sep', text: '·' }),
      h('span', { text: lastSync }),
    ])

    const children: HTMLElement[] = [meta]
    const shown = results.get(peer.id)
    if (shown) {
      children.push(
        h('div', {
          cls: ['bz-sync-row-meta', shown.ok ? 'bz-sync-device-ok' : 'bz-sync-device-fail'],
          text: shown.ok
            ? t('center.testOk', {
                name: shown.deviceName ?? peer.name,
                platform: platformLabel(t, shown.platform),
              })
            : t('center.testFailed', { e: diagnosisText(t, shown.code) }),
        }),
      )
    }

    const actions: HTMLElement[] = [
      button('ghost', {
        label: testing.has(peer.id) ? t('center.testing') : t('action.test'),
        disabled: testing.has(peer.id),
        onClick: () => testPeer(peer),
      }),
    ]
    if (peer.hasServer) {
      actions.push(
        button('ghost', {
          label: t('action.syncNow'),
          disabled: syncing,
          onClick: () => void host.syncPeer(peer.id),
        }),
      )
    }
    actions.push(
      button('danger', { label: t('action.remove'), onClick: () => confirmRemove(peer) }),
    )

    return row({
      leading: iconEl(peer.platform === 'mobile' ? 'smartphone' : 'monitor', 'bz-sync-device-icon'),
      title: peer.name,
      children,
      actions,
    })
  }

  const render = (): void => {
    root.replaceChildren()
    const peers = host.settings.peers

    if (peers.length === 0) {
      root.append(
        card({
          children: [
            empty({
              icon: 'users',
              title: t('devices.empty'),
              actions: [
                button('primary', { icon: 'plus', label: t('action.addDevice'), onClick: openAddDevice }),
              ],
            }),
          ],
        }),
      )
      return
    }

    root.append(
      card({
        children: [
          cardHeader(t('devices.title'), [
            button('primary', { icon: 'plus', label: t('action.addDevice'), onClick: openAddDevice }),
          ]),
          stack(peers.map(peerRow)),
        ],
      }),
    )
  }

  render()
  timer = window.setInterval(refresh, 1500)
  unsubscribe = host.subscribePeersChanged?.(refresh) ?? null

  return {
    destroy(): void {
      if (timer !== null) window.clearInterval(timer)
      timer = null
      unsubscribe?.()
      unsubscribe = null
      root.replaceChildren()
    },
    refresh,
  }
}
