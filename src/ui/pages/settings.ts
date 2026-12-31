import { formatDateTime } from '../common'
import { hubErrorI18nKey } from '../../platform/hub-client'
/* ============================================================
 * bz sync · 设置页
 *
 * 分组：本机 / 同步范围 / 网络与服务 / 数据与备份 / 保留策略 / 高级 / 关于与维护。
 * 每个开关/输入都绑 host.settings 真实字段并经 host.saveSettings() 落盘；
 * 危险动作（切换数据根、恢复默认）走二次确认。
 * ============================================================ */
import { DEFAULT_PORT } from '../../core/settings'
import type { Settings } from '../../core/types'
import type { PageCtx, PageHandle } from '../contract'
import {
  button,
  card,
  cardHeader,
  ConfirmDangerModal,
  field,
  h,
  row,
  settingRow,
  stack,
  switchControl,
} from '../kit'
import { openBackupModal } from '../modals/backup'
import { StorageEditModal, StorageSpaceModal } from '../modals/storage'
import { HubModal } from '../modals/hub'
import { storageEndpointLabel, storageErrorText } from '../storage-ui'

/** 开关提交：写字段 → 落盘 → 可选回调（重启服务等）。 */
type SwitchCommit = (key: keyof Settings, after?: () => void) => (next: boolean) => void

/** 数字字段提交：坏值回落 fallback，按 [min, max] 裁剪。 */
type NumberCommit = (key: keyof Settings, min: number, max: number, fallback: number) => (raw: string) => void

/** 多行文本字段提交：换行 / 逗号 / 分号切分，去空。 */
type LinesCommit = (key: 'excludeFolders' | 'p2pRelayUrls') => (raw: string) => void

function textareaField(value: string, onCommit: (raw: string) => void, placeholder?: string): HTMLElement {
  const area: HTMLTextAreaElement = h('textarea', {
    cls: ['bz-sync-input', 'bz-sync-settings-textarea'],
    attr: placeholder ? { placeholder } : {},
    events: {
      keydown: (event) => {
        if ((event as KeyboardEvent).key === 'Enter') onCommit(area.value)
      },
      blur: () => onCommit(area.value),
    },
  })
  area.value = value
  return area
}

