/* ============================================================
 * bz sync · 首次同步前「体积预检」弹窗
 *
 * 进入某个直连存储第一次同步前，只读统计：将上传多少文件/多大、最大文件、前 5 大目录；
 * 用户可在此设该存储的容量预算（如坚果云 3 GB）、一键排除大目录、看清被单文件上限跳过的量。
 * 确认 → 保存预算 + 记录 preflightAt → 才开始真正同步；取消/关闭 → 本轮不开始。
 * ============================================================ */

import type { App } from 'obsidian'

import type { StorageConfig } from '../../core/types'
import { formatBytes } from '../common'
import type { PageCtx } from '../contract'
import { h } from '../kit/h'
import { BzsModal } from '../kit/modal'
import { normalizeFolderPath } from './folder-pick'

export type PreflightDone = (ok: boolean) => void

export class StoragePreflightModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly cfg: StorageConfig
  private readonly onDone: PreflightDone
  private done = false
  private loading = true
  private failed = false
  private quotaGBDraft: string
  private preview: Awaited<ReturnType<NonNullable<PageCtx['host']['previewStorageUpload']>>> | null = null

  constructor(app: App, ctx: PageCtx, cfg: StorageConfig, onDone: PreflightDone) {
    super(app, {
      heading: ctx.t('preflight.heading', { name: cfg.name }),
      size: 'md',
      closable: true,
      className: 'bz-sync-v2-modal bz-sync-preflight-modal',
    })
    this.ctx = ctx
    this.cfg = cfg
    this.onDone = onDone
    const quotaMB = typeof cfg.quotaMB === 'number' && Number.isFinite(cfg.quotaMB) && cfg.quotaMB > 0 ? cfg.quotaMB : undefined
    this.quotaGBDraft = quotaMB !== undefined ? formatGBDraft(quotaMB) : ''
  }

  protected override fillBody(): void {
    this.renderBody()
  }

  override onOpen(): void {
    super.onOpen()
    this.renderFooter()
    void this.loadPreview()
  }

  override onClose(): void {
    super.onClose()
    if (!this.done) {
      this.done = true
      this.onDone(false)
    }
  }

  private finish(ok: boolean): void {
    if (this.done) return
    this.done = true
    this.close()
    this.onDone(ok)
  }

  private async loadPreview(): Promise<void> {
    this.loading = true
    this.failed = false
    this.renderBody()
    try {
      const preview = this.ctx.host.previewStorageUpload
        ? await this.ctx.host.previewStorageUpload(this.cfg.id)
        : null
      if (preview) {
        this.preview = preview
      } else {
        this.failed = true
      }
    } catch {
      this.failed = true
    } finally {
      this.loading = false
      this.renderBody()
      this.renderFooter()
    }
  }

  private parseQuotaMB(): number | undefined {
    const text = this.quotaGBDraft.trim().replace(',', '.')
    if (!text) return undefined
    const gb = Number(text)
    if (!Number.isFinite(gb) || gb <= 0) return undefined
    return Math.max(1, Math.round(gb * 1024))
  }

  private renderFooter(): void {
    const t = this.ctx.t
    const disabled = this.loading
    const startBtn = h('button', {
      cls: ['bz-sync-btn bz-sync-v-btn', 'bz-sync-v-primary', disabled ? 'is-disabled' : ''],
      attr: { type: 'button', 'data-bz-preflight-start': '1', ...(disabled ? { disabled: 'true' } : {}) },
      text: t('preflight.start'),
      events: {
        click: () => {
          if (disabled) return
          void this.confirm()
        },
      },
    })
    this.setFooter([
      h('button', {
        cls: 'bz-sync-btn bz-sync-v-btn',
        attr: { type: 'button' },
        text: t('action.cancel'),
        events: { click: () => this.finish(false) },
      }),
      startBtn,
    ])
  }

  private async confirm(): Promise<void> {
    if (this.done) return
    const quotaMB = this.parseQuotaMB()
    try {
      await this.ctx.host.confirmStoragePreflight?.(this.cfg.id, quotaMB)
    } catch {
      /* 保存失败仍允许进入同步流程；未记录确认时下次手动同步会再弹 */
    }
    this.finish(true)
  }

  private async excludeFolder(path: string): Promise<void> {
    const normalized = normalizeFolderPath(path)
    if (!normalized) return
    const folders = this.ctx.host.settings.excludeFolders ?? []
    if (!folders.map(normalizeFolderPath).includes(normalized)) {
      this.ctx.host.settings.excludeFolders = [...folders, normalized]
    }
    try {
      await this.ctx.host.saveSettings()
    } catch {
      /* 保存失败仅提示，不影响预检重算 */
    }
    await this.loadPreview()
  }

  private renderBody(): void {
    const t = this.ctx.t
    const children: Array<HTMLElement | null> = []

    if (this.loading) {
      children.push(h('div', { cls: 'bz-sync-preflight-status', text: t('preflight.loading') }))
    } else if (this.failed || !this.preview) {
      children.push(h('div', { cls: 'bz-sync-preflight-status bz-sync-preflight-error', text: t('preflight.failed') }))
    } else {
      const p = this.preview
      children.push(
        h('div', { cls: 'bz-sync-preflight-summary', text: t('preflight.summary', { n: p.files, size: formatBytes(p.bytes) }) }),
      )
      if (p.files === 0) {
        children.push(h('div', { cls: 'bz-sync-preflight-muted', text: t('preflight.empty') }))
      }
      if (p.largest) {
        children.push(
          h('div', {
            cls: 'bz-sync-preflight-line',
            text: t('preflight.largest', { path: p.largest.path, size: formatBytes(p.largest.size) }),
          }),
        )
      }
      if (p.skippedLargeCount > 0) {
        children.push(
          h('div', {
            cls: 'bz-sync-preflight-line bz-sync-preflight-warn',
            text: t('preflight.skipped', { n: p.skippedLargeCount, size: formatBytes(p.skippedLargeBytes) }),
          }),
        )
      }
      if (typeof p.usedBytes === 'number') {
        children.push(h('div', { cls: 'bz-sync-preflight-muted', text: t('preflight.used', { used: formatBytes(p.usedBytes) }) }))
      }

      // 前 5 大目录：可一键加入排除
      if (p.topFolders.length > 0) {
        const existing = new Set((this.ctx.host.settings.excludeFolders ?? []).map(normalizeFolderPath))
        const rows = p.topFolders.map((folder) => {
          const isRootFiles = folder.path === '/'
          const already = existing.has(folder.path)
          return h('div', { cls: 'bz-sync-preflight-folder' }, [
            h('span', { cls: 'bz-sync-preflight-folder-path', text: folder.path }),
            h('span', { cls: 'bz-sync-preflight-folder-size', text: formatBytes(folder.bytes) }),
            isRootFiles
              ? h('span', { cls: 'bz-sync-preflight-muted', text: t('preflight.rootFiles') })
              : already
                ? h('span', { cls: 'bz-sync-preflight-muted', text: t('preflight.excluded') })
                : h('button', {
                    cls: 'bz-sync-btn bz-sync-v-btn',
                    attr: { type: 'button', 'data-bz-preflight-exclude': folder.path },
                    text: t('preflight.exclude'),
                    events: { click: () => void this.excludeFolder(folder.path) },
                  }),
          ])
        })
        children.push(
          h('div', { cls: 'bz-sync-preflight-section' }, [
            h('div', { cls: 'bz-sync-preflight-label', text: t('preflight.topFolders') }),
            ...rows,
          ]),
        )
      }

      // 容量预算 + 超线提醒
      const quotaMB = this.parseQuotaMB()
      if (quotaMB !== undefined) {
        const limitBytes = quotaMB * 1024 * 1024
        const budget = Math.floor(limitBytes * 0.9)
        const used = p.usedBytes ?? 0
        if (used + p.bytes > budget) {
          children.push(h('div', { cls: 'bz-sync-preflight-warn', text: t('preflight.warnOver', { limit: formatBytes(limitBytes) }) }))
        }
      }
    }

    // 容量上限输入（GB）
    const input = h('input', {
      cls: 'bz-sync-preflight-input',
      attr: {
        type: 'text',
        id: 'bz-sync-preflight-quota',
        inputmode: 'decimal',
        placeholder: t('preflight.quotaPlaceholder'),
        value: this.quotaGBDraft,
      },
      events: {
        input: () => {
          this.quotaGBDraft = input.value
        },
        change: () => {
          this.quotaGBDraft = input.value
          this.renderBody()
        },
      },
    })
    children.push(
      h('div', { cls: 'bz-sync-preflight-section' }, [
        h('label', { cls: 'bz-sync-preflight-label', attr: { for: 'bz-sync-preflight-quota' }, text: t('preflight.quotaLabel') }),
        input,
      ]),
      h('div', { cls: 'bz-sync-preflight-note', text: t('preflight.note') }),
    )

    this.bodyEl.replaceChildren(...(children.filter(Boolean) as HTMLElement[]))
  }
}

function formatGBDraft(quotaMB: number): string {
  const gb = quotaMB / 1024
  return Number.isInteger(gb) ? String(gb) : String(Math.round(gb * 100) / 100)
}
