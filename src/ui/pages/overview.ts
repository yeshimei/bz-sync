/* ============================================================
 * 「同步」首页（src/ui/pages/overview.ts）
 *
 * 1:1 对应冻结原型 pageSync：
 * - 状态 Hero（状态点 + 标题 + 进度条 + 副文案 + 立即同步/暂停/继续）；
 * - 4 格紧凑统计条（在线设备 / 待处理冲突 / 远端通道 / 历史版本）；
 * - 存储与远端卡（真实 storages + Hub 行 + 管理按钮，空时紧凑空态）；
 * - 设备卡（前 3 台真实已配对设备，点行去设备页）；
 * - 最近动态卡（真实 ledgerTail）+ 底部配置隐私说明。
 * ============================================================ */

import { h } from '../kit'
import type { LedgerEntry, PeerConfig } from '../../core/types'
import type { PageCtx, PageHandle } from '../contract'
import { formatBytes, formatDateTime, formatRelative } from '../common'
import { RELEASE_URL } from '../../data/links'
import { vBanner, vBtn, vCard, vEmptyCompact, vListRow, vNote } from '../v2-widgets'
import { StorageEditModal, StorageSpaceModal } from '../modals/storage'
import { renderWideOverview } from './overview-wide'

export type OverviewStateKind = 'syncing' | 'paused' | 'offline' | 'idle'

export function progressWidthClass(pct: number): string {
  const n = Math.max(0, Math.min(100, Math.round(pct)))
  if (n <= 4) return 'bz-sync-pw-0'
  if (n <= 25) return 'bz-sync-pw-25'
  if (n <= 50) return 'bz-sync-pw-50'
  if (n <= 65) return 'bz-sync-pw-62'
  if (n <= 85) return 'bz-sync-pw-75'
  return 'bz-sync-pw-100'
}

export function hubHostLabel(hubUrl: string): string {
  try {
    return new URL(hubUrl).host
  } catch {
    return hubUrl
  }
}

export type SyncHealthKind = 'syncing' | 'paused' | 'offline' | 'channel-issue' | 'idle'

export function deriveSyncHealth(input: {
  syncing: boolean
  paused: boolean
  onlineNet: boolean
  lastError?: string | null
  storageErrors?: string[]
}): SyncHealthKind {
  if (input.syncing) return 'syncing'
  if (input.paused) return 'paused'
  if (!input.onlineNet || input.lastError === 'offline') return 'offline'
  if ((input.storageErrors && input.storageErrors.length > 0) || Boolean(input.lastError)) return 'channel-issue'
  return 'idle'
}

export function storageErrorShortKey(code: string): string {
  return code === 'auth-failed' || code === 'auth' || code === 'unauthorized' || code === 'forbidden'
    ? 'ui2.authFailedShort'
    : 'ui2.connErrShort'
}

export function isPeerOnline(p: PeerConfig, now: number = Date.now()): boolean {
  if (p.lastSuccessAt && (!p.lastFailure || p.lastSuccessAt > p.lastFailure.at)) {
    return now - p.lastSuccessAt < 10 * 60_000
  }
  return Boolean(p.lastSeenAt && now - p.lastSeenAt < 10 * 60_000)
}

