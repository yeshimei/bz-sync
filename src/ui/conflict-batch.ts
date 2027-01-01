/* ============================================================
 * 冲突批量处理条（窄页 / 宽页共用）
 *
 * 待处理冲突 > 1 条时出现：一键全部保留本机 / 全部保留对方，
 * 逐条走引擎真实解决逻辑（resolveConflictsBatch），二次确认后一次清场。
 * ============================================================ */

import { ConfirmDangerModal, h } from './kit'
import type { ConflictRecord } from '../core/types'
import type { PageCtx } from './contract'
import { vBtn, vBtnRow } from './v2-widgets'

export function conflictBatchBar(ctx: PageCtx, list: ConflictRecord[], onDone: () => void): HTMLElement | null {
  const { host, t } = ctx
  const open = list.filter((c) => (c.status ?? 'open') === 'open')
  if (open.length <= 1) return null
  let busy = false
  const run = (side: 'local' | 'remote'): void => {
    if (busy) return
    new ConfirmDangerModal(ctx.app, {
      heading: t('conf.batchTitle'),
      description: t(side === 'local' ? 'conf.batchConfirmLocal' : 'conf.batchConfirmRemote', { n: open.length }),
      confirmLabel: side === 'local' ? t('conf.batchKeepLocal') : t('conf.batchKeepRemote'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => {
        busy = true
        void Promise.resolve(host.engine.resolveConflictsBatch(side))
          .catch(() => 0)
          .finally(() => {
            busy = false
            onDone()
          })
      },
    }).open()
  }
  return h('div', {
    cls: 'bz-sync-conf-batch',
    children: [
      h('div', { cls: 'bz-sync-conf-batch-text', text: t('conf.batchHint', { n: open.length }) }),
      vBtnRow([
        vBtn(t('conf.batchKeepLocal'), { kind: 'default', sm: true, onClick: () => run('local') }),
        vBtn(t('conf.batchKeepRemote'), { kind: 'default', sm: true, onClick: () => run('remote') }),
      ]),
    ],
  })
}
