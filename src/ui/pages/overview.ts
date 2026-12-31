/* ============================================================
 * 总览页（壳第 1 页）
 *
 * 五态：空闲 / 同步中 / 已暂停 / 离线 / 有冲突。
 * 状态、设备数、冲突数、最近记录全部读 host / engine 真实字段，
 * 不写死样例数据。暂停 / 继续 / 实时进度等宿主尚未暴露的能力走
 * 可选扩展点（HostExtras），主线程接线后自动生效，未接线时按兜底
 * 行为渲染，不报错。
 * ============================================================ */

import {
  button,
  card,
  cardHeader,
  dot,
  empty,
  errorBox,
  h,
  iconEl,
  inkButton,
  row,
  stack,
  stat,
  statGrid,
  skeletonLines,
} from '../kit'
import type { PageCtx, PageHandle } from '../contract'
import type { SyncHost } from '../host'
import { peerConnectionState } from '../../core/diagnosis'
import type { ConflictRecord, LedgerEntry } from '../../core/types'
import { formatBytes, formatDateTime, formatRelative } from '../common'
import { StorageSpaceModal } from '../modals/storage'
import { storageEndpointLabel, storageErrorText } from '../storage-ui'
import { hubErrorI18nKey } from '../../platform/hub-client'

type OverviewState = 'idle' | 'syncing' | 'paused' | 'offline' | 'conflict'

/** 宿主待补的可选扩展点；缺省时页面走兜底行为。 */
interface HostExtras {
  /** 当前是否处于手动暂停态 */
  isPaused?: () => boolean
  /** 暂停当前同步 */
  pause?: () => void
  /** 继续（恢复）同步 */
  resume?: () => void
  /** 实时进度 done/total；无进度源时返回 null */
  progress?: () => { done: number; total: number } | null
}