const LEDGER_LABEL: Record<string, string> = {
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

export function mountOverviewPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx
  let alive = true
  let syncingLocal = false
  let pollTimer: number | null = null
  let entries: LedgerEntry[] = []
  let ledgerLoaded = false

  const stopPoll = (): void => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer)
      pollTimer = null
    }
  }
  /** 同步中每 500ms 重绘一次（显示逐文件进度 / 「正在停止…」）；空闲自动停表 */
  const ensurePoll = (active: boolean): void => {
    if (!active) {
      stopPoll()
      return
    }
    if (pollTimer !== null) return
    pollTimer = window.setInterval(() => {
      if (!alive) {
        stopPoll()
        return
      }
      const status = host.engine.status()
      if (status.syncing || host.progress?.() || syncingLocal || host.isStopping?.()) render()
      else stopPoll()
    }, 500)
  }

  const openStorage = (cfgId?: string): void => {
    const s = host.settings
    const cfg = cfgId ? (s.storages ?? []).find((item) => item.id === cfgId) ?? null : null
    new StorageEditModal(host, cfg, () => render(), cfg ? undefined : 'webdav').open()
  }

  const loadLedger = (): void => {
    host.engine
      .ledgerTail(8)
      .then((list) => {
        if (!alive) return
        entries = list.slice().reverse().slice(0, 6)
        ledgerLoaded = true
        render()
      })
      .catch(() => {
        ledgerLoaded = true
      })
  }

  const render = (): void => {
    if (!alive) return
    const s = host.settings
    const eng = host.engine.status()
    const conflicts = host.engine.listConflicts().filter((c) => (c.status ?? 'open') === 'open').length
    const hub = host.hubStatus?.()
    const usage = host.versionUsage()
    const paused = host.isPaused?.() ?? false
    const prog = host.progress?.()
    const stopping = host.isStopping?.() ?? false
    const onlineNet = typeof navigator === 'undefined' || navigator.onLine !== false

    const kind: OverviewStateKind = syncingLocal || prog || (eng.syncing && !paused) ? 'syncing' : paused ? 'paused' : !onlineNet ? 'offline' : 'idle'
    const titleText =
      kind === 'syncing' ? t('ui2.syncing') : kind === 'paused' ? t('ui2.paused') : kind === 'offline' ? t('ui2.offline') : t('ui2.allSync')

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
          : progressText || t('ui2.syncBusySub')
        : kind === 'paused'
          ? t('ui2.syncPausedSub')
          : kind === 'offline'
            ? t('ui2.offlineHeroSub')
            : t('ui2.syncIdleSub', { time: eng.lastSyncAt ? formatRelative(eng.lastSyncAt, t) : t('ui2.neverSync'), n: onlinePeers })

    const pct = prog && prog.total > 0 ? Math.round((prog.done / Math.max(1, prog.total)) * 100) : kind === 'idle' ? 100 : 62

    if (ctx.wide) {
      root.replaceChildren(
        renderWideOverview(ctx, {
          syncingLocal,
          entries,
          ledgerLoaded,
          doSync: () => {
            syncingLocal = true
            render()
            void Promise.resolve(host.syncAll())
              .catch(() => undefined)
              .finally(() => {
                syncingLocal = false
                if (alive) render()
              })
          },
          openStorage: (id) => openStorage(id),
          openSpace: (id) => new StorageSpaceModal(host, id, () => render()).open(),
          openHub: () => host.openHubModal?.(),
          onStateToggled: () => render(),
        }),
      )
      ensurePoll(kind === 'syncing')
      return
    }

    const heroNodes: Array<HTMLElement | null> = [
      h('div', {
        cls: 'bz-sync-vhero-top',
        children: [
          h('span', { cls: `bz-sync-vdot bz-sync-vdot-${kind === 'syncing' ? 'accent' : kind === 'offline' ? 'muted' : kind === 'paused' ? 'warn' : 'ok'}` }),
          h('div', { cls: 'bz-sync-vhero-title', text: titleText }),
          ...(prog ? [h('span', { cls: 'bz-sync-vhero-side', text: `${pct}%` })] : []),
        ],
      }),
      kind === 'syncing' ? h('div', { cls: 'bz-sync-vprogress-track', children: [h('div', { cls: `bz-sync-vprogress ${progressWidthClass(pct)}` })] }) : null,
        h('div', { cls: 'bz-sync-vhero-sub', text: subText }),
        h('div', {
          cls: 'bz-sync-vhero-actions',
          children: [
            kind === 'syncing'
              ? vBtn(stopping ? t('ui2.stoppingSync') : t('ui2.stopSync'), {
                  kind: 'ghost',
                  icon: 'square',
                  grow: true,
                  disabled: stopping,
                  onClick: () => {
                    host.stopSync?.()
                    render()
                  },
                })
              : vBtn(t('action.syncNow'), {
              kind: 'pri',
              icon: 'refresh-cw',
              grow: true,
              onClick: () => {
                syncingLocal = true
                render()
                void Promise.resolve(host.syncAll())
                  .catch(() => undefined)
                  .finally(() => {
                    syncingLocal = false
                    if (alive) render()
                  })
              },
            }),
            kind === 'paused'
              ? vBtn(t('ui2.resumeSync'), {
                  kind: 'ghost',
                  icon: 'play',
                  onClick: () => {
                    host.resume?.()
                    render()
                  },
                })
              : vBtn(t('ui2.pauseSync'), {
                  kind: 'ghost',
                  icon: 'pause',
                  onClick: () => {
                    host.pause?.()
                    render()
                  },
                }),
          ],
        }),
    ].filter((el): el is NonNullable<typeof el> => el !== null)
    const hero = h('div', { cls: 'bz-sync-vhero', children: heroNodes })

    const stats = h('div', {
      cls: 'bz-sync-vstats4',
      children: [
        { value: String(onlinePeers), label: t('ui2.statOnline') },
        { value: String(conflicts), label: t('ui2.statConflicts') },
        { value: String((s.storages?.length ?? 0) + (hub?.configured ? 1 : 0)), label: t('ui2.statRemotes') },
        { value: usage.count.toLocaleString(), label: t('ui2.statVersions') },
      ].map((it) =>
        h('div', {
          cls: 'bz-sync-vstat',
          children: [h('div', { cls: 'bz-sync-vstat-num', text: it.value }), h('div', { cls: 'bz-sync-vstat-label', text: it.label })],
        }),
      ),
    })

    const remoteRows: HTMLElement[] = []
    const storages = s.storages ?? []
    for (const st of storages) {
      const stStatus = eng.storages?.find((x) => x.storage.id === st.id)
      remoteRows.push(
        vListRow({
          icon: st.kind === 's3' ? 'hard-drive' : 'cloud',
          title: st.name || st.endpoint,
          meta: `${st.kind === 's3' ? 'S3' : 'WebDAV'} · ${st.endpoint}`,
          badge: stStatus?.lastError ? t('devices.offline') : t('ui2.healthy'),
          tone: stStatus?.lastError ? 'warn' : 'ok',
          onClick: () => openStorage(st.id),
        }),
      )
    }
    if (hub?.configured || hub?.hubUrl) {
      remoteRows.push(
        vListRow({
          icon: 'server',
          title: hub.hubUrl ? `${t('ui2.hubRelayLabel')} · ${hubHostLabel(hub.hubUrl)}` : t('ui2.hubRelayLabel'),
          meta: hub.lastSyncAt ? t('ui2.lastSeenAt', { time: formatRelative(hub.lastSyncAt, t) }) : t('ui2.hubRelaySub'),
          badge: hub.lastError ? t('devices.offline') : t('ui2.hubBadge'),
          tone: hub.lastError ? 'warn' : 'accent',
          onClick: () => host.openHubModal?.(),
        }),
      )
    }
    if (!remoteRows.length) {
      remoteRows.push(
        h('div', {
          cls: 'bz-sync-vempty-click',
          events: { click: () => openStorage() },
          children: [vEmptyCompact('cloud', t('ui2.noRemotes'), t('ui2.noRemotesSub'))],
        }),
      )
    }
    const footBtns: HTMLButtonElement[] = [
      vBtn(t('gsum.addStorage'), { kind: 'plain', sm: true, icon: 'plus', onClick: () => openStorage() }),
    ]
    if (storages[0]) {
      const firstId = storages[0].id
      footBtns.push(
        vBtn(t('gsum.spacePair'), {
          kind: 'plain',
          sm: true,
          icon: 'key-round',
          onClick: () => new StorageSpaceModal(host, firstId, () => render()).open(),
        }),
      )
    }
    remoteRows.push(h('div', { cls: 'bz-sync-vcard-footbtns', children: footBtns }))

    const peerRows: HTMLElement[] = peers.length
      ? peers.slice(0, 3).map((p) => {
          const online = isPeerOnline(p)
          return vListRow({
            icon: p.platform === 'mobile' ? 'smartphone' : 'monitor',
            iconMuted: !online,
            title: p.name,
            meta: `${p.address} · ${p.lastSuccessAt ? formatRelative(p.lastSuccessAt, t) : t('ui2.neverSync')}`,
            badge: online ? t('ui2.online') : t('devices.offline'),
            tone: online ? 'ok' : 'base',
            onClick: () => ctx.go('devices'),
          })
        })
      : [vEmptyCompact('smartphone', t('ui2.noDevices'), t('ui2.noDevicesSub'))]

    const recentRows: HTMLElement[] = !ledgerLoaded
      ? [vEmptyCompact('clock', t('ui2.recentActivity'), t('ui2.loadingSub'))]
      : entries.length
        ? entries.map((entry) => {
            const lk = LEDGER_LABEL[entry.action]
            const baseLabel = lk ? t(lk) : entry.action
            const title = entry.peerName ? `${baseLabel} · ${entry.peerName}` : baseLabel
            const metaParts = [formatDateTime(entry.at)]
            if (entry.bytes) metaParts.push(formatBytes(entry.bytes))
            if (entry.path) metaParts.push(entry.path)
            return vListRow({
              icon: entry.action === 'error' ? 'alert-triangle' : entry.action === 'conflict' ? 'git-merge' : 'file-text',
              iconTone: entry.action === 'error' ? 'warn' : 'accent',
              title,
              meta: metaParts.join(' · '),
              chev: false,
            })
          })
        : [vEmptyCompact('clock', t('ui2.emptyLedgerTitle'), t('ui2.emptyLedgerSub'))]

    const nodes: HTMLElement[] = []
    const update = host.updateState?.()
    if (update?.hasUpdate) {
      nodes.push(
        vBanner({
          icon: 'download',
          title: t('ui2.updateHintReady', { ver: update.latest || '' }),
          sub: t('ui2.newVersionMeta', { ver: update.latest || '' }),
          right: vBtn(t('update.goDownload'), { kind: 'default', sm: true, onClick: () => host.openLink(RELEASE_URL) }),
        }),
      )
    }
    nodes.push(
      hero,
      stats,
      vCard(t('gsum.storageTitle'), remoteRows, vBtn(t('ui2.manage'), { kind: 'plain', sm: true, onClick: () => (ctx.openSettingsGroup ? ctx.openSettingsGroup('storageGrp') : ctx.go('settings')) })),
      vCard(t('ui2.pairedDevices', { n: peers.length }), peerRows, vBtn(t('ui2.all'), { kind: 'plain', sm: true, onClick: () => ctx.go('devices') })),
      vCard(t('ui2.recentActivity'), recentRows, vBtn(t('ui2.all'), { kind: 'plain', sm: true, onClick: () => (ctx.goRecords ? ctx.goRecords('ledger') : ctx.go('ledger')) })),
      vNote(t('ui2.localOnlyNote')),
    )

    root.replaceChildren(h('div', { cls: 'bz-sync-vpage bz-sync-v2', children: nodes }))
    ensurePoll(kind === 'syncing')
  }

  render()
  loadLedger()

  return {
    destroy(): void {
      alive = false
      stopPoll()
    },
    refresh: render,
  }
}
