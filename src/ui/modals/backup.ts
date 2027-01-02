/* ============================================================
 * 备份与恢复弹窗（src/ui/modals/backup.ts）
 *
 * 立即备份（host.backupNow()）、从备份恢复（host.restoreBackup()，二次确认）；
 * 保留份数与自动备份开关写入 host.settings 并 host.saveSettings() 落盘；
 * 展示备份目录与最后备份时间。备份清单优先走宿主 listBackups()，缺省
 * 回落到 platform 层 listBackups(port, root) 直读数据根。
 *
 * 调用签名：
 *   openBackupModal(ctx, onChanged?)
 * ============================================================ */
import type { BackupFile } from '../../platform/backup-archive'
import { listBackups } from '../../platform/backup-archive'
import { backupDirOf, rootOf } from '../../platform/data-root'
import { formatBytes, formatDateTime } from '../common'
import { hostQuota } from '../quota-ui'
import type { PageCtx } from '../contract'
import {
  BzsModal,
  button,
  clear,
  ConfirmDangerModal,
  empty,
  errorBox,
  field,
  h,
  row,
  settingRow,
  skeletonLines,
  stack,
  switchControl,
} from '../kit'

type Status = 'loading' | 'error' | 'ready'
type Busy = 'backup' | 'restore' | null

export interface BackupModalOptions {
  /** 备份 / 恢复成功后的回调（页面据此刷新占用等数据）。 */
  onChanged?: () => void
}

export class BackupModal extends BzsModal {
  private readonly ctx: PageCtx
  private readonly modalOptions: BackupModalOptions
  private status: Status = 'loading'
  private backups: BackupFile[] = []
  private busy: Busy = null

  constructor(ctx: PageCtx, options: BackupModalOptions = {}) {
    super(ctx.app, { heading: ctx.t('backup.title'), size: 'md', className: 'bz-sync-v2-modal bz-sync-backup-modal' })
    this.ctx = ctx
    this.modalOptions = options
  }

  protected override fillBody(): void {
    this.renderBody()
    this.renderFooter()
    void this.loadList()
  }

  private async loadList(): Promise<void> {
    this.status = 'loading'
    this.renderBody()
    const { host } = this.ctx
    try {
      const extras = host as unknown as { listBackups?: () => Promise<BackupFile[]> }
      this.backups = extras.listBackups
        ? await extras.listBackups()
        : await listBackups(host.engine.deps.port, host.getDataRoot())
      this.status = 'ready'
    } catch {
      this.status = 'error'
    }
    this.renderBody()
    this.renderFooter()
  }

  private persist(): void {
    void this.ctx.host.saveSettings()
  }

  private commitKeep(raw: string): void {
    const { host } = this.ctx
    const q = hostQuota(host)
    const n = Number.parseInt(raw, 10)
    // 保留份数按档位封顶：高级版最多 20 份，基础版固定 3 份（设置值再大也按配额折算）
    host.settings.backupKeep = Number.isFinite(n) ? Math.min(20, Math.max(1, n)) : q.backupKeep
    this.persist()
  }

