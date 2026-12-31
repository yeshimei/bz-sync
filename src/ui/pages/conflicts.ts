/* ============================================================
 * bz sync · 冲突页
 *
 * 待处理冲突列表（原因 / 来源设备 / 时间）+ 空态；进入「冲突解决」弹窗。
 * 列表与角标计数同源同口径（P0 评审：冲突统计数自洽）。
 * ============================================================ */
import { badge, button, card, cardHeader, empty, h, row, stack } from '../kit'
import type { PageCtx, PageHandle } from '../contract'
import type { ConflictRecord, ConflictReason } from '../../core/types'
import { formatDateTime } from '../common'
import { ConflictResolveModal } from '../modals/conflict-resolve'

const REASON_KEY: Record<ConflictReason, string> = {
  'both-modified': 'conflicts.reason.both',
  'delete-modify': 'conflicts.reason.delete',
  'add-add': 'conflicts.reason.add',
  'field-conflict': 'conflicts.reason.field',
}

export function mountConflictsPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx
  let timer: number | null = null

  const refresh = (): void => render()

  const openResolver = (conflict: ConflictRecord): void => {
    ctx.openModal(new ConflictResolveModal(ctx, conflict, { onDone: refresh }))
  }

  const conflictRow = (conflict: ConflictRecord): HTMLElement => {
    const meta = `${t(REASON_KEY[conflict.reason])} · ${t('conflicts.from', { name: conflict.peerName })} · ${formatDateTime(conflict.createdAt)}`
    const detail = conflict.path !== conflict.label ? conflict.path : undefined
    return row({
      title: conflict.label,
      meta: detail ? undefined : meta,
      children: detail
        ? [
            h('div', { cls: 'bz-sync-row-meta bz-sync-conflict-path', text: conflict.path }),
            h('div', { cls: 'bz-sync-row-meta', text: meta }),
          ]
        : undefined,
      actions: [
        button('plain', {
          label: t('action.resolve'),
          onClick: () => openResolver(conflict),
        }),
      ],
    })
  }

  const render = (): void => {
    root.replaceChildren()
    const open = host.engine.listConflicts().filter((item) => item.status === 'open')

    root.append(
      card({
        children: [
          cardHeader(t('conflicts.title'), [badge('warn', String(open.length))]),
          open.length === 0
            ? empty({ icon: 'check', title: t('conflicts.empty') })
            : stack(open.map(conflictRow)),
        ],
      }),
    )
  }

  render()
  timer = window.setInterval(refresh, 1200)

  return {
    destroy(): void {
      if (timer !== null) window.clearInterval(timer)
      timer = null
      root.replaceChildren()
    },
    refresh,
  }
}