export function mountSettingsPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx
  const settings = host.settings

  const persist = (): void => {
    void host.saveSettings()
  }

  const toggle: SwitchCommit = (key, after) => (next) => {
    ;(settings as Record<keyof Settings, unknown>)[key] = next
    persist()
    after?.()
  }

  const commitNumber: NumberCommit = (key, min, max, fallback) => (raw) => {
    const n = Number.parseInt(raw, 10)
    ;(settings as Record<keyof Settings, unknown>)[key] = Number.isFinite(n)
      ? Math.min(max, Math.max(min, n))
      : fallback
    persist()
  }

  const commitLines: LinesCommit = (key) => (raw) => {
    settings[key] = raw
      .split(/[\n,;；、]/)
      .map((item) => item.trim())
      .filter(Boolean)
    persist()
  }

  const textInput = (value: string, onCommit: (raw: string) => void, mono = false): HTMLElement => {
    const f = field({
      value,
      mono,
      onChange: () => undefined,
      onEnter: () => onCommit(f.input.value),
    })
    f.input.addEventListener('blur', () => onCommit(f.input.value))
    return f.root
  }

  const numberInput = (value: number, onCommit: (raw: string) => void): HTMLElement => {
    const f = field({
      value: String(value),
      mono: true,
      type: 'number',
      onChange: () => undefined,
      onEnter: () => onCommit(f.input.value),
    })
    f.input.addEventListener('blur', () => onCommit(f.input.value))
    return f.root
  }

  /* ── 数据根：切换走二次确认；打开入口优先宿主方法，兜底工作区打开库内路径 ── */
  const openDataRoot = (): void => {
    const opener = (host as { openDataRootFolder?: () => void }).openDataRootFolder
    if (opener) {
      opener()
      return
    }
    void ctx.app.workspace.openLinkText(host.getDataRoot(), '', false)
  }

  const commitDataRoot = (raw: string): void => {
    const next = raw.trim()
    if (next === host.getDataRoot()) return
    new ConfirmDangerModal(ctx.app, {
      heading: t('confirm.dangerTitle'),
      description: t('settings.dataRootConfirm', { path: next || t('settings.dataRootDefault') }),
      confirmLabel: t('action.confirm'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => {
        void host.setDataRoot(next).then(() => {
          host.toast(t('settings.dataRootSaved'))
          render()
        })
      },
    }).open()
  }

  /* ── 备份与恢复：打开 C 批次提供的 BackupModal ── */
  const openBackup = (): void => {
    openBackupModal(ctx)
  }

  const resetSettings = (): void => {
    new ConfirmDangerModal(ctx.app, {
      heading: t('confirm.dangerTitle'),
      description: t('settings.resetConfirm'),
      confirmLabel: t('action.confirm'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => {
        const resetter = (host as { resetSettings?: () => Promise<void> | void }).resetSettings
        if (resetter) void Promise.resolve(resetter()).then(() => render())
      },
    }).open()
  }

  const restartServer = (): void => {
    void host.restartServer()
  }

  const render = (): void => {
    root.replaceChildren()
    root.classList.add('bz-sync-settings-page')

    /* 本机 */
    const localCard = card({
      children: [
        h('div', { cls: 'bz-sync-card-title', text: t('settings.local') }),
        stack([
          settingRow({
            title: t('settings.deviceName'),
            control: textInput(settings.deviceName, (raw) => {
              settings.deviceName = raw.trim() || settings.deviceName
              persist()
            }),
          }),
          settingRow({
            title: t('settings.statusbar'),
            control: switchControl({ checked: settings.showStatusBar, onChange: toggle('showStatusBar') }),
          }),
          settingRow({
            title: t('settings.encrypt'),
            control: switchControl({ checked: settings.encryption, onChange: toggle('encryption') }),
          }),
        ]),
      ],
    })

    /* 同步范围 */
    const scopeCard = card({
      children: [
        h('div', { cls: 'bz-sync-card-title', text: t('settings.scope') }),
        stack([
          settingRow({
            title: t('settings.exclude'),
            desc: t('settings.scope.excludeDesc'),
            control: textareaField(settings.excludeFolders.join('\n'), commitLines('excludeFolders'), 'notes/archive'),
          }),
          settingRow({
            title: t('settings.maxFileMB'),
            control: numberInput(settings.maxFileMB, commitNumber('maxFileMB', 1, 512, 64)),
          }),
          settingRow({
            title: t('settings.scope.data'),
            desc: t('settings.scope.dataDesc'),
            control: switchControl({ checked: settings.syncBillData, onChange: toggle('syncBillData') }),
          }),
          settingRow({
            title: t('settings.scope.reload'),
            desc: t('settings.scope.reloadDesc'),
            control: switchControl({ checked: settings.autoReloadBill, onChange: toggle('autoReloadBill') }),
          }),
        ]),
      ],
    })

    /* 网络与服务 */
    const networkCard = card({
      children: [
        h('div', { cls: 'bz-sync-card-title', text: t('settings.network') }),
        stack([
          settingRow({
            title: t('settings.server.enable'),
            desc: t('settings.server.enableDesc'),
            control: switchControl({
              checked: settings.serverEnabled,
              onChange: toggle('serverEnabled', restartServer),
            }),
          }),
          settingRow({
            title: t('settings.server.ws'),
            desc: t('settings.server.wsDesc'),
            control: switchControl({ checked: settings.wsEnabled, onChange: toggle('wsEnabled', restartServer) }),
          }),
          settingRow({
            title: t('settings.server.discovery'),
            desc: t('settings.server.discoveryDesc'),
            control: switchControl({
              checked: settings.discoveryEnabled,
              onChange: toggle('discoveryEnabled', restartServer),
            }),
          }),
          settingRow({
            title: t('settings.server.port'),
            desc: host.serverError ?? undefined,
            control: numberInput(settings.port, commitNumber('port', 1024, 65535, DEFAULT_PORT)),
          }),
          settingRow({
            title: t('settings.scope.auto'),
            desc: t('settings.scope.autoDesc'),
            control: switchControl({ checked: settings.autoSync, onChange: toggle('autoSync') }),
          }),
          settingRow({
            title: t('settings.scope.interval'),
            control: numberInput(settings.syncIntervalSec, commitNumber('syncIntervalSec', 10, 3600, 30)),
          }),
          settingRow({
            title: t('settings.p2p.autoReconnect'),
            desc: t('settings.p2p.autoReconnectDesc'),
            control: switchControl({ checked: settings.p2pAutoReconnect, onChange: toggle('p2pAutoReconnect') }),
          }),
          settingRow({
            title: t('settings.p2p.relayUrls'),
            desc: t('settings.p2p.relayUrlsDesc'),
            control: textareaField(settings.p2pRelayUrls.join('\n'), commitLines('p2pRelayUrls'), 'wss://…'),
          }),
        ]),
      ],
    })


    /* 直连存储（WebDAV / S3） */
    const storageCard = card({
      cls: 'bz-sync-storage-card',
      children: [
        cardHeader(t('storage.heading'), [
          button('ink', {
            label: t('storage.addWebdav'),
            icon: 'plus',
            onClick: () => new StorageEditModal(host, null, render).open(),
          }),
          button('plain', {
            label: t('storage.addS3'),
            onClick: () => new StorageEditModal(host, null, render, 's3').open(),
          }),
        ]),
        stack([
          h('div', { cls: 'bz-sync-row-meta', text: t('storage.desc') }),
          ...((settings.storages ?? []).length === 0
            ? [h('div', { cls: 'bz-sync-row-meta', text: t('storage.empty') })]
            : (settings.storages ?? []).map((cfg) => {
                const stItem = (host.engine.status().storages ?? []).find((item) => item.storage.id === cfg.id)
                const metaParts = [
                  storageEndpointLabel(cfg),
                  cfg.spaceCode ? t('storage.space') : t('storage.err.space'),
                  cfg.lastSyncAt ? t('storage.lastSuccess') : t('storage.neverSynced'),
                  ...(stItem?.devices.length ? [t('storage.devices', { n: stItem.devices.length })] : []),
                ]
                if (cfg.lastError) metaParts.push(t('storage.lastError', { e: storageErrorText(t, cfg.lastError) }))
                return row({
                  title: cfg.name || cfg.endpoint,
                  meta: metaParts.filter(Boolean).join(' · '),
                  actions: [
                    button('plain', {
                      label: t('storage.test'),
                      onClick: () => void host.testStorage?.(cfg.id).then((r) => {
                        if (r && !r.ok) host.notify(t('storage.testFailed', { e: storageErrorText(t, r.code) }), 6000)
                        render()
                      }),
                    }),
                    button('plain', {
                      label: t('storage.sync'),
                      onClick: () => void host.syncStorage?.(cfg.id).then(() => render()),
                    }),
                    button('ink', {
                      label: t('storage.space'),
                      onClick: () => new StorageSpaceModal(host, cfg.id, render).open(),
                    }),
                    button('plain', {
                      label: t('storage.edit'),
                      onClick: () => new StorageEditModal(host, cfg, render).open(),
                    }),
                    button('danger', {
                      label: t('storage.remove'),
                      onClick: () => {
                        new ConfirmDangerModal(ctx.app, {
                          heading: t('confirm.dangerTitle'),
                          description: cfg.name || cfg.endpoint,
                          confirmLabel: t('storage.remove'),
                          cancelLabel: t('action.cancel'),
                          onConfirm: () => void host.removeStorage?.(cfg.id).then(() => render()),
                        }).open()
                      },
                    }),
                  ],
                })
              })),
          h('div', { cls: 'bz-sync-row-meta', text: t('storage.localOnlyHint') }),
        ]),
      ],
    })


    /* Hub 中继与网络 */
    const hubStatus = host.hubStatus?.()
    let hubUrlDraft = hubStatus?.hubUrl || settings.hub?.hubUrl || settings.hubServerUrl || ''
    const hubCard = card({
      children: [
        h('div', { cls: 'bz-sync-card-title', text: t('hub.heading') }),
        stack([
          h('div', { cls: 'bz-sync-row-meta', text: t('hub.desc') }),
          field({
            label: t('hub.field.hubUrl'),
            value: hubUrlDraft,
            placeholder: t('hub.field.hubUrlPlaceholder'),
            mono: true,
            onChange: (v) => (hubUrlDraft = v),
          }).root,
          h('div', { cls: 'bz-sync-settings-actions' }, [
            button('plain', {
              label: t('hub.action.test'),
              onClick: () => void host.testHub?.(hubUrlDraft).then((r) => {
                if (r?.ok) host.notify(t('hub.test.ok', { version: r.version || '1' }))
                else host.notify(t(hubErrorI18nKey(r?.code ?? 'network')), 6000)
              }),
            }),
            button('ink', {
              label: t('hub.action.open'),
              onClick: () => new HubModal(host, render).open(),
            }),
          ]),
          hubStatus && hubStatus.configured
            ? row({
                title: t('hub.status.connected'),
                meta: [
                  hubStatus.vaultId,
                  hubStatus.lastSyncAt ? formatDateTime(hubStatus.lastSyncAt) : t('storage.neverSynced'),
                  hubStatus.lastError ? t(hubErrorI18nKey(hubStatus.lastError), { code: hubStatus.lastError }) : '',
                ].filter(Boolean).join(' · '),
                actions: [
                  button('plain', {
                    label: hubStatus.syncing ? t('hub.action.syncing') : t('hub.action.sync'),
                    onClick: () => void host.syncHubNow?.().then(() => render()),
                  }),
                ],
              })
            : h('div', { cls: 'bz-sync-row-meta', text: t('hub.status.notConfigured') }),
          ...(settings.hub
            ? [
                settingRow({
                  title: t('hub.autoSync'),
                  desc: t('hub.autoSyncDesc'),
                  control: switchControl({
                    checked: settings.hub.autoSync,
                    onChange: (next) => {
                      if (settings.hub) settings.hub.autoSync = next
                      void host.saveSettings().then(() => render())
                    },
                  }),
                }),
              ]
            : []),
          h('div', { cls: 'bz-sync-row-meta', text: t('hub.localOnly') }),
        ]),
      ],
    })

    /* 数据与备份 */
    const rootPath = host.getDataRoot()
    const dataCard = card({
      children: [
        h('div', { cls: 'bz-sync-card-title', text: t('settings.data') }),
        stack([
          h('div', { cls: 'bz-sync-set-row' }, [
            h('div', {
              cls: 'bz-sync-row-main',
              children: [
                h('div', { cls: 'bz-sync-row-title', text: t('settings.dataRoot') }),
                h('div', { cls: 'bz-sync-row-meta bz-sync-settings-root-path', text: rootPath }),
              ],
            }),
            h('div', {
              cls: 'bz-sync-row-actions',
              children: [
                textInput(rootPath, commitDataRoot, true),
                button('ink', { label: t('action.open'), icon: 'folder-open', onClick: openDataRoot }),
              ],
            }),
          ]),
          settingRow({
            title: t('settings.backupAuto'),
            control: switchControl({ checked: settings.backupAuto, onChange: toggle('backupAuto') }),
          }),
          settingRow({
            title: t('settings.backupKeep'),
            control: numberInput(settings.backupKeep, commitNumber('backupKeep', 1, 1000, 20)),
          }),
          h('div', {
            cls: 'bz-sync-settings-actions',
            children: [
              button('ink', { label: t('backup.title'), icon: 'upload', onClick: openBackup }),
              button('plain', {
                label: t('backup.now'),
                icon: 'cloud-download',
                onClick: () => {
                  void host.backupNow().then(() => host.toast(t('backup.now')))
                },
              }),
            ],
          }),
        ]),
      ],
    })

    /* 保留策略 */
    const retentionCard = card({
      children: [
        h('div', { cls: 'bz-sync-card-title', text: t('settings.retention') }),
        stack([
          settingRow({
            title: t('settings.retentionDays'),
            control: numberInput(settings.versionRetentionDays, commitNumber('versionRetentionDays', 0, 36500, 30)),
          }),
          settingRow({
            title: t('settings.retentionCount'),
            control: numberInput(settings.versionRetentionCount, commitNumber('versionRetentionCount', 0, 100000, 100)),
          }),
          settingRow({
            title: t('settings.conflictRetention'),
            control: numberInput(settings.conflictRetentionDays, commitNumber('conflictRetentionDays', 0, 36500, 30)),
          }),
          settingRow({
            title: t('settings.trashDays'),
            control: numberInput(settings.trashRetentionDays, commitNumber('trashRetentionDays', 0, 36500, 30)),
          }),
          settingRow({
            title: t('settings.deleteGuard'),
            control: numberInput(settings.deleteGuardPercent, commitNumber('deleteGuardPercent', 0, 100, 30)),
          }),
          settingRow({
            title: t('settings.scope.deleteGuardMin'),
            desc: t('settings.scope.deleteGuardMinDesc'),
            control: numberInput(settings.deleteGuardMin, commitNumber('deleteGuardMin', 1, 1000, 5)),
          }),
        ]),
      ],
    })

    /* 高级 */
    const advancedCard = card({
      children: [
        h('div', { cls: 'bz-sync-card-title', text: t('settings.advanced') }),
        stack([
          settingRow({
            title: t('settings.scope.notify'),
            desc: t('settings.scope.notifyDesc'),
            control: switchControl({ checked: settings.notifyOnConflict, onChange: toggle('notifyOnConflict') }),
          }),
          h('div', {
            cls: 'bz-sync-settings-actions',
            children: [
              button('danger', { label: t('settings.reset'), onClick: resetSettings }),
            ],
          }),
        ]),
      ],
    })

    /* 关于与维护 */
    const maintCard = card({
      children: [
        h('div', { cls: 'bz-sync-card-title', text: t('settings.aboutMaint') }),
        stack([
          settingRow({
            title: t('settings.maint.rescan'),
            desc: t('settings.maint.rescanDesc'),
            control: button('ink', { label: t('settings.maint.rescan'), icon: 'refresh-cw', onClick: () => void host.rescan() }),
          }),
          settingRow({
            title: t('settings.maint.gc'),
            desc: t('settings.maint.gcDesc'),
            control: button('ink', { label: t('settings.maint.gc'), icon: 'trash', onClick: () => void host.gc() }),
          }),
          settingRow({
            title: t('action.exportDiagnostics'),
            control: button('ink', { label: t('action.exportDiagnostics'), icon: 'download', onClick: () => void host.exportDiagnostics() }),
          }),
          settingRow({
            title: t('about.title'),
            control: button('ink', { label: t('about.title'), icon: 'info', onClick: () => ctx.go('about') }),
          }),
        ]),
      ],
    })

    root.append(localCard, scopeCard, networkCard, storageCard, hubCard, dataCard, retentionCard, advancedCard, maintCard)
  }

  render()

  return {
    destroy(): void {
      root.replaceChildren()
    },
    refresh(): void {
      render()
    },
  }
}
