/* ============================================================
 * 设备页·桌面宽主从布局（src/ui/pages/devices-wide.ts）
 * - 顶部标题 + 4 枚同级按钮：添加设备（pri）+ 配对码/我的二维码/连接 Hub（3 枚描边 default）；
 * - 左栏：配对码卡 + 已配对设备主从列表（含本机项）+ 空间成员；
 * - 右栏：选中设备概览与内联操作（同步/测试连接/详情弹窗/移除）、信息 KV、真实开关与最近记录。
 * ============================================================ */

import { ConfirmDangerModal, h } from '../kit'
import type { LedgerEntry, PeerConfig, StorageDeviceStatus } from '../../core/types'
import type { PageCtx, PageHandle } from '../contract'
import { formatDateTime, formatRelative } from '../common'
import { formatPairLanCode } from '../../core/pair-crypto'
import { isClientOnlyPeer } from '../../core/peer-address'
import { vBtn, vEmptyCompact, vPill, vSetRow, vSwitch } from '../v2-widgets'
import { dcard, dkv, dpageHead, drow } from '../desktop-kit'
import { isPeerOnline } from './overview'

export interface WideDevicesCallbacks {
  openAdd: (tab: 'nearby' | 'code' | 'p2p' | 'hub') => void
  openHub: () => void
  openDetailModal: (p: PeerConfig) => void
}

function failureCodeLabel(code: string, t: (k: string) => string): string {
  if (code === 'unreachable') return t('ui2.failUnreachable')
  if (code === 'timeout') return t('ui2.failTimeout')
  if (code === 'auth' || code === 'auth-failed') return t('ui2.authFailedShort')
  return t('ui2.connErrShort')
}