  private renderBody(): void {
    clear(this.bodyEl)
    const { host, t } = this.ctx
    const settings = host.settings
    const quota = hostQuota(host)

    /* ── 备份保留策略 ── */
    const keepField = field({
      value: String(quota.backupKeep),
      mono: true,
      type: 'number',
      onChange: () => undefined,
      onEnter: () => this.commitKeep(keepField.input.value),
    })
    keepField.input.addEventListener('blur', () => this.commitKeep(keepField.input.value))

    this.bodyEl.append(
      stack([
        settingRow({
          title: t('settings.backupAuto'),
          control: switchControl({
            checked: quota.paid ? quota.autoBackup : false,
            disabled: !quota.paid,
            onChange: (next) => {
              settings.backupAuto = next
              this.persist()
            },
          }),
        }),
        settingRow({
          title: t('settings.backupKeep'),
          control: quota.paid
            ? keepField.root
            : h('span', { cls: 'bz-sync-row-meta', text: t('quota.keepFreeVal', { n: quota.backupKeep }) }),
        }),
        quota.paid ? null : h('div', { cls: 'bz-sync-row-meta', text: t('quota.backupAutoOff') }),
      ]),
    )

    /* ── 备份目录 / 最后备份 ── */
    const dir = backupDirOf(rootOf(host.getDataRoot()))
    const last = this.backups[0]?.mtime
    this.bodyEl.append(
      h('div', { cls: 'bz-sync-backup-info' }, [
        h('div', { cls: 'bz-sync-row-title', text: t('backup.dir') }),
        h('div', { cls: 'bz-sync-row-meta bz-sync-backup-dir', text: dir }),
        typeof last === 'number' && last > 0
          ? h('div', { cls: 'bz-sync-row-meta', text: t('backup.lastBackup', { t: formatDateTime(last) }) })
          : null,
      ]),
    )

    /* ── 备份清单 ── */
    if (this.status === 'loading') {
      this.bodyEl.append(h('div', { cls: 'bz-sync-stack' }, [skeletonLines(3)]))
      return
    }

    if (this.status === 'error') {
      this.bodyEl.append(
        errorBox({
          message: t('backup.loadFailed'),
          retryLabel: t('action.retry'),
          onRetry: () => void this.loadList(),
        }),
      )
      return
    }

    if (this.backups.length === 0) {
      this.bodyEl.append(empty({ icon: 'archive', title: t('backup.empty') }))
      return
    }

    this.bodyEl.append(
      stack(
        this.backups.map((item) =>
          row({
            title: item.name,
            cls: 'bz-sync-backup-row',
            meta: [formatBytes(item.size), formatDateTime(item.mtime)].join(' · '),
            actions: [
              button('plain', {
                label: t('backup.restore'),
                disabled: this.busy !== null,
                onClick: () => this.confirmRestore(item),
              }),
            ],
          }),
        ),
      ),
    )
  }

  private renderFooter(): void {
    const { t } = this.ctx
    this.setFooter([
      button('ghost', { label: t('action.cancel'), onClick: () => this.close() }),
      button('primary', {
        label: this.busy === 'backup' ? t('backup.backingUp') : t('backup.now'),
        icon: 'upload',
        disabled: this.busy !== null,
        onClick: () => void this.backupNow(),
      }),
    ])
  }

  private async backupNow(): Promise<void> {
    if (this.busy) return
    this.busy = 'backup'
    this.renderFooter()
    try {
      await this.ctx.host.backupNow()
      this.ctx.host.toast(this.ctx.t('backup.now'), 'check')
      this.modalOptions.onChanged?.()
      await this.loadList()
    } catch (error) {
      this.ctx.host.toast(error instanceof Error ? error.message : String(error), 'x')
    } finally {
      this.busy = null
      this.renderFooter()
    }
  }

  private confirmRestore(item: BackupFile): void {
    if (this.busy) return
    const { host, t } = this.ctx
    new ConfirmDangerModal(this.ctx.app, {
      heading: t('backup.title'),
      description: t('backup.restoreConfirm'),
      confirmLabel: t('backup.restore'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => {
        this.busy = 'restore'
        this.renderBody()
        this.renderFooter()
        void host
          .restoreBackup(item.path)
          .then(() => {
            host.toast(t('backup.restore'), 'check')
            this.modalOptions.onChanged?.()
            this.close()
          })
          .catch((error: unknown) => {
            this.busy = null
            this.renderBody()
            this.renderFooter()
            host.toast(error instanceof Error ? error.message : String(error), 'x')
          })
      },
    }).open()
  }
}

/** 供壳 / 设置页直接调用：构造并打开备份与恢复弹窗。 */
export function openBackupModal(ctx: PageCtx, onChanged?: () => void): BackupModal {
  const modal = new BackupModal(ctx, { onChanged })
  ctx.openModal(modal)
  return modal
}
