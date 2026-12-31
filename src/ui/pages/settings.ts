/* ============================================================
 * 设置视图（src/ui/pages/settings.ts）
 *
 * 1:1 按冻结原型 bz Reader 设置结构实现：
 * - max-width 820px 居中纵向栈（组间距 8px）；
 * - aboutBar 品牌头（铜/主题色 sync 图标 + bz sync + 版本 + 单枚徽章 +
 *   GitHub / 教程(非空才显示) / QQ 群复制 / 支持作者 / 更新日志）；
 * - 第 1 组「授权」licGrp（reader DOM 与行为），其余 9 组按真实 settings 字段
 *   与真实 host 方法接线（开关 / 输入 / 选择器全部真读写，绝不做死按钮）；
 * - 折叠组默认全收起、grid-template-rows 0fr→1fr 过渡，展开状态在重绘间保留。
 * ============================================================ */

import { ConfirmDangerModal, h, iconEl } from '../kit'
import type { Settings } from '../../core/types'
import type { PageCtx, PageHandle } from '../contract'
import type { FailReason } from '../../license/entitlement'
import { formatBytes } from '../common'
import { isChineseUI, setLocale } from '../../i18n'
import { LICENSE_URL, QQ_GROUP_NUMBER, purchaseUrl, REPO_URL, videoTutorialUrl } from '../../data/links'
import { aboutBarBadge, buildLicView } from '../lic-model'
import { buildSettingsSummaries, type GroupSummaryItem, type SettingsGroupId } from '../settings-summary'
import { toggleGroupOpen } from '../nav-model'
import { buildFoldGroup } from '../fold-group'
import { buildLicGroup } from '../lic-group'
import { buildAboutBar } from '../about-bar'
import { vBanner, vBtn, vBtnRow, vInput, vNote, vPill, vSelect, vSetRow, vStackField, vSubhead, vSwitch } from '../v2-widgets'
import { StorageEditModal, StorageSpaceModal } from '../modals/storage'
import { HubModal } from '../modals/hub'
import { SupportModal } from '../modals/support'
import { PatronsModal } from '../modals/patrons'
import { openChangelogModal } from '../modals/changelog'
import { openAnnouncementModal } from '../modals/announcement'
import { openUnlockModal } from '../modals/unlock'
import { openBackupModal } from '../modals/backup'

const FAIL_KEY: Record<FailReason, string> = {
  empty: 'unlock.err.empty',
  format: 'unlock.err.format',
  invalid: 'unlock.err.invalid',
  offline: 'unlock.err.offline',
  revoked: 'unlock.err.revoked',
  expired: 'unlock.err.expired',
  limit: 'unlock.err.limit',
  env: 'unlock.err.env',
  busy: 'unlock.err.env',
}

export interface SettingsViewOptions {
  openGroups?: readonly string[]
  onOpenGroupsChange?: (ids: string[]) => void
  openGroup?: string
  isMobile?: boolean
}

/** 根据摘要模型覆盖真实授权档位摘要（licGrp 组头 foldsum 与行数一致）。 */
export function overrideLicSummary(items: GroupSummaryItem[], tierText: string, licCount: number): GroupSummaryItem[] {
  return items.map((it) => (it.id === 'licGrp' ? { ...it, summary: tierText, count: licCount } : it))
}

function makeTextarea(initial: string, mono: boolean, onCommit: (value: string) => void): HTMLTextAreaElement {
  return h('textarea', {
    cls: ['bz-sync-vtextarea', mono ? 'is-mono' : ''].filter(Boolean),
    attr: { rows: '4', spellcheck: 'false' },
    events: {
      change: (event) => {
        if (event.currentTarget instanceof HTMLTextAreaElement) onCommit(event.currentTarget.value)
      },
    },
  })
}

function numOptions(values: readonly number[], current: number, labelFn: (n: number) => string): Array<{ value: string; label: string }> {
  const list = values.includes(current) ? [...values] : [...values, current].sort((a, b) => a - b)
  return list.map((n) => ({ value: String(n), label: labelFn(n) }))
}

