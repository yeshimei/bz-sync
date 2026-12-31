/* ============================================================
 * 更新日志弹窗（src/ui/modals/changelog.ts）
 *
 * 四态：正常 / 加载中 / 失败 / 空。数据来自 host.changelog()；
 * 加载态与重试由宿主可选方法 changelogStatus() / refreshChangelog()
 * 提供（未接线时退化为：有列表即正常，空列表即空态）。
 *
 * 调用签名：
 *   openChangelogModal(ctx, opts?) → ChangelogModal
 *   opts.onReloaded?()：重试成功后回调（页面据此刷新）
 * ============================================================ */

import { BzsModal, button, clear, empty, errorBox, h, skeletonLines, stack } from '../kit'
import type { PageCtx } from '../contract'
import type { ChangelogRelease, ChangelogStatus, L10nText } from '../../data/changelog'
import { currentLocale } from '../../i18n'

/** 宿主可选扩展面（主线程接线；未提供时走兜底分支）。 */
interface ChangelogHostExtras {
  changelogStatus?: () => ChangelogStatus
  refreshChangelog?: () => Promise<boolean>
}

type ChangelogView = 'loading' | 'failed' | 'empty' | 'normal'

export interface ChangelogOptions {
  /** 重试成功后回调。 */
  onReloaded?: () => void
}

function l10nText(text: L10nText): string {
  return currentLocale() === 'en' ? text.en || text.zh : text.zh
}

export class ChangelogModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly opts: ChangelogOptions
  private reloading = false

  constructor(ctx: PageCtx, options?: ChangelogOptions) {
    super(ctx.app, { heading: ctx.t('changelog.title'), size: 'lg', sheet: true, sheetKind: 'changelog', className: 'bz-sync-v2-modal bz-sync-changelog-modal' })
    this.ctx = ctx
    this.opts = options ?? {}
  }

  private extras(): ChangelogHostExtras {
    return this.ctx.host
  }

  private resolveView(items: ChangelogRelease[]): ChangelogView {
    const status = this.extras().changelogStatus?.()
    if (status === 'loading') return 'loading'
    if (status === 'failed') return 'failed'
    if (items.length === 0) return 'empty'
    return 'normal'
  }

  protected override fillBody(): void {
    this.renderBody()
    this.renderFooter()
  }

  private renderBody(): void {
    clear(this.bodyEl)
    const t = this.ctx.t
    const items = this.ctx.host.changelog()
    const view = this.resolveView(items)

    if (view === 'loading') {
      this.bodyEl.append(skeletonLines(4))
      return
    }

    if (view === 'failed') {
      this.bodyEl.append(
        errorBox({
          message: t('changelog.error'),
          retryLabel: t('action.retry'),
          onRetry: () => void this.retry(),
        }),
      )
      return
    }

    if (view === 'empty') {
      this.bodyEl.append(empty({ icon: 'clock', title: t('changelog.empty') }))
      return
    }

    this.bodyEl.append(stack(items.map((release) => this.renderRelease(release))))
  }

  private renderRelease(release: ChangelogRelease): HTMLElement {
    const blocks = release.blocks.map((block) => {
      if (block.type === 'link') {
        return button('plain', {
          label: l10nText(block.text),
          icon: 'external',
          onClick: () => this.ctx.host.openLink(block.href),
        })
      }
      return h('div', { cls: 'bz-sync-release-block', text: l10nText(block.text) })
    })

    return h('div', {
      cls: 'bz-sync-release',
      children: [
        h('div', {
          cls: 'bz-sync-release-head',
          children: [
            h('div', { cls: 'bz-sync-row-title', text: release.version }),
            release.date ? h('div', { cls: 'bz-sync-row-meta', text: release.date }) : null,
          ],
        }),
        blocks.length ? h('div', { cls: 'bz-sync-release-blocks' }, blocks) : null,
      ],
    })
  }

  private renderFooter(): void {
    this.setFooter([
      button('ghost', { label: this.ctx.t('action.close'), onClick: () => this.close() }),
    ])
  }

  private async retry(): Promise<void> {
    if (this.reloading) return
    const refresh = this.extras().refreshChangelog
    if (!refresh) {
      this.ctx.host.toast(this.ctx.t('changelog.error'), 'alert')
      return
    }
    this.reloading = true
    const ok = await refresh()
    this.reloading = false
    if (ok) this.opts.onReloaded?.()
    this.renderBody()
  }
}

/** 供壳 / 其他页面直接调用：构造并打开更新日志弹窗。 */
export function openChangelogModal(ctx: PageCtx, options?: ChangelogOptions): ChangelogModal {
  const modal = new ChangelogModal(ctx, options)
  ctx.openModal(modal)
  return modal
}
