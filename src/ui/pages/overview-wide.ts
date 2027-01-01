/* ============================================================
 * 同步主页·桌面宽仪表盘（src/ui/pages/overview-wide.ts）
 * - 顶部一条整合状态条（唯一一枚「立即同步」主按钮 + 暂停/继续次按钮，无 4 格大数字卡）；
 * - 上排 2 列：存储与远端卡 + 设备在线状态卡；冲突提醒横幅按真实 open 冲突数显示；
 * - 下排 2 列：最近同步动态表格（末行不贴边）+ 通道健康与传输状态卡（底边对齐）。
 * ============================================================ */

import { h } from '../kit'
import { iconEl } from '../kit/buttons'
import type { LedgerEntry } from '../../core/types'
import type { PageCtx } from '../contract'
import { formatBytes, formatDateTime, formatRelative } from '../common'
import { RELEASE_URL } from '../../data/links'
import { vBanner, vBtn, vEmptyCompact, vPill } from '../v2-widgets'
import { dcard, drow } from '../desktop-kit'
import { deriveSyncHealth, hubHostLabel, isPeerOnline, progressWidthClass, storageErrorShortKey } from './overview'

export interface WideOverviewDeps {
  syncingLocal: boolean
  entries: LedgerEntry[]
  ledgerLoaded: boolean
  doSync: () => void
  openStorage: (id?: string) => void
  openSpace: (id: string) => void
  openHub: () => void
  onStateToggled?: () => void
}

