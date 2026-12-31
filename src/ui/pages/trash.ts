/* ============================================================
 * 回收站页（src/ui/pages/trash.ts）
 *
 * 已删除条目列表：原路径 / 删除时间 / 大小；行内「还原」「彻底删除」，
 * 顶部「清空」走危险二次确认（清空与彻底删除均不可恢复）。
 * 数据来自 host.engine.listTrash()；空态 / 加载 / 错误态齐备。
 * ============================================================ */
import { formatBytes, formatDateTime } from '../common'
import type { PageCtx, PageHandle } from '../contract'
import {
  button,
  card,
  ConfirmDangerModal,
  empty,
  errorBox,
  h,
  row,
  skeletonLines,
  stack,
} from '../kit'

type Status = 'loading' | 'error' | 'ready'

interface TrashItem {
  name: string
  path: string
  size: number
  at: number
}

export function mountTrashPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx
  let status: Status = 'loading'
  let items: TrashItem[] = []
  let errorMessage = ''

  const load = async (): Promise<void> => {
    status = 'loading'
    errorMessage = ''
    render()
    try {
      items = await host.engine.listTrash()
      status = 'ready'
    } catch (error) {
      status = 'error'
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    render()
  }

  const confirmRestore = (item: TrashItem): void => {
    void host.engine
      .restoreTrash(item.name)
      .then((path) => {
        if (path) host.toast(t('trash.restored', { path }), 'check')
        refresh()
      })
      .catch((error: unknown) => {
        host.toast(error instanceof Error ? error.message : String(error), 'x')
      })
  }

  const confirmPermanent = (item: TrashItem): void => {
    new ConfirmDangerModal(ctx.app, {
      heading: t('confirm.dangerTitle'),
      description: t('trash.permanentConfirm'),
      confirmLabel: t('trash.permanent'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => {
        void host.engine.deps.store
          .remove(item.name)
          .then(() => refresh())
          .catch((error: unknown) => {
            host.toast(error instanceof Error ? error.message : String(error), 'x')
          })
      },
    }).open()
  }

  const confirmClear = (): void => {
    new ConfirmDangerModal(ctx.app, {
      heading: t('trash.title'),
      description: t('trash.clearConfirm'),
      confirmLabel: t('action.clear'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => {
        void host.engine
          .clearTrash()
          .then(() => refresh())
          .catch((error: unknown) => {
            host.toast(error instanceof Error ? error.message : String(error), 'x')
          })
      },
    }).open()
  }

  const renderRow = (item: TrashItem): HTMLElement =>
    row({
      title: item.path,
      meta: [formatDateTime(item.at), formatBytes(item.size)].join(' · '),
      actions: [
        button('plain', { label: t('trash.restore'), onClick: () => confirmRestore(item) }),
        button('ghost', { label: t('trash.permanent'), onClick: () => confirmPermanent(item) }),
      ],
    })

  const render = (): void => {
    root.replaceChildren()

    if (status === 'loading') {
      root.append(card({ children: [skeletonLines(3)] }))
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

    const headActions =
      items.length > 0
        ? [
            button('danger', {
              label: t('action.clear'),
              onClick: () => confirmClear(),
            }),
          ]
        : []

    root.append(
      card({
        children: [
          h('div', {
            cls: ['bz-sync-card-h', 'bz-sync-history-card-h'],
            children: [
              h('span', { cls: 'bz-sync-card-title', text: t('trash.title') }),
              headActions.length > 0
                ? h('div', { cls: 'bz-sync-row-actions', children: headActions })
                : null,
            ],
          }),
          items.length === 0
            ? empty({ icon: 'trash', title: t('trash.empty') })
            : stack(items.map((item) => renderRow(item))),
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
