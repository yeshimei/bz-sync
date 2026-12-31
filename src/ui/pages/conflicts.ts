/* ============================================================
 * 「冲突」页（src/ui/pages/conflicts.ts）
 *
 * 1:1 对应冻结原型 pageConflicts：
 * - 待处理冲突警示横幅（>0 时显示：标题含数量 + 说明 + 处理按钮）；
 * - 冲突列表卡（真实 listConflicts()，显示原因/来源/时间，点击行直接打开
 *   现有三方冲突解决弹窗 ConflictResolveModal）；
 * - 合并与保护规则卡（真实字段合并说明、syncBillData 开关、删除保护摘要与
 *   跳转冲突设置组的「调整」按钮）+ 重扫入口。
 * ============================================================ */

import { h } from '../kit'
import type { ConflictRecord } from '../../core/types'
import type { PageCtx, PageHandle } from '../contract'
import { formatDateTime } from '../common'
import { vBanner, vBtn, vCard, vListRow, vSetRow, vSwitch } from '../v2-widgets'
import { ConflictResolveModal } from '../modals/conflict-resolve'

export function conflictReasonText(c: ConflictRecord, t: PageCtx['t']): string {
  return t(`ui2.reason.${c.reason}`)
}

export function mountConflictsPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx
  let alive = true
  let rescanning = false

  const openResolve = (c: ConflictRecord): void => {
    ctx.openModal(new ConflictResolveModal(ctx, c, { onDone: () => render() }))
  }

  const doRescan = (): void => {
    if (rescanning) return
    rescanning = true
    render()
    void host
      .rescan()
      .catch(() => undefined)
      .finally(() => {
        rescanning = false
        if (alive) render()
      })
  }

  const render = (): void => {
    if (!alive) return
    const list = host.engine.listConflicts()
    const s = host.settings

    const nodes: HTMLElement[] = []
    if (list.length > 0) {
      nodes.push(
        vBanner({
          tone: 'warn',
          icon: 'alert-triangle',
          title: t('ui2.conflictBannerTitle', { n: list.length }),
          sub: t('ui2.conflictBannerSub'),
          right: vBtn(t('ui2.openConflicts', { n: list.length }), { kind: 'pri', sm: true, onClick: () => { if (list[0]) openResolve(list[0]) } }),
        }),
      )
    }

    const listRows: HTMLElement[] = list.length
      ? list.map((c) =>
          vListRow({
            icon: 'file-warning',
            iconTone: 'warn',
            title: c.path,
            meta: `${conflictReasonText(c, t)} · ${c.peerName || ''} · ${formatDateTime(c.createdAt)}`,
            badge: c.kind === 'record' ? t('ui2.kind.record') : t('ui2.kind.file'),
            tone: 'warn',
            onClick: () => openResolve(c),
          }),
        )
      : [
          h('div', {
            cls: 'bz-sync-vcard-noconflict',
            children: [vBanner({ tone: 'ok', icon: 'check', title: t('ui2.noConflictsTitle'), sub: t('ui2.noConflictsSub') })],
          }),
        ]

    const rulesRows = h('div', { cls: 'bz-sync-vfoldplain' }, [
      h('div', { cls: 'bz-sync-vplain-row' }, [
        h('div', { cls: 'bz-sync-vrow-title', text: t('ui2.fieldMerge') }),
        h('div', { cls: 'bz-sync-vrow-meta', text: t('ui2.fieldMergeSub') }),
      ]),
      vSetRow({
        title: t('gsum.syncBill'),
        meta: t('gsum.billHint'),
        control: vSwitch(s.syncBillData, t('gsum.syncBill'), (next) => {
          host.settings.syncBillData = next
          void host.saveSettings().then(() => render())
        }),
      }),
      vSetRow({
        title: t('ui2.deleteGuardRow'),
        meta: t('ui2.deleteGuardSub', { pct: s.deleteGuardPercent, min: s.deleteGuardMin }),
        control: vBtn(t('ui2.adjust'), {
          kind: 'plain',
          sm: true,
          onClick: () => (ctx.openSettingsGroup ? ctx.openSettingsGroup('conflictGrp') : ctx.go('settings')),
        }),
      }),
    ])

    const subSection = h('div', {
      cls: 'bz-sync-vsubcard',
      children: [
        h('div', { cls: 'bz-sync-vsubcard-head', text: t('ui2.mergeRules') }),
        h('div', { cls: 'bz-sync-vsubcard-body', children: [rulesRows] }),
      ],
    })

    const actions = h('div', {
      cls: 'bz-sync-vcard-footbtns',
      children: [
        vBtn(t('ui2.rescan'), { kind: 'plain', sm: true, icon: 'scan-line', disabled: rescanning, onClick: doRescan }),
      ],
    })

    root.replaceChildren(
      h('div', {
        cls: 'bz-sync-vpage bz-sync-v2',
        children: [
          ...nodes,
          vCard(t('ui2.openConflicts', { n: list.length }), [...listRows, subSection, actions]),
        ],
      }),
    )
  }

  render()
  return {
    destroy(): void {
      alive = false
    },
    refresh: render,
  }
}