export function mountSettingsPage(ctx: PageCtx, root: HTMLElement, options?: SettingsViewOptions): PageHandle {
  const { host, app } = ctx
  const t = ctx.t
  let alive = true
  let openIds: string[] = options?.openGroups ? [...options.openGroups] : []
  if (options?.openGroup && !openIds.includes(options.openGroup)) openIds.push(options.openGroup)
  const isMobile = options?.isMobile ?? host.isMobile

  let relicense = false
  let checking = false
  let activating = false
  let checkFail: 'offline' | 'source' | null = null
  let hubTesting = false
  let hubTestMsg: { ok: boolean; text: string } | null = null
  let storagesTestMsg: { ok: boolean; text: string } | null = null
  let hubUrlDraft = host.hubStatus?.().hubUrl ?? host.settings.hub?.hubUrl ?? host.settings.hubServerUrl ?? ''

  const scroller = root.closest('.bz-sync-scroll')

  const persist = async (mutate: (s: Settings) => void, restart = false): Promise<void> => {
    mutate(host.settings)
    await host.saveSettings()
    if (restart) {
      await Promise.resolve(host.restartServer())
    }
    host.toast(t('ui2.savedSettings'))
    render()
  }

  const toggleGroup = (id: SettingsGroupId): void => {
    openIds = toggleGroupOpen(openIds, id)
    options?.onOpenGroupsChange?.([...openIds])
    render()
  }

  const licGroup = () => {
    const snap = host.getLicenseState()
    const view = buildLicView(snap, { relicense, checking, checkFail }, t)
    return buildLicGroup({
      view,
      open: openIds.includes('licGrp'),
      t,
      cb: {
        onToggle: () => toggleGroup('licGrp'),
        onActivate: (code) => {
          if (activating) return
          activating = true
          void host
            .activateLicense(code)
            .then((res) => {
              if (res.ok) {
                relicense = false
                checkFail = null
                host.toast(t('unlock.successInline'))
              } else {
                host.toast(t(FAIL_KEY[res.fail ?? 'invalid']))
              }
            })
            .catch(() => host.toast(t('unlock.err.offline')))
            .finally(() => {
              activating = false
              render()
            })
        },
        onRelicense: () => {
          relicense = true
          render()
          const input = root.querySelector('input[data-role="license"]')
          if (input instanceof HTMLInputElement) input.focus()
        },
        onClear: () => {
          new ConfirmDangerModal(app, {
            heading: t('lic.clearTitle'),
            description: t('lic.clearBody'),
            confirmLabel: t('lic.clear'),
            cancelLabel: t('action.cancel'),
            onConfirm: () => {
              void host.deactivateLicense().then(() => {
                checkFail = null
                relicense = false
                render()
              })
            },
          }).open()
        },
        onRecheck: () => {
          if (checking) return
          checking = true
          render()
          void host
            .checkLicenseNow()
            .then((r) => {
              checkFail = r.ok ? null : r.error === 'offline' ? 'offline' : 'source'
            })
            .catch(() => {
              checkFail = 'offline'
            })
            .finally(() => {
              checking = false
              render()
            })
        },
        onUnlock: () => {
          openUnlockModal(ctx, { onActivated: () => render() })
        },
        onBuy: () => host.openLink(purchaseUrl(isChineseUI())),
      },
    })
  }

  const summariesById = (): Map<SettingsGroupId, GroupSummaryItem> => {
    const s = host.settings
    const hub = host.hubStatus?.()
    const list = buildSettingsSummaries(
      s,
      {
        storagesCount: (s.storages ?? []).length,
        hubConnected: Boolean(hub?.configured && !hub?.lastError),
        hubConfigured: Boolean(hub?.hubUrl),
        versionCount: host.versionUsage().count,
        patronLabel: buildLicView(host.getLicenseState(), { relicense, checking, checkFail }, t).patron ? buildLicView(host.getLicenseState(), { relicense, checking, checkFail }, t).name : null,
        uiLangLabel: currentLangLabel(),
        isMobile,
        hasUpdate: Boolean(host.updateState?.()?.hasUpdate),
      },
      t,
    )
    return new Map(list.map((it) => [it.id, it]))
  }

  const currentLangLabel = (): string => {
    if (t('settings.langZh') === '简体中文' && isChineseUI()) return t('settings.langZh')
    return isChineseUI() ? '中文' : 'English'
  }

  const foldFor = (id: Exclude<SettingsGroupId, 'licGrp'>, body: HTMLElement[]): HTMLElement => {
    const meta = summariesById().get(id)
    return buildFoldGroup({
      id,
      icon: meta?.icon ?? 'settings',
      title: meta?.title ?? id,
      summary: meta?.summary ?? '',
      open: openIds.includes(id),
      body,
      onToggle: () => toggleGroup(id),
    })
  }

  const render = (): void => {
    if (!alive) return
    const top = scroller instanceof HTMLElement ? scroller.scrollTop : 0
    const s = host.settings
    const licView = buildLicView(host.getLicenseState(), { relicense, checking, checkFail }, t)
    const badge = aboutBarBadge(licView, t)

    const wrap = h('div', { cls: 'bz-sync-settings-wrap' })
    wrap.append(
      buildAboutBar({
        version: host.version || '0.0.0',
        badge,
        t,
        tutorialsUrl: videoTutorialUrl(isChineseUI()),
        showQq: isChineseUI(),
        onGitHub: () => host.openLink(REPO_URL),
        onTutorials: () => host.openLink(videoTutorialUrl(isChineseUI())),
        onCopyGroup: () => {
          try {
            void navigator.clipboard?.writeText(QQ_GROUP_NUMBER)
          } catch {
            // 忽略剪贴板权限失败，toast 仍给出群号
          }
          host.toast(t('lic.copyGroupOk', { num: QQ_GROUP_NUMBER }))
        },
        onSupport: () => {
          new SupportModal(app, { host, t }).open()
        },
        onChangelog: () => {
          openChangelogModal(ctx)
        },
      }),
    )

    // 1. 授权 licGrp（reader 结构）
    wrap.append(licGroup())

    // 2. 本机与同步 localGrp
    wrap.append(
      foldFor('localGrp', [
        vSetRow({
          title: t('settings.deviceName'),
          control: vInput({
            value: s.deviceName,
            onCommit: (v) => void persist((st) => { st.deviceName = v.trim() || st.deviceName }, true),
          }),
        }),
        vSetRow({
          title: t('settings.auto'),
          meta: t('ui2.autoSyncMeta'),
          control: vSwitch(s.autoSync, t('settings.auto'), (next) => void persist((st) => { st.autoSync = next })),
        }),
        vSetRow({
          title: t('ui2.intervalLabel'),
          control: vSelect({ value: String(s.syncIntervalSec), options: numOptions([30, 60, 120, 300], s.syncIntervalSec, (n) => (n < 60 ? t('gsum.secInterval', { n }) : t('gsum.minInterval', { n: n / 60 }))) , onChange: (v) => void persist((st) => { st.syncIntervalSec = Number(v) || 60 }) }),
        }),
        vSetRow({
          title: t('ui2.e2eLabel'),
          meta: t('ui2.e2eMeta'),
          control: vSwitch(s.encryption, t('ui2.e2eLabel'), (next) => void persist((st) => { st.encryption = next })),
        }),
        vSetRow({
          title: t('settings.statusbar'),
          control: vSwitch(s.showStatusBar, t('settings.statusbar'), (next) => void persist((st) => { st.showStatusBar = next })),
        }),
      ]),
    )

    // 3. 同步范围 scopeGrp
    const exArea = makeTextarea(s.excludeFolders.join('\n'), true, (val) => {
      const parts = val.split(/[\n,]/).map((x) => x.trim()).filter(Boolean)
      void persist((st) => { st.excludeFolders = parts })
    })
    const dataRootInput = vInput({ value: s.dataRoot, mono: true, onCommit: (val) => {
      const next = val.trim()
      if (next === s.dataRoot) return
      new ConfirmDangerModal(app, {
        heading: t('settings.dataRoot'),
        description: t('settings.dataRootConfirm', { path: next || t('settings.dataRootDefault') }),
        confirmLabel: t('action.confirm'),
        cancelLabel: t('action.cancel'),
        onConfirm: () => {
          void persist((st) => { st.dataRoot = next }, true).then(() => host.toast(t('settings.dataRootSaved')))
        },
      }).open()
    } })

    wrap.append(
      foldFor('scopeGrp', [
        vStackField(t('ui2.excludeRulesLabel'), exArea, t('ui2.excludeNote')),
        vSetRow({
          title: t('ui2.maxFileLabel'),
          control: vSelect({ value: String(s.maxFileMB), options: numOptions([20, 50, 100, 200], s.maxFileMB, (n) => `${n} MB`), onChange: (v) => void persist((st) => { st.maxFileMB = Number(v) || 50 }) }),
        }),
        vSetRow({
          title: t('gsum.syncBill'),
          meta: t('gsum.billHint'),
          control: vSwitch(s.syncBillData, t('gsum.syncBill'), (next) => void persist((st) => { st.syncBillData = next })),
        }),
        vSetRow({
          title: t('ui2.billReloadLabel'),
          meta: t('ui2.billReloadMeta'),
          control: vSwitch(s.autoReloadBill, t('ui2.billReloadLabel'), (next) => void persist((st) => { st.autoReloadBill = next })),
        }),
        vStackField(t('settings.dataRoot'), dataRootInput, t('ui2.dataRootMeta')),
      ]),
    )

    // 4. 存储与远端 storageGrp
    const storages = s.storages ?? []
    const storageRows: HTMLElement[] = storages.map((cfg) => {
      const stStatus = host.engine.status().storages?.find((x) => x.storage.id === cfg.id)
      const right = h('div', { cls: 'bz-sync-vinline-btns' }, [
        vPill(stStatus?.lastError ? t('ui2.offlineShort') : t('ui2.connectedBadge'), stStatus?.lastError ? 'base' : 'ok'),
        vBtn(t('ui2.testConnection'), {
          kind: 'ghost',
          sm: true,
          onClick: () => {
            if (!host.testStorage) return;
            void host.testStorage(cfg.id).then((r) => {
              storagesTestMsg = { ok: r.ok, text: r.ok ? t('ui2.testOkInline', { name: cfg.name || cfg.endpoint }) : t('ui2.testFailInline', { name: cfg.name || cfg.endpoint, msg: r.code || '' }) };
              render();
            });
          },
        }),
        vBtn(t('ui2.editBtn'), {
          kind: 'ghost',
          sm: true,
          onClick: () => new StorageEditModal(host, cfg, () => render()).open(),
        }),
      ])
      return h('div', {
        cls: 'bz-sync-vstoragerow',
        children: [
          h('span', { cls: 'bz-sync-vico-tile', children: [iconEl(cfg.kind === 's3' ? 'hard-drive' : 'cloud')] }),
          h('div', {
            cls: 'bz-sync-vlist-main',
            children: [
              h('div', { cls: 'bz-sync-vlist-title', text: cfg.name || cfg.endpoint }),
              h('div', { cls: 'bz-sync-vlist-meta', text: `${cfg.kind === 's3' ? 'S3' : 'WebDAV'} · ${cfg.endpoint}` }),
            ],
          }),
          right,
        ],
      })
    })
    const firstStorageId = storages[0]?.id ?? ''
    storageRows.push(
      vBtnRow([
        vBtn(t('ui2.addWebdav'), { kind: 'pri', icon: 'plus', grow: true, onClick: () => new StorageEditModal(host, null, () => render(), 'webdav').open() }),
        vBtn(t('ui2.addS3'), { kind: 'default', icon: 'hard-drive', grow: true, onClick: () => new StorageEditModal(host, null, () => render(), 's3').open() }),
      ]),
    )
    if (storagesTestMsg) {
      storageRows.push(h('div', { cls: 'bz-sync-vrow-msgwrap', children: [vBanner({ tone: storagesTestMsg.ok ? 'ok' : 'danger', icon: storagesTestMsg.ok ? 'check' : 'alert-triangle', title: storagesTestMsg.text })] }))
    }
    storageRows.push(
      vSetRow({
        title: t('ui2.spaceCodeEntry'),
        meta: firstStorageId ? t('ui2.spaceCodeSub') : t('ui2.spacePairFirstMeta'),
        control: vBtn(t('ui2.openBtn'), {
          kind: 'pri',
          sm: true,
          disabled: !firstStorageId,
          onClick: () => {
            if (firstStorageId) new StorageSpaceModal(host, firstStorageId, () => render()).open()
          },
        }),
      }),
      vSetRow({
        title: t('ui2.storageQuotaTitle'),
        meta: t('ui2.usageLocalMeta', {
          size: formatBytes(host.storageUsage?.().bytes ?? host.versionUsage().bytes),
          versions: String(host.storageUsage?.().versions ?? host.versionUsage().count),
          backups: String(host.storageUsage?.().backups ?? 0),
        }),
        control: undefined,
      }),
    )
    wrap.append(foldFor('storageGrp', storageRows))

    // 5. Hub 中继与网络 hubGrp
    const hub = host.hubStatus?.()
    const hubUrlInput = vInput({ value: hubUrlDraft, mono: true, onCommit: (v) => { hubUrlDraft = v.trim() } })
    hubUrlInput.addEventListener('input', () => {
      hubUrlDraft = hubUrlInput.value
    })
    const hubBody: HTMLElement[] = []
    const hubBtns = h('div', { cls: 'bz-sync-vbtnrow bz-sync-vmargin-top8' }, [
      vBtn(t('ui2.testConnection'), {
        kind: 'pri',
        grow: true,
        disabled: hubTesting,
        onClick: () => {
          if (hubTesting || !host.testHub) return
          hubTesting = true
          hubTestMsg = null
          render()
          void host
            .testHub(hubUrlDraft || undefined)
            .then((r) => {
              hubTestMsg = r.ok
                ? { ok: true, text: t('ui2.hubTestOkText', { v: r.version || 'Hub' }) }
                : { ok: false, text: t('ui2.hubTestFailText', { code: r.code || 'error' }) }
            })
            .catch(() => {
              hubTestMsg = { ok: false, text: t('ui2.hubTestFailText', { code: 'offline' }) }
            })
            .finally(() => {
              hubTesting = false
              render()
            })
        },
      }),
      vBtn(t('ui2.saveBtn'), {
        kind: 'ghost',
        onClick: () => {
          if (host.saveHubServerUrl) {
            void host.saveHubServerUrl(hubUrlDraft.trim()).then((r) => {
              if (!r.ok) {
                hubTestMsg = { ok: false, text: t('ui2.hubTestFailText', { code: r.code || 'url' }) }
                render()
                return
              }
              host.toast(t('ui2.savedSettings'))
              render()
            })
          } else {
            void persist((st) => { st.hubServerUrl = hubUrlDraft.trim() })
          }
        },
      }),
    ])
    const hubUrlStack = vStackField(t('ui2.hubServerUrlLabel'), h('div', { children: [hubUrlInput, hubBtns] }))
    hubBody.push(hubUrlStack)
    if (hubTestMsg) {
      hubBody.push(h('div', { cls: 'bz-sync-vbanner-holder', children: [vBanner({ tone: hubTestMsg.ok ? 'ok' : 'danger', icon: hubTestMsg.ok ? 'check' : 'alert-triangle', title: hubTestMsg.text })] }))
    }
    hubBody.push(
      vSetRow({
        title: t('ui2.hubConnectedRow'),
        meta: hub?.vaultId ? t('ui2.hubVaultMetaBound', { id: `${hub.vaultId.slice(0, 10)}…` }) : t('ui2.hubVaultMetaNone'),
        control: vBtn(t('ui2.detailsBtn'), { kind: 'pri', sm: true, onClick: () => new HubModal(host, () => render()).open() }),
      }),
      vSetRow({
        title: t('ui2.autoSyncHub'),
        meta: t('ui2.autoSyncHubSub'),
        control: vSwitch(s.hub?.autoSync ?? false, t('ui2.autoSyncHub'), (next) => {
          void persist((st) => {
            st.hub = {
              ...(st.hub ?? { hubUrl: '', vaultId: '', token: '', vk: '', deviceId: '', autoSync: false }),
              autoSync: next,
            }
          })
        }),
      }),
      vSetRow({
        title: t('ui2.inviteDevice'),
        meta: t('ui2.inviteDeviceSub'),
        control: vBtn(t('ui2.inviteBtn'), { kind: 'default', sm: true, onClick: () => host.openHubModal?.() }),
      }),
      vSubhead(t('ui2.lanSubhead')),
    )
    if (!isMobile) {
      hubBody.push(
        vSetRow({
          title: t('ui2.lanServer'),
          meta: t('ui2.lanServerSub'),
          control: vSwitch(s.serverEnabled, t('ui2.lanServer'), (next) => void persist((st) => { st.serverEnabled = next }, true)),
        }),
        vSetRow({
          title: t('ui2.wsChannel'),
          control: vSwitch(s.wsEnabled, t('ui2.wsChannel'), (next) => void persist((st) => { st.wsEnabled = next }, true)),
        }),
        vSetRow({
          title: t('ui2.discovery'),
          control: vSwitch(s.discoveryEnabled, t('ui2.discovery'), (next) => void persist((st) => { st.discoveryEnabled = next }, true)),
        }),
        vSetRow({
          title: t('ui2.listenPort'),
          meta: t('ui2.portEditMeta'),
          control: vInput({ value: String(s.port), type: 'number', mono: true, onCommit: (v) => {
            const n = Math.max(1024, Math.min(65535, Number(v) || s.port))
            if (n !== s.port) void persist((st) => { st.port = n }, true)
          } }),
        }),
      )
    } else {
      hubBody.push(h('div', { cls: 'bz-sync-vrow-msgwrap', children: [vBanner({ icon: 'smartphone', title: t('ui2.lanMobileNote') })] }))
    }
    hubBody.push(
      vSetRow({
        title: t('ui2.p2pAuto'),
        meta: t('ui2.p2pAutoSub'),
        control: vSwitch(s.p2pAutoReconnect, t('ui2.p2pAuto'), (next) => void persist((st) => { st.p2pAutoReconnect = next })),
      }),
      vStackField(t('ui2.p2pRelays'), vInput({
        value: s.p2pRelayUrls.join(', '),
        mono: true,
        placeholder: 'wss://…',
        onCommit: (v) => {
          const urls = v.split(/[\n,]/).map((x) => x.trim()).filter(Boolean)
          void persist((st) => { st.p2pRelayUrls = urls })
        },
      })),
      vNote(t('ui2.localOnlyNote')),
    )
    wrap.append(foldFor('hubGrp', hubBody))

    // 6. 冲突与版本 conflictGrp（全部真实数值字段）
    wrap.append(
      foldFor('conflictGrp', [
        vSetRow({
          title: t('settings.retentionDays'),
          control: vSelect({ value: String(s.versionRetentionDays), options: numOptions([7, 30, 90, 180, 365], s.versionRetentionDays, (n) => t('ui2.gsDays', { n })), onChange: (v) => void persist((st) => { st.versionRetentionDays = Number(v) }) }),
        }),
        vSetRow({
          title: t('settings.retentionCount'),
          control: vSelect({ value: String(s.versionRetentionCount), options: numOptions([20, 50, 100, 200], s.versionRetentionCount, (n) => String(n)), onChange: (v) => void persist((st) => { st.versionRetentionCount = Number(v) }) }),
        }),
        vSetRow({
          title: t('ui2.conflictKeepLabel'),
          control: vSelect({ value: String(s.conflictRetentionDays), options: numOptions([7, 14, 30, 90], s.conflictRetentionDays, (n) => t('ui2.gsDays', { n })), onChange: (v) => void persist((st) => { st.conflictRetentionDays = Number(v) }) }),
        }),
        vSetRow({
          title: t('ui2.trashKeepLabel'),
          control: vSelect({ value: String(s.trashRetentionDays), options: numOptions([3, 7, 14, 30], s.trashRetentionDays, (n) => t('ui2.gsDays', { n })), onChange: (v) => void persist((st) => { st.trashRetentionDays = Number(v) }) }),
        }),
        vSetRow({
          title: t('ui2.guardPctLabel'),
          meta: t('ui2.guardPctSub'),
          control: vSelect({ value: String(s.deleteGuardPercent), options: numOptions([10, 20, 50, 80], s.deleteGuardPercent, (n) => `${n}%`), onChange: (v) => void persist((st) => { st.deleteGuardPercent = Number(v) }) }),
        }),
        vSetRow({
          title: t('ui2.guardMinLabel'),
          control: vSelect({ value: String(s.deleteGuardMin), options: numOptions([5, 10, 20, 50], s.deleteGuardMin, (n) => String(n)), onChange: (v) => void persist((st) => { st.deleteGuardMin = Number(v) }) }),
        }),
      ]),
    )

    // 7. 通知与界面 uiGrp
    wrap.append(
      foldFor('uiGrp', [
        vStackField(
          t('ui2.uiLangLabel'),
          h('div', { cls: 'bz-sync-vseg bz-sync-vlangseg' }, [
            h('button', {
              cls: ['bz-sync-vseg-item', isChineseUI() ? 'is-active' : ''].filter(Boolean),
              attr: { type: 'button' },
              text: t('settings.langZh'),
              events: { click: () => { void pickLang('zh') } },
            }),
            h('button', {
              cls: ['bz-sync-vseg-item', !isChineseUI() ? 'is-active' : ''].filter(Boolean),
              attr: { type: 'button' },
              text: t('settings.langEn'),
              events: { click: () => { void pickLang('en') } },
            }),
          ]),
        ),
        vSetRow({
          title: t('ui2.notifyConflictTitle'),
          meta: t('ui2.notifyConflictSub'),
          control: vSwitch(s.notifyOnConflict, t('ui2.notifyConflictTitle'), (next) => void persist((st) => { st.notifyOnConflict = next })),
        }),
        vSetRow({
          title: t('ui2.updateBannerRow'),
          meta: host.updateState?.()?.hasUpdate ? t('ui2.updateBannerHas') : t('ui2.updateBannerNone'),
          control: vBtn(t('ui2.openBtn'), { kind: 'plain', sm: true, onClick: () => openChangelogModal(ctx) }),
        }),
        vSetRow({
          title: t('ui2.announcementRow'),
          meta: t('ui2.announcementSub'),
          control: vBtn(t('ui2.openBtn'), { kind: 'plain', sm: true, onClick: () => { openAnnouncementModal(ctx) } }),
        }),
      ]),
    )

    // 8. 数据与诊断 dataGrp
    const exportBtn = vBtn(t('ui2.exportBtn'), {
      kind: 'default',
      sm: true,
      onClick: () => {
        void host.exportDiagnostics().then(() => host.toast(t('ui2.backupDone')))
      },
    })
    wrap.append(
      foldFor('dataGrp', [
        vSetRow({
          title: t('settings.backupAuto'),
          meta: t('ui2.backupAutoMeta'),
          control: vSwitch(s.backupAuto, t('settings.backupAuto'), (next) => void persist((st) => { st.backupAuto = next })),
        }),
        vSetRow({
          title: t('settings.backupKeep'),
          control: vSelect({ value: String(s.backupKeep), options: numOptions([3, 5, 10, 20], s.backupKeep, (n) => String(n)), onChange: (v) => void persist((st) => { st.backupKeep = Number(v) }) }),
        }),
        h('div', {
          cls: 'bz-sync-vstack-plain',
          children: [
            vBtn(t('backup.title'), {
              kind: 'pri',
              icon: 'database',
              grow: true,
              onClick: () => openBackupModal(ctx, () => render()),
            }),
          ],
        }),
        vSetRow({
          title: t('ui2.rescanLabel'),
          meta: t('ui2.rescanMeta'),
          control: vBtn(t('ui2.rescan'), { kind: 'default', sm: true, onClick: () => { void host.rescan().then(() => { host.toast(t('ui2.rescanStarted')); render() }) } }),
        }),
        vSetRow({
          title: t('ui2.gcLabel'),
          control: vBtn(t('ui2.gcBtn'), { kind: 'default', sm: true, onClick: () => { void host.gc().then(() => { host.toast(t('ui2.savedSettings')); render() }) } }),
        }),
        vSetRow({
          title: t('action.exportDiagnostics'),
          meta: t('ui2.diagMeta'),
          control: exportBtn,
        }),
        vSetRow({
          title: t('ui2.marketLicLabel'),
          control: h('div', { cls: 'bz-sync-vinline-btns' }, [
            vBtn(t('ui2.patronsBtn'), { kind: 'ghost', sm: true, onClick: () => PatronsModal.open(app, host, t) }),
            vBtn(t('ui2.licenseBtn'), { kind: 'ghost', sm: true, onClick: () => host.openLink(LICENSE_URL) }),
          ]),
        }),
      ]),
    )

    // 9. 快捷键 keyGrp（仅桌面，绑定真实命令名与宿主快捷键设置入口）
    if (!isMobile) {
      const kbdRow = (label: string, cmdId: string): HTMLElement =>
        h('div', {
          cls: 'bz-sync-vsetrow',
          children: [
            h('div', { cls: 'bz-sync-vsetrow-l', children: [h('div', { cls: 'bz-sync-vrow-title', text: label }), h('div', { cls: 'bz-sync-vrow-meta', text: cmdId })] }),
            h('span', { cls: 'bz-sync-vkbd-tag', text: t('ui2.shortcutSyncDesc') }),
          ],
        })
      wrap.append(
        foldFor('keyGrp', [
          kbdRow(t('ui2.keySyncNow'), 'bz-sync:sync-now'),
          kbdRow(t('ui2.keyOpenPanel'), 'bz-sync:open-center'),
          kbdRow(t('app.cmd.conflicts'), 'bz-sync:open-conflicts'),
          h('div', {
            cls: 'bz-sync-vstack-plain',
            children: [
              vBtn(t('ui2.customizeHotkeys'), {
                kind: 'ghost',
                sm: true,
                icon: 'keyboard',
                onClick: () => {
                  const settingApi = (app as unknown as { setting?: { open(): void; openTabById?(id: string): void } }).setting
                  settingApi?.open()
                  settingApi?.openTabById?.('hotkeys')
                },
              }),
              h('div', { cls: 'bz-sync-vrow-meta bz-sync-vmargin-top6', text: t('ui2.hotkeyMetaNote') }),
            ],
          }),
        ]),
      )
    }

    // 10. 高级与重置 advGrp
    wrap.append(
      foldFor('advGrp', [
        vSetRow({
          title: t('ui2.resetSettingsRow'),
          meta: t('ui2.resetSettingsSub'),
          control: vBtn(t('ui2.resetBtn'), {
            kind: 'danger-line',
            sm: true,
            onClick: () => {
              new ConfirmDangerModal(app, {
                heading: t('ui2.resetSettingsRow'),
                description: t('settings.resetConfirm'),
                confirmLabel: t('ui2.resetBtn'),
                cancelLabel: t('action.cancel'),
                onConfirm: () => {
                  void (host.resetSettings ? host.resetSettings() : Promise.resolve()).then(() => {
                    hubUrlDraft = host.hubStatus?.().hubUrl ?? host.settings.hub?.hubUrl ?? ''
                    host.toast(t('ui2.savedSettings'))
                    render()
                  })
                },
              }).open()
            },
          }),
        }),
      ]),
    )

    root.replaceChildren(wrap)
    if (scroller instanceof HTMLElement) scroller.scrollTop = top
  }

  const pickLang = async (lang: 'zh' | 'en'): Promise<void> => {
    if (host.setUiLang) {
      await host.setUiLang(lang)
    } else {
      setLocale(lang)
    }
    render()
  }

  render()

  return {
    destroy(): void {
      alive = false
    },
    refresh: render,
  }
}
