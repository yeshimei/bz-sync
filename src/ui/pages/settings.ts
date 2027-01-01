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
import { retentionQuotaModel } from '../shell-mode'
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
  wide?: boolean
  selectedGroup?: string
  onSelectedGroupChange?: (id: string) => void
  wideLicOpen?: boolean
  onWideLicOpenChange?: (open: boolean) => void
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
  const isWide = options?.wide === true
  let wideSelected = options?.selectedGroup || options?.openGroup || 'licGrp'
  let wideLicOpen = options?.wideLicOpen ?? true
  const foldBodies = new Map<SettingsGroupId, HTMLElement[]>()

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

  const licGroup = (openOverride?: boolean, onToggleOverride?: () => void) => {
    const snap = host.getLicenseState()
    const view = buildLicView(snap, { relicense, checking, checkFail }, t)
    return buildLicGroup({
      view,
      open: openOverride ?? openIds.includes('licGrp'),
      t,
      cb: {
        onToggle: () => {
          if (onToggleOverride) onToggleOverride()
          else toggleGroup('licGrp')
        },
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
          const input = Array.from(root.getElementsByTagName('input')).find((el) => el.getAttribute('data-role') === 'license')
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
    foldBodies.set(id, body)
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
    const aboutNode = buildAboutBar({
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
      })
    wrap.append(aboutNode)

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
          kind: 'default',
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
          kind: 'default',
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
        vBtn(t('ui2.addWebdav'), { kind: 'pri', icon: 'plus', onClick: () => new StorageEditModal(host, null, () => render(), 'webdav').open() }),
        vBtn(t('ui2.addS3'), { kind: 'default', icon: 'hard-drive', onClick: () => new StorageEditModal(host, null, () => render(), 's3').open() }),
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
    const hubBtns = h('div', { cls: 'bz-sync-vbtnrow bz-sync-vmargin-top8 bz-sync-hub-btnrow' }, [
      vBtn(t('ui2.testConnection'), {
        kind: 'pri',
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
        kind: 'default',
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
            vBtn(t('ui2.patronsBtn'), { kind: 'default', sm: true, onClick: () => PatronsModal.open(app, host, t) }),
            vBtn(t('ui2.licenseBtn'), { kind: 'default', sm: true, onClick: () => host.openLink(LICENSE_URL) }),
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
                kind: 'default',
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

    if (isWide) {
      renderWideSettings(wrap, aboutNode, foldBodies)
    }

    root.replaceChildren(wrap)
    if (scroller instanceof HTMLElement) scroller.scrollTop = top
  }


  const panelCard = (title: string, rows: HTMLElement[], cls?: string, right?: HTMLElement): HTMLElement =>
    h('section', {
      cls: ['bz-sync-dcard', cls].filter(Boolean),
      children: [
        h('div', {
          cls: 'bz-sync-dcard-h',
          children: [
            h('div', { cls: 'bz-sync-dcard-title', text: title }),
            ...(right ? [right] : []),
          ],
        }),
        h('div', { cls: 'bz-sync-dcard-b bz-sync-dcard-pad', children: rows }),
      ],
    })

  const noteCard = (title: string, note: string, action?: HTMLElement): HTMLElement =>
    panelCard(title, [
      h('div', { cls: 'bz-sync-dnote-plain', text: note }),
      ...(action ? [h('div', { cls: 'bz-sync-vmargin-top10', children: [action] })] : []),
    ])

  const renderWideSettings = (
    wrap: HTMLElement,
    aboutNode: HTMLElement,
    bodies: Map<SettingsGroupId, HTMLElement[]>,
  ): void => {
    wrap.classList.remove('bz-sync-settings-wrap')
    wrap.classList.add('bz-sync-dsetwrap')
    aboutNode.classList.add('bz-sync-dabout')
    wrap.replaceChildren(aboutNode)

    const metaMap = summariesById()
    const orderedIds: SettingsGroupId[] = (
      ['licGrp', 'localGrp', 'scopeGrp', 'storageGrp', 'hubGrp', 'conflictGrp', 'uiGrp', 'dataGrp', 'keyGrp', 'advGrp'] as SettingsGroupId[]
    ).filter((id) => id !== 'keyGrp' || !isMobile)
    const licView = buildLicView(host.getLicenseState(), { relicense, checking, checkFail }, t)
    const validIds = new Set<string>(['overview', ...orderedIds])
    if (!validIds.has(wideSelected)) wideSelected = 'licGrp'

    const selectGroup = (id: string): void => {
      wideSelected = id
      options?.onSelectedGroupChange?.(id)
      render()
    }

    const navItem = (id: string, icon: string, title: string, summary: string): HTMLButtonElement =>
      h('button', {
        cls: ['bz-sync-setnav-item', wideSelected === id ? 'bz-sync-dsel' : ''].filter(Boolean),
        attr: { type: 'button', 'data-gid': id },
        events: { click: () => selectGroup(id) },
        children: [
          h('span', { cls: 'bz-sync-setnav-ico', children: [iconEl(icon)] }),
          h('span', {
            cls: 'bz-sync-setnav-main',
            children: [
              h('span', { cls: 'bz-sync-setnav-title', text: title }),
              h('span', { cls: 'bz-sync-setnav-sum', text: summary }),
            ],
          }),
        ],
      })

    const navCard = h('section', {
      cls: 'bz-sync-dcard bz-sync-setnav',
      children: [
        h('div', {
          cls: 'bz-sync-dcard-h',
          children: [
            h('div', { cls: 'bz-sync-dcard-title', children: [iconEl('settings'), h('span', { text: t('ui2.dsettingsGroups') })] }),
            vPill(String(orderedIds.length), 'base'),
          ],
        }),
        navItem('overview', 'layers', t('ui2.dsettingsOverview'), t('ui2.dsettingsOverviewSum', { n: orderedIds.length })),
        ...orderedIds.map((id) => {
          const meta = metaMap.get(id)
          const summary = id === 'licGrp' ? licView.tierText : (meta?.summary ?? '')
          return navItem(id, meta?.icon ?? 'settings', meta?.title ?? id, summary)
        }),
      ],
    })

    let right: HTMLElement
    if (wideSelected === 'overview') {
      right = h('div', {
        cls: 'bz-sync-dsetov-grid',
        attr: { 'data-group-panel': 'overview' },
        children: orderedIds.map((id) => {
          const meta = metaMap.get(id)
          const summary = id === 'licGrp' ? licView.tierText : (meta?.summary ?? '')
          return h('button', {
            cls: 'bz-sync-setov-card',
            attr: { type: 'button', 'data-gid': id },
            events: { click: () => selectGroup(id) },
            children: [
              h('div', {
                cls: 'bz-sync-setov-top',
                children: [
                  h('span', { cls: 'bz-sync-setov-name', children: [iconEl(meta?.icon ?? 'settings'), h('span', { text: meta?.title ?? id })] }),
                  h('span', { cls: 'bz-sync-setov-go', text: t('ui2.dopenGroup') }),
                ],
              }),
              h('div', { cls: 'bz-sync-setov-sum', text: summary }),
            ],
          })
        }),
      })
    } else if (wideSelected === 'licGrp') {
      const paid = licView.paid
      const licOpen = wideLicOpen
      const licCard = licGroup(licOpen, () => {
        wideLicOpen = !wideLicOpen
        options?.onWideLicOpenChange?.(wideLicOpen)
        render()
      })
      const devCount = (host.settings.peers?.length ?? 0) + 1
      const freeLimit = 3
      const slotsText = paid ? t('ui2.dunlimited') : `${Math.min(devCount, freeLimit)} / ${freeLimit}`
      const slotsPct = paid ? 100 : Math.min(100, Math.round((devCount / freeLimit) * 100))
      const days = host.settings.versionRetentionDays
      let oldestVersionAt: number | null = null
      try {
        const vers = host.allVersions?.() ?? []
        for (const v of vers) if (typeof v.at === 'number' && v.at > 0 && (oldestVersionAt === null || v.at < oldestVersionAt)) oldestVersionAt = v.at
      } catch {
        oldestVersionAt = null
      }
      const retQuota = retentionQuotaModel({ isPaid: paid, configuredDays: days, oldestVersionAt })
      const makeMeter = (pct: number, extraCls = ''): HTMLElement =>
        h('div', {
          cls: ['bz-sync-meter', extraCls].filter(Boolean),
          attr: { 'data-pct': String(pct) },
          children: [h('div', { cls: 'bz-sync-meter-fill', attr: { style: `width: ${pct}%` } })],
        })
      const quotaCard = h('section', {
        cls: 'bz-sync-dcard bz-sync-dquota-card',
        children: [
          h('div', {
            cls: 'bz-sync-dcard-h',
            children: [
              h('div', { cls: 'bz-sync-dcard-title', children: [iconEl('shield-check'), h('span', { text: t('ui2.dcurrentPlan') })] }),
              vPill(licView.tierText, paid ? 'ok' : 'base'),
            ],
          }),
          h('div', {
            cls: 'bz-sync-dcard-b bz-sync-dcard-pad',
            children: [
              h('div', {
                cls: 'bz-sync-quota-block',
                children: [
                  h('div', { cls: 'bz-sync-quota-lbl', children: [h('span', { text: t('ui2.dquotaSlots') }), h('span', { text: slotsText })] }),
                  makeMeter(slotsPct),
                  h('div', { cls: 'bz-sync-quota-sub', text: paid ? t('ui2.dunlimitedDesc') : t('ui2.dfreeSlotsDesc', { n: freeLimit }) }),
                  h('div', { cls: 'bz-sync-quota-lbl bz-sync-vmargin-top12', children: [h('span', { text: t('ui2.dplanRetention') }), h('span', { text: paid ? `${days} d` : t('ui2.dfreeRetentionVal', { days: retQuota.days }) })] }),
                  makeMeter(retQuota.percent, 'bz-sync-meter-days'),
                  h('div', { cls: 'bz-sync-quota-sub', text: paid ? t('ui2.dunlimitedDesc') : t('ui2.dfreeRetentionDesc', { days: retQuota.days, count: retQuota.count }) }),
                ],
              }),
              vSetRow({ title: t('ui2.dplanRemote'), meta: t('gsum.storageSummaryConfigured', { n: (host.settings.storages ?? []).length }), valueText: paid ? t('ui2.dallOpen') : t('ui2.dhubRowLabel') }),
              h('div', { cls: 'bz-sync-dnote', text: t('ui2.dquotaNote') }),
            ],
          }),
        ],
      })
      const secCard = h('section', {
        cls: 'bz-sync-dcard bz-sync-dsecnote-card',
        children: [
          h('div', {
            cls: 'bz-sync-dcard-b bz-sync-dcard-pad bz-sync-dsecnote',
            children: [iconEl('shield-check'), h('div', { text: t('ui2.dlicSecNote') })],
          }),
        ],
      })
      right = h('div', {
        cls: 'bz-sync-dsetpanel-grid bz-sync-dlic-grid',
        attr: { 'data-group-panel': 'licGrp' },
        children: [
          licCard,
          h('div', { cls: 'bz-sync-dcol-stack', children: [quotaCard, secCard] }),
        ],
      })
    } else {
      const gid = wideSelected as Exclude<SettingsGroupId, 'licGrp'>
      const cleanRows = (bodies.get(gid) ?? []).filter((el) => !el.classList.contains('bz-sync-vsubhead'))
      const openHotkeysBtn = vBtn(t('ui2.openHotkeySettings'), {
        kind: 'default',
        sm: true,
        icon: 'keyboard',
        onClick: () => {
          const settingApi = (app as unknown as { setting?: { open(): void; openTabById?(id: string): void } }).setting
          settingApi?.open()
          settingApi?.openTabById?.('hotkeys')
        },
      })
      const spec: { ratio: number; lTitle: string; rTitle: string; extra?: { title: string; note: string; btn?: HTMLElement } } =
        gid === 'localGrp'
          ? { ratio: 0.6, lTitle: t('ui2.dsetLocalA'), rTitle: t('ui2.dsetLocalB') }
          : gid === 'scopeGrp'
            ? { ratio: 0.4, lTitle: t('ui2.dsetScopeA'), rTitle: t('ui2.dsetScopeB') }
            : gid === 'storageGrp'
              ? { ratio: 0.5, lTitle: t('ui2.dsetStorageA'), rTitle: t('ui2.dsetStorageB') }
              : gid === 'hubGrp'
                ? { ratio: 0.5, lTitle: t('ui2.dsetHubA'), rTitle: t('ui2.dsetHubB'), extra: { title: t('ui2.dsetHubC'), note: t('ui2.dsetHubNote') } }
                : gid === 'conflictGrp'
                  ? { ratio: 0.5, lTitle: t('ui2.dsetConfA'), rTitle: t('ui2.dsetConfB') }
                  : gid === 'uiGrp'
                    ? { ratio: 0.5, lTitle: t('ui2.dsetUiA'), rTitle: t('ui2.dsetUiB') }
                    : gid === 'dataGrp'
                      ? { ratio: 0.4, lTitle: t('ui2.dsetDataA'), rTitle: t('ui2.dsetDataB') }
                      : gid === 'keyGrp'
                        ? { ratio: 1, lTitle: t('ui2.dsetKeyA'), rTitle: '', extra: { title: t('ui2.openHotkeySettings'), note: t('ui2.dsetKeyNote'), btn: openHotkeysBtn } }
                        : { ratio: 1, lTitle: t('ui2.dsetAdvA'), rTitle: '' }

      let splitAt = Math.ceil(cleanRows.length * spec.ratio)
      if (gid === 'storageGrp') {
        const btnRowIdx = cleanRows.findIndex((el) => el.classList.contains('bz-sync-vbtnrow'))
        if (btnRowIdx >= 0) splitAt = btnRowIdx + 1
      }
      const leftRows = cleanRows.slice(0, splitAt)
      const rightRows = cleanRows.slice(splitAt)
      const rStackChildren: HTMLElement[] = []
      if (rightRows.length > 0 || spec.rTitle) {
        rStackChildren.push(panelCard(spec.rTitle || t('ui2.dsettingsGroups'), rightRows))
      }
      if (spec.extra) {
        rStackChildren.push(noteCard(spec.extra.title, spec.extra.note, spec.extra.btn))
      }
      if (gid === 'advGrp') {
        rStackChildren.push(noteCard(metaMap.get('advGrp')?.title ?? spec.lTitle, t('ui2.dsetAdvNote')))
      }
      right = h('div', {
        cls: 'bz-sync-dsetpanel-grid',
        attr: { 'data-group-panel': gid },
        children: [
          panelCard(spec.lTitle, leftRows),
          h('div', { cls: 'bz-sync-dcol-stack', children: rStackChildren }),
        ],
      })
    }

    wrap.append(
      h('div', {
        cls: 'bz-sync-setlayout',
        children: [navCard, h('div', { cls: 'bz-sync-dsetright', children: [right] })],
      }),
    )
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