const LEDGER_ACTION_KEY: Record<LedgerEntry['action'], string> = {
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

const CONFLICT_REASON_KEY: Record<ConflictRecord['reason'], string> = {
  'both-modified': 'conflicts.reason.both',
  'delete-modify': 'conflicts.reason.delete',
  'add-add': 'conflicts.reason.add',
  'field-conflict': 'conflicts.reason.field',
}

const RECENT_LIMIT = 6
const CONFLICT_PREVIEW_LIMIT = 3

function resolveState(
  syncing: boolean,
  conflictCount: number,
  peerCount: number,
  onlineCount: number,
  paused: boolean,
): OverviewState {
  if (conflictCount > 0) return 'conflict'
  if (syncing) return 'syncing'
  if (paused) return 'paused'
  if (peerCount > 0 && onlineCount === 0) return 'offline'
  return 'idle'
}

export function mountOverviewPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const host = ctx.host
  const t = ctx.t
  const extras = host as unknown as HostExtras

  let disposed = false
  let recentStack: HTMLElement | null = null

  function render(): void {
    if (disposed) return
    root.replaceChildren()

    const status = host.engine.status()
    const openConflicts = host.engine.listConflicts().filter((item) => item.status === 'open')
    const conflictCount = openConflicts.length
    const peers = status.peers
    const onlineCount = peers.filter((peer) => {
      const connection = peerConnectionState(peer.peer, peer.syncing)
      return connection === 'ok' || connection === 'syncing'
    }).length
    const usage = host.versionUsage()
    const state = resolveState(
      status.syncing,
      conflictCount,
      peers.length,
      onlineCount,
      extras.isPaused?.() ?? false,
    )

    root.append(renderStatusCard(state, status, openConflicts))

    if (state === 'conflict') {
      root.append(renderConflictCard(openConflicts))
    }

    root.append(
      statGrid([
        stat({
          label: t('overview.devices'),
          value: String(peers.length),
          sub: peers.length === 0 ? t('devices.empty') : `${onlineCount} ${t('devices.online')}`,
        }),
        stat({
          label: t('overview.conflicts'),
          value: String(conflictCount),
          sub: conflictCount > 0 ? t('state.conflict') : '',
        }),
        stat({
          label: t('overview.storage'),
          value: formatBytes(usage.bytes),
          sub: usage.count > 0 ? String(usage.count) : '',
        }),
      ]),
    )

    const storages = status.storages ?? []
    if (storages.length > 0) root.append(renderStoragesCard(storages))
    if (host.settings.hub?.token) root.append(renderHubCard())

    recentStack = h('div', { cls: 'bz-sync-stack' })
    root.append(card({ children: [cardHeader(t('overview.lastRecord')), recentStack] }))
    void loadRecent()
  }



  function renderHubCard(): HTMLElement {
    const hs = host.hubStatus?.()
    return card({
      children: [
        cardHeader(t('hub.cardTitle'), [
          inkButton({
            label: t('hub.action.open'),
            onClick: () => host.openHubModal?.(),
          }),
        ]),
        row({
          title: hs?.vaultId || t('hub.device.name'),
          meta: [
            hs?.hubUrl ?? '',
            hs?.lastSyncAt ? lastSyncText(hs.lastSyncAt) : t('storage.neverSynced'),
            hs?.lastError ? t(hubErrorI18nKey(hs.lastError), { code: hs.lastError }) : '',
          ].filter(Boolean).join(' · '),
          actions: [
            button('plain', {
              label: hs?.syncing ? t('hub.action.syncing') : t('hub.action.sync'),
              onClick: () => void host.syncHubNow?.().then(() => render()),
            }),
          ],
        }),
      ],
    })
  }

  function renderStoragesCard(storages: NonNullable<ReturnType<SyncHost['engine']['status']>['storages']>): HTMLElement {
    return card({
      children: [
        cardHeader(t('storage.heading'), [
          inkButton({
            label: t('storage.space'),
            onClick: () => {
              const first = storages[0]?.storage.id
              if (!first) return
              new StorageSpaceModal(host, first, () => render()).open()
            },
          }),
        ]),
        stack(
          storages.map((item) =>
            row({
              title: item.storage.name || item.storage.endpoint,
              meta: [
                storageEndpointLabel(item.storage),
                item.syncing ? t('storage.syncing') : lastSyncText(item.lastSyncAt),
                item.devices.length > 0 ? t('storage.devices', { n: item.devices.length }) : '',
                item.lastError ? storageErrorText(t, item.lastError) : '',
              ].filter(Boolean).join(' · '),
              actions: [
                button('plain', {
                  label: t('storage.sync'),
                  onClick: () => void host.syncStorage?.(item.storage.id).then(() => render()),
                }),
              ],
            }),
          ),
        ),
      ],
    })
  }

  function renderStatusCard(
    state: OverviewState,
    status: ReturnType<SyncHost['engine']['status']>,
    conflicts: ConflictRecord[],
  ): HTMLElement {
    let leading: HTMLElement
    const main = h('div', { cls: 'bz-sync-row-main' })
    const title = h('div', { cls: 'bz-sync-card-title' })
    const meta = h('div', { cls: 'bz-sync-row-meta' })
    main.append(title, meta)
    const actions = h('div', { cls: 'bz-sync-status-actions' })
    const children: HTMLElement[] = []

    switch (state) {
      case 'idle': {
        leading = dot('ok')
        title.textContent = t('overview.idleTitle')
        meta.textContent = lastSyncText(status.lastSyncAt)
        actions.append(
          button('primary', {
            icon: 'refresh-cw',
            label: t('action.syncNow'),
            onClick: () => void host.syncAll(),
          }),
        )
        break
      }
      case 'syncing': {
        leading = h('span', { cls: ['bz-sync-dot', 'bz-sync-dot-active'] })
        title.textContent = t('overview.syncingTitle')
        const activePeer = status.peers.find((peer) => peer.syncing)
        meta.textContent = activePeer ? activePeer.peer.name : t('state.syncing')
        actions.append(
          inkButton({
            icon: 'pause',
            label: t('action.pause'),
            onClick: () => extras.pause?.(),
          }),
        )
        const progress = extras.progress?.() ?? null
        if (progress && progress.total > 0) {
          const pct = Math.min(100, Math.round((progress.done / progress.total) * 100))
          const bar = h('div', {
            cls: 'bz-sync-overview-progress',
            attr: { style: `--bzs-sync-progress:${pct}%` },
            children: [h('i')],
          })
          const sub = h('div', {
            cls: 'bz-sync-row-meta bz-sync-overview-progress-sub',
            text: t('island.syncingSub', { done: progress.done, total: progress.total }),
          })
          children.push(bar, sub)
        }
        break
      }
      case 'paused': {
        leading = dot('warn')
        title.textContent = t('overview.pausedTitle')
        meta.textContent = lastSyncText(status.lastSyncAt)
        actions.append(
          button('primary', {
            label: t('action.syncNow'),
            onClick: () => {
              if (extras.resume) extras.resume()
              else void host.syncAll()
            },
          }),
        )
        break
      }
      case 'offline': {
        leading = iconEl('cloud-off', 'bz-sync-status-icon')
        title.textContent = t('overview.offlineTitle')
        meta.textContent = lastSyncText(status.lastSyncAt)
        break
      }
      case 'conflict': {
        leading = dot('warn')
        title.textContent = t('overview.conflictTitle', { n: conflicts.length })
        actions.append(
          inkButton({
            label: t('action.open'),
            onClick: () => host.openConflicts(),
          }),
        )
        break
      }
    }

    return h('div', {
      cls: ['bz-sync-card', 'bz-sync-status-card', state === 'conflict' ? 'bz-sync-status-card-warn' : false],
      children: [leading, main, actions, ...children],
    })
  }

  function renderConflictCard(conflicts: ConflictRecord[]): HTMLElement {
    const rows = conflicts.slice(0, CONFLICT_PREVIEW_LIMIT).map((conflict) =>
      row({
        title: conflict.label || conflict.path,
        meta: conflictMeta(conflict),
        actions: [
          button('plain', {
            label: t('action.resolve'),
            onClick: () => host.openResolver(conflict),
          }),
        ],
      }),
    )
    return card({ children: [stack(rows)] })
  }

  function conflictMeta(conflict: ConflictRecord): string {
    const reason = t(CONFLICT_REASON_KEY[conflict.reason])
    const from = t('conflicts.from', { name: conflict.peerName })
    return `${reason} · ${from} · ${formatRelative(conflict.createdAt, t)}`
  }

  function renderRecentRow(entry: LedgerEntry): HTMLElement {
    const label = t(LEDGER_ACTION_KEY[entry.action] ?? 'log.action.error')
    const parts = [formatDateTime(entry.at)]
    if (entry.peerName) parts.push(entry.peerName)
    if (entry.bytes && entry.bytes > 0) parts.push(formatBytes(entry.bytes))
    return row({ title: label, meta: parts.join(' · ') })
  }

  async function loadRecent(): Promise<void> {
    if (disposed || !recentStack) return
    recentStack.replaceChildren(skeletonLines(4))
    try {
      const entries = await host.engine.ledgerTail(RECENT_LIMIT)
      if (disposed) return
      if (!recentStack) return
      if (entries.length === 0) {
        recentStack.replaceChildren(empty({ icon: 'scroll-text', title: t('ledger.empty') }))
        return
      }
      recentStack.replaceChildren(...entries.map(renderRecentRow))
    } catch {
      if (disposed) return
      recentStack?.replaceChildren(
        errorBox({
          message: t('overview.loadError'),
          retryLabel: t('action.retry'),
          onRetry: () => void loadRecent(),
        }),
      )
    }
  }

  function lastSyncText(ts: number | undefined): string {
    if (!ts) return t('state.never')
    return t('state.lastSync', { t: formatDateTime(ts) })
  }

  render()

  return {
    destroy(): void {
      disposed = true
      recentStack = null
      root.replaceChildren()
    },
    refresh(): void {
      render()
    },
  }
}
