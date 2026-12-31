/* ============================================================
 * 「记录」页（版本 / 回收站 / 台账 三子 tab）（src/ui/pages/records.ts）
 *
 * 1:1 对应冻结原型 pageRecords：
 * - 顶部子切换 seg（版本 | 回收站 | 台账），子 tab 状态在壳内跨重绘保留；
 * - 三个子页分别用真实 allVersions() / engine.listTrash() / engine.ledgerTail()
 *   渲染紧凑列表行；空数据时显示横向紧凑空态（高 <110px）；
 * - 底部附保留策略与免费额度说明。
 * ============================================================ */

import { ConfirmDangerModal, h } from '../kit'
import type { LedgerEntry, VersionEntry } from '../../core/types'
import type { PageCtx, PageHandle } from '../contract'
import { formatBytes, formatDateTime } from '../common'
import type { RecordsSub } from '../nav-model'
import { vBtn, vCard, vEmptyCompact, vListRow, vNote, vSeg } from '../v2-widgets'
import { openVersionPreviewModal } from '../modals/version-preview'

export interface RecordsMountOptions {
  sub: RecordsSub
  onSubChange?: (sub: RecordsSub) => void
}

const LEDGER_KEY: Record<LedgerEntry['action'], string> = {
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

export function mountRecordsPage(ctx: PageCtx, root: HTMLElement, options: RecordsMountOptions): PageHandle {
  const { host, t } = ctx
  let sub: RecordsSub = options.sub
  let alive = true
  let versions: VersionEntry[] = []
  let trash: Array<{ name: string; path: string; size: number; at: number }> = []
  let ledger: LedgerEntry[] = []
  let loading = true
  let loadSeq = 0

  const load = async (): Promise<void> => {
    const seq = ++loadSeq
    loading = true
    render()
    try {
      if (sub === 'versions') {
        versions = host.allVersions().slice().sort((a, b) => b.at - a.at)
      } else if (sub === 'trash') {
        trash = await host.engine.listTrash()
        trash.sort((a, b) => b.at - a.at)
      } else {
        ledger = (await host.engine.ledgerTail(100)).slice().reverse()
      }
    } catch {
      // 读取失败时保留空列表紧凑空态，不崩页
    }
    if (!alive || seq !== loadSeq) return
    loading = false
    render()
  }

  const switchSub = (next: RecordsSub): void => {
    if (sub === next) return
    sub = next
    options.onSubChange?.(sub)
    void load()
  }

  const trashActionButtons = (item: { name: string; path: string }): HTMLElement => {
    const wrap = h('div', { cls: 'bz-sync-vinline-btns' })
    wrap.append(
      vBtn(t('action.restore'), {
        kind: 'plain',
        sm: true,
        onClick: () => {
          void host.engine.restoreTrash(item.name).then((p) => {
            if (p) host.toast(`${t('action.restore')}: ${item.path}`)
            return load()
          })
        },
      }),
      vBtn(t('action.remove'), {
        kind: 'plain',
        sm: true,
        onClick: () => {
          new ConfirmDangerModal(ctx.app, {
            heading: item.path,
            description: t('trash.clearConfirm'),
            confirmLabel: t('action.remove'),
            cancelLabel: t('action.cancel'),
            onConfirm: () => {
              const store = host.engine.deps.store
              void store.remove(item.name).then(() => load())
            },
          }).open()
        },
      }),
    )
    return wrap
  }

  const render = (): void => {
    if (!alive) return
    const seg = vSeg(
      [
        { id: 'versions', label: t('ui2.recordsVersions'), active: sub === 'versions' },
        { id: 'trash', label: t('ui2.recordsTrash'), active: sub === 'trash' },
        { id: 'ledger', label: t('ui2.recordsLedger'), active: sub === 'ledger' },
      ],
      (id) => switchSub(id as RecordsSub),
    )

    const cards: HTMLElement[] = []
    if (sub === 'versions') {
      const rows: HTMLElement[] = loading
        ? [vEmptyCompact('clock', t('ui2.recordsVersions'), t('ui2.loadingSub'))]
        : versions.length
          ? versions.slice(0, 30).map((v) =>
              vListRow({
                icon: 'file-clock',
                title: v.path,
                meta: `${t(`versions.source.${v.source}`)} · ${formatBytes(v.size)} · ${formatDateTime(v.at)}${v.peerName ? ` · ${v.peerName}` : ''}`,
                rightHtml: vBtn(t('action.preview'), {
                  kind: 'plain',
                  sm: true,
                  onClick: () => openVersionPreviewModal(ctx, { version: v, onRestored: () => void load() }),
                }),
                chev: false,
              }),
            )
          : [vEmptyCompact('history', t('ui2.emptyVerTitle'), t('ui2.emptyVerSub'))]
      cards.push(vCard(t('ui2.verToday', { n: versions.length }), rows))
    } else if (sub === 'trash') {
      const rows: HTMLElement[] = loading
        ? [vEmptyCompact('clock', t('ui2.recordsTrash'), t('ui2.loadingSub'))]
        : trash.length
          ? trash.map((it) =>
              vListRow({
                icon: 'trash-2',
                iconMuted: true,
                title: it.path || it.name,
                meta: `${formatBytes(it.size)} · ${formatDateTime(it.at)}`,
                rightHtml: trashActionButtons(it),
                chev: false,
              }),
            )
          : [vEmptyCompact('trash-2', t('ui2.emptyTrashTitle'), t('ui2.emptyTrashSub'))]

      const clearRight = trash.length
        ? vBtn(t('action.clear'), {
            kind: 'plain',
            sm: true,
            onClick: () => {
              new ConfirmDangerModal(ctx.app, {
                heading: t('action.clear'),
                description: t('trash.clearConfirm'),
                confirmLabel: t('action.clear'),
                cancelLabel: t('action.cancel'),
                onConfirm: () => {
                  void host.engine.clearTrash().then(() => load())
                },
              }).open()
            },
          })
        : undefined
      cards.push(vCard(t('ui2.trashList', { n: trash.length }), rows, clearRight))
    } else {
      const rows: HTMLElement[] = loading
        ? [vEmptyCompact('clock', t('ui2.recordsLedger'), t('ui2.loadingSub'))]
        : ledger.length
          ? ledger.map((entry) => {
              const base = LEDGER_KEY[entry.action] ? t(LEDGER_KEY[entry.action]) : entry.action
              const title = entry.peerName ? `${base} · ${entry.peerName}` : base
              const meta = [
                formatDateTime(entry.at),
                ...(entry.bytes ? [formatBytes(entry.bytes)] : []),
                ...(entry.path ? [entry.path] : []),
              ].join(' · ')
              return vListRow({
                icon: entry.action === 'error' ? 'alert-circle' : 'receipt',
                iconMuted: entry.action !== 'error',
                iconTone: entry.action === 'error' ? 'warn' : 'muted',
                title,
                meta,
                chev: false,
              })
            })
          : [vEmptyCompact('receipt', t('ui2.emptyLedgerTitle'), t('ui2.emptyLedgerSub'))]
      cards.push(vCard(t('ui2.ledgerList', { n: ledger.length }), rows))
    }

    root.replaceChildren(
      h('div', {
        cls: 'bz-sync-vpage bz-sync-v2',
        children: [
          h('div', { cls: 'bz-sync-vsubseg-wrap', children: [seg] }),
          ...cards,
          vNote(t('ui2.freeVerNote')),
        ],
      }),
    )
  }

  void load()
  return {
    destroy(): void {
      alive = false
      loadSeq++
    },
    refresh: () => void load(),
  }
}