const ACT_LABEL: Record<string, string> = {
  'sync-start': 'ledger.syncStart',
  'sync-end': 'ledger.syncEnd',
  pull: 'ledger.pull',
  push: 'ledger.push',
  'delete-local': 'log.action.delete-local',
  'delete-remote': 'log.action.delete-remote',
  'auto-merge': 'log.action.auto-merge',
  conflict: 'ledger.conflict',
  resolve: 'ledger.resolve',
  error: 'ledger.error',
  pair: 'ledger.pair',
  'server-start': 'log.action.server-start',
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function renderWideOverview(ctx: PageCtx, deps: WideOverviewDeps): HTMLElement {
  const { host, t } = ctx
  const s = host.settings
  const eng = host.engine.status()
  const openConflicts = host.engine.listConflicts().filter((c) => (c.status ?? 'open') === 'open')
  const hub = host.hubStatus?.()
  const usage = host.versionUsage()
  const paused = host.isPaused?.() ?? false
  const prog = host.progress?.()
  const stopping = host.isStopping?.() ?? false
  const onlineNet = typeof navigator === 'undefined' || navigator.onLine !== false
  const storageErrors = (eng.storages ?? []).map((st) => st.lastError).filter((x): x is string => Boolean(x))
  const health = deriveSyncHealth({
    syncing: Boolean(deps.syncingLocal || prog || (eng.syncing && !paused)),
    paused,
    onlineNet,
    lastError: eng.lastError,
    storageErrors,
  })
  const kind = health === 'channel-issue' ? 'paused' : health
  const titleText =
    health === 'syncing'
      ? t('ui2.syncing')
      : health === 'paused'
        ? t('ui2.paused')
        : health === 'offline'
          ? t('ui2.offline')
          : health === 'channel-issue'
            ? t('ui2.channelIssueTitle')
            : t('ui2.allSync')
  const peers = s.peers ?? []
  const onlinePeers = peers.filter((p) => isPeerOnline(p)).length
  const progressText =
    prog && prog.total > 0
      ? t('ui2.syncProgress', {
          done: prog.done,
          total: prog.total,
          doneSize: formatBytes(prog.bytesDone ?? 0),
          totalSize: formatBytes(prog.bytesTotal ?? 0),
        })
      : ''
  const subText =
    kind === 'syncing'
      ? stopping
        ? t('ui2.stoppingSub')
        : progressText ||
          (prog && (prog as { currentPath?: string }).currentPath
            ? `${t('ui2.syncBusySub')} · ${(prog as { currentPath?: string }).currentPath}`
            : t('ui2.syncBusySub'))
      : health === 'paused'
        ? t('ui2.syncPausedSub')
        : health === 'offline'
          ? t('ui2.offlineHeroSub')
          : health === 'channel-issue'
            ? t('ui2.channelIssueSub')
            : t('ui2.syncIdleSub', { time: eng.lastSyncAt ? formatRelative(eng.lastSyncAt, t) : t('ui2.neverSync'), n: onlinePeers })
  const pct = prog && prog.total > 0 ? Math.round((prog.done / Math.max(1, prog.total)) * 100) : kind === 'idle' ? 100 : 62

  const root = h('div', { cls: 'bz-sync-ovwide' })

  const update = host.updateState?.()
  if (update?.hasUpdate) {
    root.append(
      vBanner({
        icon: 'download',
        title: t('ui2.updateHintReady', { ver: update.latest || '' }),
        sub: t('ui2.newVersionMeta', { ver: update.latest || '' }),
        right: vBtn(t('update.goDownload'), { kind: 'default', sm: true, onClick: () => host.openLink(RELEASE_URL) }),
      }),
    )
  }

  const togglePauseBtn = vBtn(kind === 'paused' ? t('ui2.resumeSync') : t('ui2.pauseSync'), {
    kind: 'default',
    icon: kind === 'paused' ? 'play' : 'pause',
    onClick: () => {
      if (kind === 'paused') host.resume?.()
      else host.pause?.()
      deps.onStateToggled?.()
    },
  })

  const statusStrip = h('div', {
    cls: ['bz-sync-ostatus', `bz-sync-ostatus-${kind}`],
    children: [
      h('div', { cls: 'bz-sync-ostatus-ico', children: [h('span', { cls: `bz-sync-vdot bz-sync-vdot-${kind === 'idle' ? 'ok' : kind === 'syncing' ? 'accent' : kind === 'paused' ? 'warn' : 'muted'}` })] }),
      h('div', {
        cls: 'bz-sync-ostatus-main',
        children: [
          h('div', { cls: 'bz-sync-ostatus-title', text: titleText }),
          h('div', { cls: 'bz-sync-ostatus-sub', text: subText }),
          ...(kind === 'syncing'
            ? [h('div', { cls: 'bz-sync-vprogress-track bz-sync-ostatus-prog', children: [h('div', { cls: `bz-sync-vprogress ${progressWidthClass(pct)}` })] })]
            : []),
        ],
      }),
      h('div', {
        cls: 'bz-sync-ostatus-chips',
        children: [
          vPill(t('ui2.donlineDevicesSub', { online: onlinePeers, total: peers.length }), onlinePeers === peers.length ? 'ok' : 'base'),
          ...(kind === 'syncing' ? [vPill(`${pct}%`, 'accent')] : []),
          vPill(`${(s.storages?.length ?? 0) + (hub?.configured ? 1 : 0)} · ${t('ui2.statRemotes')}`, 'base'),
        ],
      }),
      h('div', {
        cls: 'bz-sync-ostatus-acts',
        children: [
          kind === 'syncing'
            ? vBtn(stopping ? t('ui2.stoppingSync') : t('ui2.stopSync'), {
                kind: 'default',
                icon: 'square',
                disabled: stopping,
                onClick: () => {
                  host.stopSync?.()
                  deps.onStateToggled?.()
                },
              })
            : vBtn(t('action.syncNow'), { kind: 'pri', icon: 'refresh-cw', onClick: () => deps.doSync() }),
          togglePauseBtn,
        ],
      }),
    ],
  })
  root.append(statusStrip)

  if (openConflicts.length > 0) {
    root.append(
      h('div', {
        cls: 'bz-sync-oconfband',
        children: [
          h('div', {
            cls: 'bz-sync-oconfband-l',
            children: [
              h('span', { cls: 'bz-sync-oconf-ico', text: '!' }),
              h('div', {
                cls: 'bz-sync-oconfband-txt',
                children: [
                  h('div', { cls: 'bz-sync-oconf-title', text: t('ui2.conflictBannerTitle', { n: openConflicts.length }) }),
                  h('div', { cls: 'bz-sync-oconf-sub', text: openConflicts.slice(0, 2).map((c) => c.path || c.label).join(' · ') }),
                ],
              }),
            ],
          }),
          vBtn(t('ui2.dmanageAllConflicts'), { kind: 'default', sm: true, onClick: () => ctx.go('conflicts') }),
        ],
      }),
    )
  }

  // 存储与远端
  const storages = s.storages ?? []
  const storageBody: HTMLElement[] = []
  for (const st of storages) {
    const stStatus = eng.storages?.find((x) => x.storage.id === st.id)
    storageBody.push(
      h('button', {
        cls: 'bz-sync-selrow bz-sync-ostorow',
        attr: { type: 'button', 'data-stid': st.id },
        events: { click: () => deps.openStorage(st.id) },
        children: [
          h('span', { cls: 'bz-sync-drow-ico', children: [iconEl(st.kind === 's3' ? 'hard-drive' : 'cloud')] }),
          h('span', {
            cls: 'bz-sync-drow-main',
            children: [
              h('span', { cls: 'bz-sync-drow-title', text: st.name || st.endpoint }),
              h('span', { cls: 'bz-sync-drow-meta', text: `${st.kind === 's3' ? 'S3' : 'WebDAV'} · ${hostOf(st.endpoint)} · ${st.autoSync ? t('settings.auto') : '—'}` }),
            ],
          }),
          vPill(stStatus?.lastError ? t(storageErrorShortKey(stStatus.lastError)) : t('ui2.healthy'), stStatus?.lastError ? 'warn' : 'ok'),
        ],
      }),
    )
  }
  if (hub?.configured || hub?.hubUrl) {
    storageBody.push(
      h('button', {
        cls: 'bz-sync-selrow bz-sync-ostorow',
        attr: { type: 'button', 'data-stid': 'hub' },
        events: { click: () => deps.openHub() },
        children: [
          h('span', { cls: 'bz-sync-drow-ico', children: [iconEl('server')] }),
          h('span', {
            cls: 'bz-sync-drow-main',
            children: [
              h('span', { cls: 'bz-sync-drow-title', text: `${t('ui2.dhubRowLabel')} · ${hub.hubUrl ? hubHostLabel(hub.hubUrl) : ''}` }),
              h('span', { cls: 'bz-sync-drow-meta', text: hub.lastSyncAt ? t('ui2.lastSeenAt', { time: formatRelative(hub.lastSyncAt, t) }) : t('ui2.hubRelaySub') }),
            ],
          }),
          vPill(hub.lastError ? t(storageErrorShortKey(hub.lastError)) : t('ui2.hubBadge'), hub.lastError ? 'warn' : 'accent'),
        ],
      }),
    )
  }
  if (!storageBody.length) {
    storageBody.push(vEmptyCompact('cloud', t('ui2.noRemotes'), t('ui2.noRemotesSub')))
  }
  const storageFoot = h('div', {
    cls: 'bz-sync-ofoot',
    children: [
      vBtn(t('gsum.addStorage'), { kind: 'default', sm: true, icon: 'plus', onClick: () => deps.openStorage() }),
      ...(storages[0] ? [vBtn(t('gsum.spacePair'), { kind: 'default', sm: true, icon: 'key-round', onClick: () => deps.openSpace(storages[0]!.id) })] : []),
      h('span', { cls: 'bz-sync-ofoot-usage', text: t('ui2.drecUsageChip', { n: usage.count, size: formatBytes(usage.bytes) }) }),
    ],
  })
  const storageCard = dcard(t('ui2.dstorageCard'), storageBody, {
    cls: 'bz-sync-ostorage',
    icon: 'cloud',
    pad: false,
    footer: storageFoot,
    right: vBtn(t('ui2.manage'), {
      kind: 'default', sm: true,
      onClick: () => (ctx.openSettingsGroup ? ctx.openSettingsGroup('storageGrp') : ctx.go('settings')),
    }),
  })

  // 设备在线状态：只列已配对的对端设备，本机不混入列表与计数
  const devBody: HTMLElement[] = []
  for (const p of peers.slice(0, 6)) {
    const online = isPeerOnline(p)
    devBody.push(
      drow({
        icon: p.platform === 'mobile' ? 'smartphone' : 'monitor',
        iconMuted: !online,
        title: p.name,
        meta: `${p.address || p.id.slice(0, 8)} · ${p.lastSuccessAt ? formatRelative(p.lastSuccessAt, t) : t('ui2.neverSync')}`,
        badge: online ? t('ui2.online') : t('ui2.offlineShort'),
        tone: online ? 'ok' : 'base',
        onClick: () => (ctx.openDevice ? ctx.openDevice(p.id) : ctx.go('devices')),
      }),
    )
  }
  if (!peers.length) devBody.push(vEmptyCompact('laptop', t('ui2.noDevices'), t('ui2.noDevicesSub')))
  const devCard = dcard(t('ui2.ddeviceCard'), devBody, {
    cls: 'bz-sync-odevices',
    icon: 'monitor',
    pad: false,
    right: vBtn(t('ui2.dmanageDevices'), { kind: 'default', sm: true, onClick: () => ctx.go('devices') }),
  })
  root.append(h('div', { cls: 'bz-sync-ogrid-top', children: [storageCard, devCard] }))

  // 最近同步动态表格（thead + tbody；末行 CSS padding-bottom 防贴边）
  const activityBody: HTMLElement[] = []
  if (!deps.ledgerLoaded) {
    activityBody.push(h('div', { cls: 'bz-sync-oempty', children: [vEmptyCompact('clock', t('ui2.recentActivity'), t('ui2.loadingSub'))] }))
  } else if (!deps.entries.length) {
    activityBody.push(h('div', { cls: 'bz-sync-oempty', children: [vEmptyCompact('clock', t('ui2.emptyLedgerTitle'), t('ui2.emptyLedgerSub'))] }))
  } else {
    const tbody = h('tbody', {
      children: deps.entries.slice(0, 6).map((entry) => {
        const lk = ACT_LABEL[entry.action]
        const label = lk ? t(lk) : entry.action
        const tone = entry.result === 'fail' ? 'danger' : entry.result === 'conflict' ? 'warn' : entry.result === 'ok' ? 'ok' : 'base'
        return h('tr', {
          cls: 'bz-sync-otrow',
          children: [
            h('td', { cls: 'bz-sync-otime', text: formatDateTime(entry.at) }),
            h('td', { cls: 'bz-sync-oact', text: label }),
            h('td', { cls: 'bz-sync-opath', text: entry.path || entry.peerName || '—' }),
            h('td', { cls: 'bz-sync-ores', children: [vPill(entry.result === 'fail' ? t('ui2.lbFail') : entry.result === 'conflict' ? t('ui2.lbConflict') : t('ui2.lbDone'), tone)] }),
          ],
        })
      }),
    })
    const table = h('table', {
      cls: 'bz-sync-otable',
      children: [
        h('thead', {
          children: [
            h('tr', {
              children: [
                h('th', { cls: 'bz-sync-otime', text: t('ui2.dtimeLabel') }),
                h('th', { cls: 'bz-sync-oact', text: t('ui2.dcolAction') }),
                h('th', { cls: 'bz-sync-opath', text: t('ui2.dcolSummary') }),
                h('th', { cls: 'bz-sync-ores', text: t('ui2.dcolState') }),
              ],
            }),
          ],
        }),
        tbody,
      ],
    })
    activityBody.push(h('div', { cls: 'bz-sync-otable-wrap', children: [table] }))
  }
  const activityCard = dcard(t('ui2.dactivityCard'), activityBody, {
    cls: 'bz-sync-activity-card',
    icon: 'clock',
    pad: false,
    right: vBtn(t('ui2.all'), { kind: 'default', sm: true, onClick: () => (ctx.goRecords ? ctx.goRecords('ledger') : ctx.go('ledger')) }),
  })

  // 通道健康卡
  const teleRows: HTMLElement[] = []
  for (const st of storages) {
    const stStatus = eng.storages?.find((x) => x.storage.id === st.id)
    teleRows.push(
      h('div', {
        cls: 'bz-sync-telemrow',
        children: [
          h('span', { cls: 'bz-sync-telem-name', text: st.name || hostOf(st.endpoint) }),
          h('span', { cls: 'bz-sync-telem-host bz-sync-mono', text: hostOf(st.endpoint) }),
          vPill(stStatus?.lastError ? t(storageErrorShortKey(stStatus.lastError)) : t('ui2.healthy'), stStatus?.lastError ? 'warn' : 'ok'),
        ],
      }),
    )
  }
  teleRows.push(
    h('div', {
      cls: 'bz-sync-telemrow',
      children: [
        h('span', { cls: 'bz-sync-telem-name', text: t('ui2.dlanRowLabel') }),
        h('span', { cls: 'bz-sync-telem-host bz-sync-mono', text: host.server ? `:${host.server.port}` : '—' }),
        vPill(host.server ? t('ui2.online') : t('ui2.offlineShort'), host.server ? 'ok' : 'base'),
      ],
    }),
  )
  if (hub?.configured) {
    teleRows.push(
      h('div', {
        cls: 'bz-sync-telemrow',
        children: [
          h('span', { cls: 'bz-sync-telem-name', text: t('ui2.dhubRowLabel') }),
          h('span', { cls: 'bz-sync-telem-host bz-sync-mono', text: hub.hubUrl ? hubHostLabel(hub.hubUrl) : '' }),
          vPill(hub.lastError ? t(storageErrorShortKey(hub.lastError)) : t('ui2.connectedBadge'), hub.lastError ? 'warn' : 'ok'),
        ],
      }),
    )
  }
  const teleBodyWrap = h('div', {
    cls: 'bz-sync-telebody',
    children: [...teleRows, h('div', { cls: 'bz-sync-tele-foot', text: t('ui2.localOnlyNote') })],
  })
  const telemetryCard = dcard(t('ui2.dchannelCard'), [teleBodyWrap], {
    cls: 'bz-sync-telemetry-card',
    icon: 'activity',
    pad: false,
  })

  root.append(h('div', { cls: 'bz-sync-ogrid-bot', children: [activityCard, telemetryCard] }))
  return root
}
