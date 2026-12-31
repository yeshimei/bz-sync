/* ============================================================
 * 版本预览弹窗（src/ui/modals/version-preview.ts）
 *
 * 展示某个历史版本的来源/时间与只读内容预览；「还原」先走危险二次确认，
 * 确认后调用 host.restoreVersion()。预览内容来自 host.previewVersion()。
 *
 * 调用签名：
 *   openVersionPreviewModal(ctx, { version, onRestored? })
 * ============================================================ */
import type { VersionEntry } from '../../core/types'
import type { VersionPreview } from '../../core/version-preview'
import { formatBytes, formatDateTime } from '../common'
import { dcodeBox, renderMarkdownSafe } from '../desktop-kit'
import type { PageCtx } from '../contract'
import {
  BzsModal,
  button,
  clear,
  ConfirmDangerModal,
  h,
  skeletonLines,
} from '../kit'

export interface VersionPreviewOptions {
  version: VersionEntry
  /** 恢复成功后的回调（页面据此刷新列表）。 */
  onRestored?: () => void
}

type PreviewStatus = 'loading' | 'error' | 'ready'

export class VersionPreviewModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly modalOptions: VersionPreviewOptions
  private status: PreviewStatus = 'loading'
  private preview: VersionPreview | null = null
  private currentText: string | null = null
  private restoring = false

  constructor(ctx: PageCtx, options: VersionPreviewOptions) {
    super(ctx.app, { heading: ctx.t('versionPreview.title'), size: 'md', fullMobile: true, className: 'bz-sync-v2-modal bz-sync-v2-form-modal bz-sync-verpreview-modal' })
    this.ctx = ctx
    this.modalOptions = options
  }

  protected override fillBody(): void {
    this.renderBody()
    this.renderFooter()
    void this.loadPreview()
  }

  private async loadPreview(): Promise<void> {
    try {
      this.preview = await this.ctx.host.previewVersion(this.modalOptions.version.hash)
      if (!this.ctx.host.isMobile && this.preview?.kind === 'text') {
        try {
          const vault = this.ctx.app?.vault as unknown as { getAbstractFileByPath?: (p: string) => unknown; cachedRead?: (f: unknown) => Promise<string> } | undefined
          const file = vault?.getAbstractFileByPath?.(this.modalOptions.version.path)
          this.currentText = vault?.cachedRead && file ? await vault.cachedRead(file) : null
        } catch {
          this.currentText = null
        }
      }
      this.status = 'ready'
    } catch {
      this.status = 'error'
    }
    this.renderBody()
    this.renderFooter()
  }

  private sourceLabel(): string {
    const { version } = this.modalOptions
    return this.ctx.t(`versions.source.${version.source}`)
  }

  private renderBody(): void {
    clear(this.bodyEl)
    const { t } = this.ctx
    const { version } = this.modalOptions

    const meta = [version.path, formatDateTime(version.at), this.sourceLabel()]
      .filter(Boolean)
      .join(' · ')
    this.bodyEl.append(
      h('div', { cls: 'bz-sync-preview-meta', text: meta }),
    )

    if (this.status === 'loading') {
      this.bodyEl.append(h('div', { cls: 'bz-sync-preview-col' }, [skeletonLines(4)]))
      return
    }

    if (this.status === 'error' || !this.preview) {
      this.bodyEl.append(
        h('div', { cls: 'bz-sync-preview-col', text: t('versions.preview.missing') }),
      )
      return
    }

    const preview = this.preview
    if (preview.kind === 'missing') {
      this.bodyEl.append(h('div', { cls: 'bz-sync-preview-col', text: t('versions.preview.missing') }))
      return
    }
    if (preview.kind === 'empty') {
      this.bodyEl.append(h('div', { cls: 'bz-sync-preview-col', text: t('versions.preview.empty') }))
      return
    }
    if (preview.kind === 'binary') {
      this.bodyEl.append(
        h('div', {
          cls: 'bz-sync-preview-col',
          text: t('versions.preview.binary', { size: formatBytes(preview.bytes) }),
        }),
      )
      return
    }

    if (!this.ctx.host.isMobile) {
      const prevCol = h('div', { cls: 'bz-sync-ver-mdcol' }, [h('div', { cls: 'bz-sync-mdbox-h', text: t('ui2.dsnapshotContent') }), h('div', { cls: 'bz-sync-ver-plain bz-sync-mdbox' }, [renderMarkdownSafe(preview.text)])])
      const rightCol = this.currentText !== null ? dcodeBox(t('ui2.dcurrentVersion'), this.currentText) : dcodeBox(t('ui2.dsnapshotRaw'), preview.text)
      this.bodyEl.append(h('div', { cls: 'bz-sync-ver-split' }, [prevCol, h('div', { cls: 'bz-sync-ver-diffcol' }, [rightCol])]))
    } else {
      this.bodyEl.append(
        h('div', { cls: 'bz-sync-preview-col' }, [
          h('pre', { cls: 'bz-sync-preview-pre', text: preview.text }),
          preview.truncated
            ? h('div', { cls: 'bz-sync-row-meta', text: t('versions.preview.truncated') })
            : null,
        ]),
      )
    }
  }

  private renderFooter(): void {
    const { t } = this.ctx
    this.setFooter([
      button('ghost', { label: t('action.cancel'), onClick: () => this.close() }),
      button('primary', {
        label: t('versionPreview.restore'),
        disabled: this.status !== 'ready' || this.restoring,
        onClick: () => this.confirmRestore(),
      }),
    ])
  }

  private confirmRestore(): void {
    if (this.restoring) return
    const { host, t } = this.ctx
    const { version } = this.modalOptions
    new ConfirmDangerModal(this.ctx.app, {
      heading: t('confirm.dangerTitle'),
      description: t('versions.confirm'),
      confirmLabel: t('action.restore'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => {
        this.restoring = true
        this.renderFooter()
        void host
          .restoreVersion(version.path, version.hash)
          .then(() => {
            host.toast(t('versions.restored', { path: version.path }), 'check')
            this.close()
            this.modalOptions.onRestored?.()
          })
          .catch((error: unknown) => {
            this.restoring = false
            this.renderFooter()
            host.toast(
              t('versions.error.restoreFailed', { e: error instanceof Error ? error.message : String(error) }),
              'x',
            )
          })
      },
    }).open()
  }
}

/** 供壳 / 其他页面直接调用：构造并打开版本预览弹窗。 */
export function openVersionPreviewModal(
  ctx: PageCtx,
  options: VersionPreviewOptions,
): VersionPreviewModal {
  const modal = new VersionPreviewModal(ctx, options)
  ctx.openModal(modal)
  return modal
}