export function mountWideDevicesPage(
  ctx: PageCtx,
  root: HTMLElement,
  options: { selectedPeerId?: string | null; onSelectedPeerChange?: (id: string) => void } | undefined,
  cb: WideDevicesCallbacks,
): PageHandle {
  const { host, t } = ctx
  let alive = true
  const peers0 = host.settings.peers ?? []
  let selectedKey = options?.selectedPeerId || peers0[0]?.id || 'self'
  let codeInfo = host.ensurePairCode()
  let ledger: LedgerEntry[] = []
  const testResults = new Map<string, string>()
  let actionNote = ''

  const loadLedger = (): void => {
    void host.engine
      .ledgerTail(60)
      .then((list) => {
        if (!alive) return
        ledger = list
        render()
      })
      .catch(() => undefined)
  }

  const selectKey = (key: string): void => {
    selectedKey = key
    options?.onSelectedPeerChange?.(key === 'self' ? '' : key)
    actionNote = ''
    render()
  }

  const render = (): void => {
    if (!alive) return
    const s = host.settings
    const peers = s.peers ?? []
    const eng = host.engine.status()
    const onlineCount = peers.filter((p) => isPeerOnline(p)).length

    const memberMap = new Map<string, StorageDeviceStatus & { storageName: string }>()
    for (const st of eng.storages ?? []) {
      for (const dev of st.devices ?? []) {
        const k = dev.deviceId || dev.deviceName
        if (!memberMap.has(k)) memberMap.set(k, { ...dev, storageName: st.storage.name || st.storage.endpoint })
      }
    }
    const members = [...memberMap.values()]

    if (!peers.some((p) => p.id === selectedKey) && selectedKey !== 'self') {
      selectedKey = peers[0]?.id || 'self'
    }

    // 顶部 4 键（1 pri + 3 描边 default，无 grow 拉伸）
    const acts = [
      vBtn(t('action.addDevice'), { kind: 'pri', icon: 'plus', onClick: () => cb.openAdd('nearby') }),
      vBtn(t('ui2.scanPair'), { kind: 'default', icon: 'qr-code', onClick: () => cb.openAdd('code') }),
      vBtn(t('ui2.qrCodeShort'), { kind: 'default', icon: 'qr-code', onClick: () => host.showPairQr() }),
      vBtn(t('ui2.connectHub'), { kind: 'default', icon: 'server', onClick: () => cb.openHub() }),
    ]
    const head = dpageHead(
      t('ui2.ddevicesTitle'),
      t('ui2.ddevicesSub', { n: peers.length + 1, online: onlineCount + 1, members: members.length }),
      acts,
    )

    // 左栏：配对码卡
    const pairCard = dcard(t('ui2.pairCodeTitle', { code: formatPairLanCode(codeInfo.code) }), [
      h('div', {
        cls: 'bz-sync-dpair-meta',
        text: `${host.addresses().slice(0, 2).join(' / ') || 'LAN'} · ${t('ui2.valid10m')}`,
      }),
      h('div', {
        cls: 'bz-sync-vmargin-top10 bz-sync-vbtnrow',
        children: [
          vBtn(t('ui2.refreshCode'), {
            kind: 'default', sm: true, icon: 'refresh-cw',
            onClick: () => {
              codeInfo = host.refreshPairCode()
              render()
            },
          }),
          vBtn(t('ui2.copyBtn'), {
            kind: 'default', sm: true, icon: 'copy',
            onClick: () => {
              try { void navigator.clipboard?.writeText(host.pairLink()) } catch { /* 剪贴板不可用时 toast 仍给链接 */ }
              host.toast(host.pairLink())
            },
          }),
        ],
      }),
    ], { icon: 'key-round' })

    // 已配对设备列表（本机 data-self 项 + peer data-pid 项）
    const listItems: HTMLElement[] = [
      h('button', {
        cls: ['bz-sync-selrow', selectedKey === 'self' ? 'bz-sync-dsel' : ''].filter(Boolean),
        attr: { type: 'button', 'data-self': '1' },
        events: { click: () => selectKey('self') },
        children: [
          h('span', { cls: 'bz-sync-drow-main', children: [
            h('span', { cls: 'bz-sync-drow-title', text: `${t('ui2.dthisDevice')} · ${s.deviceName || ''}` }),
            h('span', { cls: 'bz-sync-drow-meta', text: host.addresses().slice(0, 2).join(' / ') || t('ui2.dlanRowLabel') }),
          ] }),
          vPill(t('ui2.online'), 'ok'),
        ],
      }),
    ]
    for (const p of peers) {
      const online = isPeerOnline(p)
      listItems.push(
        drow({
          icon: p.platform === 'mobile' ? 'smartphone' : 'monitor',
          iconMuted: !online,
          title: p.name,
          meta: `${p.address || (isClientOnlyPeer(p) ? t('ui2.clientPeerHint') : '')} · ${p.lastSuccessAt ? formatRelative(p.lastSuccessAt, t) : t('ui2.neverSync')}`,
          badge: online ? t('ui2.online') : t('ui2.offlineShort'),
          tone: online ? 'ok' : 'base',
          selected: selectedKey === p.id,
          extraAttr: { 'data-pid': p.id },
          onClick: () => selectKey(p.id),
        }),
      )
    }
    const deviceListCard = dcard(t('ui2.ddeviceListTitle', { n: peers.length }), listItems, { icon: 'monitor', pad: false })

    const memberItems: HTMLElement[] = members.length
      ? members.slice(0, 8).map((m) => {
          const name = m.deviceName || m.deviceId.slice(0, 8)
          return h('div', {
            cls: 'bz-sync-dmemberrow',
            children: [
              h('span', { cls: 'bz-sync-dmember-name', text: `${name}${m.isSelf ? `（${t('settings.local')}）` : ''}` }),
              h('span', { cls: 'bz-sync-dmember-meta', text: `${m.storageName} · ${t('ui2.revLabel', { n: m.rev })}` }),
            ],
          })
        })
      : [h('div', { cls: 'bz-sync-dmember-empty', text: t('ui2.storageMembersNote') })]
    const membersCard = dcard(t('ui2.storageMembers'), memberItems, { icon: 'hard-drive', pad: false })

    const left = h('div', { cls: 'bz-sync-dmd-left', children: [pairCard, deviceListCard, membersCard] })

    // 右栏详情
    const rightChildren: HTMLElement[] = []
    const resultBox = h('div', { cls: 'bz-sync-devtest-result' })

    if (selectedKey === 'self') {
      const selfRows: HTMLElement[] = [
        dkv([
          { k: t('ui2.daddrLabel'), v: host.addresses().join(' / ') || '—', mono: true },
          { k: t('ui2.dplatformLabel'), v: host.isMobile ? t('ui2.platformMobile') : t('ui2.platformDesktop') },
          { k: t('ui2.dlanRowLabel'), v: host.server ? `:${host.server.port}` : '—', mono: true },
          { k: t('ui2.dstatusLabel'), v: t('ui2.online') },
        ]),
        h('div', {
          cls: 'bz-sync-vmargin-top10 bz-sync-vbtnrow',
          children: [
            vBtn(t('ui2.dcopyFingerprint'), {
              kind: 'default', sm: true, icon: 'copy',
              onClick: () => {
                const id = codeInfo.code
                try { void navigator.clipboard?.writeText(id) } catch { /* ignore */ }
                host.toast(t('ui2.dfingerprintCopied'))
              },
            }),
          ],
        }),
      ]
      rightChildren.push(
        h('section', {
          cls: 'bz-sync-dcard bz-sync-dpeerhero',
          children: [
            h('div', {
              cls: 'bz-sync-dcard-b bz-sync-dcard-pad',
              children: [
                h('div', { cls: 'bz-sync-dpeerhero-top', children: [
                  h('div', { cls: 'bz-sync-dpeerhero-name', text: `${t('ui2.dthisDevice')} · ${s.deviceName || ''}` }),
                  vPill(t('ui2.connectedBadge'), 'ok'),
                ] }),
                ...selfRows,
              ],
            }),
          ],
        }),
      )
    } else {
      const p = peers.find((x) => x.id === selectedKey) as PeerConfig
      const online = isPeerOnline(p)
      const isP2p = p.address?.startsWith('p2p:')
      const clientOnly = isClientOnlyPeer(p)
      const syncBtn = vBtn(t('ui2.syncThis'), {
        kind: 'pri', icon: 'refresh-cw',
        onClick: () => {
          syncBtn.disabled = true
          resultBox.textContent = t('ui2.syncing')
          void host.syncPeer(p.id)
            .then(() => {
              resultBox.textContent = `${t('ui2.lbDone')} · ${p.name}`
              loadLedger()
            })
            .catch(() => { resultBox.textContent = t('ui2.lbFail') })
            .finally(() => { syncBtn.disabled = false })
        },
      })
      const testBtn = vBtn(t('ui2.testThis'), {
        kind: 'default', icon: 'zap',
        onClick: () => {
          testBtn.disabled = true
          resultBox.textContent = t('ui2.checkingConn')
          void host.testPeer(p.id)
            .then((d) => {
              const txt = d.ok ? t('ui2.testOkInline', { name: p.name }) : t('ui2.testFailInline', { name: p.name, msg: String(d.code) })
              testResults.set(p.id, txt)
              resultBox.textContent = txt
            })
            .catch(() => { resultBox.textContent = t('ui2.lbFail') })
            .finally(() => { testBtn.disabled = false })
        },
      })
      const removeBtn = vBtn(t('ui2.removeThis'), {
        kind: 'danger-line', icon: 'trash-2',
        onClick: () => {
          new ConfirmDangerModal(ctx.app, {
            heading: t('ui2.removeThis'),
            description: `${p.name} · ${p.address || ''}`,
            confirmLabel: t('action.remove'),
            cancelLabel: t('action.cancel'),
            onConfirm: () => {
              void host.removePeer(p.id).then(() => {
                if (selectedKey === p.id) selectedKey = 'self'
                host.toast(`${t('action.remove')}: ${p.name}`)
                render()
              })
            },
          }).open()
        },
      })
      const detailBtn = vBtn(t('ui2.dopenDeviceModal'), { kind: 'default', onClick: () => cb.openDetailModal(p) })
      resultBox.textContent = testResults.get(p.id) || actionNote

      rightChildren.push(
        h('section', {
          cls: 'bz-sync-dcard bz-sync-dpeerhero',
          children: [
            h('div', {
              cls: 'bz-sync-dcard-b bz-sync-dcard-pad',
              children: [
                h('div', {
                  cls: 'bz-sync-dpeerhero-top',
                  children: [
                    h('div', {
                      cls: 'bz-sync-dpeerhero-l',
                      children: [
                        h('div', { cls: 'bz-sync-dpeerhero-name', text: p.name }),
                        h('div', { cls: 'bz-sync-dpeerhero-sub', text: p.address || (clientOnly ? t('ui2.clientPeerHint') : '') }),
                      ],
                    }),
                    h('div', {
                      cls: 'bz-sync-dpeerhero-badges',
                      children: [
                        vPill(online ? t('ui2.online') : t('ui2.offlineShort'), online ? 'ok' : 'base'),
                        vPill(p.platform === 'mobile' ? t('ui2.platformMobile') : t('ui2.platformDesktop'), 'base'),
                        vPill(isP2p ? t('ui2.dp2pDirect') : t('ui2.dlanDirect'), isP2p ? 'accent' : 'base'),
                      ],
                    }),
                  ],
                }),
                h('div', { cls: 'bz-sync-dpeeractions', children: clientOnly ? [detailBtn, removeBtn] : [syncBtn, testBtn, detailBtn, removeBtn] }),
                ...(clientOnly ? [] : [resultBox]),
              ],
            }),
          ],
        }),
        dcard(t('ui2.ddeviceKvCard'), [
          dkv([
            { k: t('ui2.daddrLabel'), v: p.address || '—', mono: true },
            { k: t('ui2.drouteLabel'), v: isP2p ? t('ui2.dp2pDirect') : t('ui2.dlanDirect') },
            { k: t('ui2.dlastSyncLabel'), v: p.lastSuccessAt ? formatDateTime(p.lastSuccessAt) : t('ui2.neverSync') },
            { k: t('ui2.dlastFailLabel'), v: p.lastFailure ? `${failureCodeLabel(p.lastFailure.code, t)} · ${formatDateTime(p.lastFailure.at)}` : t('ui2.dnoneText') },
          ]),
        ], { icon: 'info' }),
        ...(clientOnly ? [] : [dcard(t('ui2.ddeviceSwitchCard'), [
          h('div', {
            cls: 'bz-sync-switch-peer-auto',
            children: [
              vSetRow({
                title: t('ui2.dpeerAutoSync'),
                meta: t('ui2.dpeerAutoSyncSub'),
                control: vSwitch(p.autoSync !== false, t('ui2.dpeerAutoSync'), (next) => {
                  p.autoSync = next
                  void host.saveSettings()
                }),
              }),
            ],
          }),
          vSetRow({
            title: t('ui2.drouteLabel'),
            valueText: isP2p ? t('ui2.dp2pDirect') : t('ui2.dlanDirect'),
            onClick: undefined,
          }),
        ], { icon: 'settings' }) ]),
      )
    }

    const peerLedger = selectedKey === 'self' ? ledger.slice(0, 5) : ledger.filter((e) => e.peerId === selectedKey || (pNameOf(peers, selectedKey) && e.peerName === pNameOf(peers, selectedKey))).slice(0, 5)
    rightChildren.push(
      dcard(t('ui2.drecentPeerLedger'), peerLedger.length
        ? peerLedger.map((e) => h('div', {
            cls: 'bz-sync-dlogmini',
            children: [
              h('span', { cls: 'bz-sync-dlogmini-t bz-sync-mono', text: formatDateTime(e.at) }),
              h('span', { cls: 'bz-sync-dlogmini-p', text: e.path || e.peerName || e.action }),
            ],
          }))
        : [vEmptyCompact('clock', t('ui2.emptyLedgerTitle'), t('ui2.emptyLedgerSub'))],
      { icon: 'history', pad: false }),
    )

    const right = h('div', { cls: 'bz-sync-dmd-right', children: rightChildren })
    root.replaceChildren(h('div', { cls: 'bz-sync-devwide', children: [head, h('div', { cls: 'bz-sync-dmd', children: [left, right] })] }))
  }

  render()
  loadLedger()
  const unsub = host.subscribePeersChanged?.(() => render())

  return {
    destroy(): void {
      alive = false
      if (unsub) unsub()
    },
    refresh: render,
  }
}

function pNameOf(peers: PeerConfig[], id: string): string | undefined {
  return peers.find((p) => p.id === id)?.name
}
