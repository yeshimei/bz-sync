/* ============================================================
 * 版本页（src/ui/pages/versions.ts）
 *
 * 按文件分组展示历史版本：每行来源标签 + 时间 · 大小 · 来源设备；
 * 行内「预览」打开版本预览弹窗，「还原」走危险二次确认后恢复。
 * 数据全部来自 host.allVersions()；空态 / 加载 / 错误态齐备。
 * ============================================================ */
import type { VersionEntry } from '../../core/types'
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
import { openVersionPreviewModal } from '../modals/version-preview'

type Status = 'loading' | 'error' | 'ready'

/** 来源标签（新词典缺 delete 项，旧词典兜底）。 */
function sourceLabel(t: PageCtx['t'], version: VersionEntry): string {
  return t(`versions.source.${version.source}`)
}

/** 来源设备名：优先展示名 / 设备 id，缺省本机。 */
function peerLabel(t: PageCtx['t'], version: VersionEntry): string {
  const name = version.peerName?.trim() || version.peerId?.trim()
  return name ? t('versions.peer.from', { name }) : t('versions.peer.local')
}

export function mountVersionsPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx
  let status: Status = 'loading'
  let versions: VersionEntry[] = []
  let errorMessage = ''

  const load = async (): Promise<void> => {
    status = 'loading'
    errorMessage = ''
    render()
    try {
      versions = host.allVersions()
      status = 'ready'
    } catch (error) {
      status = 'error'
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    render()
  }

  /** 按路径分组，组内与组间都按时间倒序。 */
  function groupByPath(list: VersionEntry[]): Array<{ path: string; items: VersionEntry[] }> {
    const groups = new Map<string, VersionEntry[]>()
    for (const version of list) {
      const bucket = groups.get(version.path) ?? []
      bucket.push(version)
      groups.set(version.path, bucket)
    }
    return [...groups.entries()]
      .map(([path, items]) => ({
        path,
        items: items.sort((a, b) => b.at - a.at),
      }))
      .sort((a, b) => (b.items[0]?.at ?? 0) - (a.items[0]?.at ?? 0))
  }

  const confirmRestore = (version: VersionEntry): void => {
    new ConfirmDangerModal(ctx.app, {
      heading: t('confirm.dangerTitle'),
      description: t('versions.confirm'),
      confirmLabel: t('action.restore'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => {
        void host
          .restoreVersion(version.path, version.hash)
          .then(() => {
            host.toast(t('versions.restored', { path: version.path }), 'check')
            refresh()
          })
          .catch((error: unknown) => {
            const code = error instanceof Error ? error.message : String(error)
            host.toast(t('versions.error.restoreFailed', { e: code }), 'x')
          })
      },
    }).open()
  }

  const renderVersionRow = (version: VersionEntry): HTMLElement =>
    row({
      title: sourceLabel(t, version),
      meta: [formatDateTime(version.at), formatBytes(version.size), peerLabel(t, version)]
        .filter(Boolean)
        .join(' · '),
      actions: [
        button('ghost', {
          label: t('action.preview'),
          onClick: () => openVersionPreviewModal(ctx, { version, onRestored: refresh }),
        }),
        button('plain', { label: t('action.restore'), onClick: () => confirmRestore(version) }),
      ],
    })

  const render = (): void => {
    root.replaceChildren()

    if (status === 'loading') {
      root.append(card({ children: [skeletonLines(4)] }))
      return
    }

    if (status === 'error') {
      root.append(
        card({
          children: [
            errorBox({
              message: errorMessage || t('versions.error.restoreFailed', { e: 'unknown' }),
              retryLabel: t('action.retry'),
              onRetry: () => void load(),
            }),
          ],
        }),
      )
      return
    }

    if (versions.length === 0) {
      root.append(card({ children: [empty({ icon: 'history', title: t('versions.empty') })] }))
      return
    }

    const groups = groupByPath(versions)
    root.append(
      ...groups.map((group) =>
        card({
          children: [
            h('div', {
              cls: ['bz-sync-card-h', 'bz-sync-history-card-h'],
              children: [
                h('span', {
                  cls: ['bz-sync-card-title', 'bz-sync-version-path'],
                  text: group.path,
                }),
              ],
            }),
            stack(group.items.map((item) => renderVersionRow(item))),
          ],
        }),
      ),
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
