/* ============================================================
 * 记录（台账）页（src/ui/pages/ledger.ts）
 *
 * 同步记录列表：动作名 / 时间 · 对端 · 字节数；按时间倒序。
 * 对应旧 LogModal 能力；不提供台账清空入口（评审 P1 #11）。
 * 数据来自 host.engine.ledgerTail()；空态 / 加载 / 错误态齐备。
 * ============================================================ */
import type { LedgerEntry } from '../../core/types'
import { formatBytes, formatDateTime } from '../common'
import type { PageCtx, PageHandle } from '../contract'
import { card, empty, errorBox, h, row, skeletonLines, stack } from '../kit'

type Status = 'loading' | 'error' | 'ready'

/** 动作 → 文案 key（新词典缺的本地/远端删除、自动合并、服务启动走旧词典兜底）。 */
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

function entryMeta(entry: LedgerEntry): string {
  const parts = [formatDateTime(entry.at)]
  if (typeof entry.bytes === 'number' && entry.bytes > 0) parts.push(formatBytes(entry.bytes))
  if (entry.path) parts.push(entry.path)
  if (entry.detail) parts.push(entry.detail)
  return parts.join(' · ')
}

export function mountLedgerPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx
  let status: Status = 'loading'
  let entries: LedgerEntry[] = []
  let errorMessage = ''

  const load = async (): Promise<void> => {
    status = 'loading'
    errorMessage = ''
    render()
    try {
      entries = (await host.engine.ledgerTail(200)).slice().reverse()
      status = 'ready'
    } catch (error) {
      status = 'error'
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    render()
  }

  const renderRow = (entry: LedgerEntry): HTMLElement => {
    const label = t(LEDGER_KEY[entry.action])
    const title = entry.peerName ? `${label} · ${entry.peerName}` : label
    return row({ title, meta: entryMeta(entry) })
  }

  const render = (): void => {
    root.replaceChildren()

    if (status === 'loading') {
      root.append(card({ children: [skeletonLines(6)] }))
      return
    }

    if (status === 'error') {
      root.append(
        card({
          children: [
            errorBox({
              message: errorMessage,
              retryLabel: t('action.retry'),
              onRetry: () => void load(),
            }),
          ],
        }),
      )
      return
    }

    root.append(
      card({
        children: [
          h('div', {
            cls: ['bz-sync-card-h', 'bz-sync-history-card-h'],
            children: [h('span', { cls: 'bz-sync-card-title', text: t('ledger.title') })],
          }),
          entries.length === 0
            ? empty({ icon: 'scroll-text', title: t('ledger.empty') })
            : stack(entries.map((entry) => renderRow(entry))),
        ],
      }),
    )
  }

  function refresh(): void {
    void load()
  }

  void load()

  return {
    destroy(): void {
      root.replaceChildren()
    },
    refresh,
  }
}
