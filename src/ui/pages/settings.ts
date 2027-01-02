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
import type { Settings, PluginDataId, PluginDataSyncMap } from '../../core/types'
import { defaultPluginDataSync, MAX_FILE_LIMIT_MB } from '../../core/settings'
import type { PageCtx, PageHandle } from '../contract'
import type { FailReason } from '../../license/entitlement'
import { formatBytes } from '../common'
import { isChineseUI, setLocale } from '../../i18n'
import { LICENSE_URL, QQ_GROUP_NUMBER, purchaseUrl, REPO_URL, videoTutorialUrl } from '../../data/links'
import { aboutBarBadge, buildLicView } from '../lic-model'
import { buildSettingsSummaries, type GroupSummaryItem, type SettingsGroupId } from '../settings-summary'
import { toggleGroupOpen } from '../nav-model'
import { retentionQuotaModel } from '../shell-mode'
import { hostQuota } from '../quota-ui'
import { FREE_QUOTA } from '../../license/plan'
import { buildFoldGroup } from '../fold-group'
import { buildLicGroup } from '../lic-group'
import { buildAboutBar } from '../about-bar'
import { vBanner, vBtn, vBtnRow, vInput, vNote, vPill, vSecretInput, vSelect, vSetRow, vStackField, vSubhead, vSwitch } from '../v2-widgets'
import { normalizeCustomSegments } from '../../platform/discovery-memory'
import { StorageEditModal, StorageSpaceModal } from '../modals/storage'
import { FolderPickModal, normalizeFolderPath } from '../modals/folder-pick'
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
  deviceLimit: 'lic.limit',
  codeNotFound: 'lic.codeNotFound',
  needOnline: 'lic.needOnline',
  source: 'lic.sourceUnreachable',
  offlineGrace: 'lic.offlineGrace',
  minVersion: 'lic.minVersion',
  outdated: 'lic.outdated',
  needLatest: 'lic.needLatest',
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

  /** 插件数据同步行：bz 置顶、保险库紧随其后默认关闭，再 reader / review / bill / home；未安装的插件开关禁用 */
  const pluginDataSyncRows = (s: Settings): HTMLElement[] => {
    const installedOf = (id: string): boolean => (host.isPluginInstalled ? host.isPluginInstalled(id) : true)
    const metaOf = (installed: boolean, meta: string): string => (installed ? meta : `${t('gsum.pluginNotInstalled')} · ${meta}`)
    const rows: HTMLElement[] = []
    const addPluginRow = (id: PluginDataId, titleKey: string, metaKey: string): void => {
      const installed = installedOf(id)
      const title = t(titleKey)
      const map: PluginDataSyncMap = { ...defaultPluginDataSync(), ...(s.pluginDataSync ?? {}) }
      rows.push(
        vSetRow({
          title,
          meta: metaOf(installed, t(metaKey)),
          control: vSwitch(
            s.syncBillData !== false && map[id] !== false,
            title,
            (next) =>
              void persist((st) => {
                const nextMap: PluginDataSyncMap = { ...defaultPluginDataSync(), ...(st.pluginDataSync ?? {}) }
                nextMap[id] = next
                st.pluginDataSync = nextMap
                // 打开任一分插件开关时，确保旧的总开关不再压着它
                if (next) st.syncBillData = true
              }),
            { disabled: !installed },
          ),
        }),
      )
    }
    addPluginRow('bz', 'gsum.syncBz', 'gsum.syncBzMeta')
    // 保险库数据同步：bz 下方单独一项，默认关闭；随 bz 插件是否存在决定可操作性
    const bzInstalled = installedOf('bz')
    rows.push(
      vSetRow({
        title: t('gsum.syncSafeVault'),
        meta: metaOf(bzInstalled, t('gsum.syncSafeVaultMeta')),
        control: vSwitch(
          s.syncSafeVault === true,
          t('gsum.syncSafeVault'),
          (next) => void persist((st) => { st.syncSafeVault = next }),
          { disabled: !bzInstalled },
        ),
      }),
    )
    addPluginRow('bz-reader', 'gsum.syncReader', 'gsum.syncReaderMeta')
    addPluginRow('bz-review', 'gsum.syncReview', 'gsum.syncReviewMeta')
    addPluginRow('bz-bill', 'gsum.syncBillData', 'gsum.syncBillDataMeta')
    addPluginRow('bz-home', 'gsum.syncHome', 'gsum.syncHomeMeta')
    return rows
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
                /* 整句文案由宿主按失败原因 + 占位符翻译好（与 bz Reader 同口径）；
                   message 缺省时再退回短句映射 */
                host.toast(res.message ?? t(FAIL_KEY[res.fail ?? 'invalid'], res.vars))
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
              /* 核对成功（服务端确认 / 停用 / 过期 / 名单给出结论）都清掉失败提示；
                 只有「网络没通 / 下载源不可达」才亮失败行 */
              if (r.ok) checkFail = null
              else if (r.error === 'offline' || r.error === 'timeout') checkFail = 'offline'
              else if (r.error === 'source') checkFail = 'source'
              else checkFail = null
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
    return isChineseUI() ? t('settings.langZh') : t('settings.langEn')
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
    const quota = hostQuota(host)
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

    // 3. 同步范围 scopeGrp —— 数据根目录 / 排除目录都只能从库内文件夹选择器里选，不能手动输入路径
    const effectiveRoot = s.dataRoot || 'bz-sync'
    const excludeFolders = (s.excludeFolders ?? []).map(normalizeFolderPath).filter(Boolean)
    const excludedList = h(
      'div',
      { cls: 'bz-sync-vfolderlist' },
      excludeFolders.length > 0
        ? excludeFolders.map((path) =>
            h('div', { cls: 'bz-sync-vfolderrow' }, [
              h('span', { cls: 'bz-sync-vfolderpath', text: path }),
              vBtn(t('action.remove'), {
                kind: 'default',
                sm: true,
                onClick: () =>
                  void persist((st) => {
                    st.excludeFolders = (st.excludeFolders ?? []).filter((item) => normalizeFolderPath(item) !== path)
                  }),
              }),
            ]),
          )
        : [h('div', { cls: 'bz-sync-vfolderempty', text: t('ui2.excludeEmpty') })],
    )
    const addExcludeBtn = vBtn(t('ui2.addExcludeFolder'), {
      kind: 'default',
      sm: true,
      icon: 'plus',
      onClick: () =>
        new FolderPickModal(app, {
          heading: t('folderPick.headingExclude'),
          mode: 'multi',
          initial: excludeFolders,
          confirmLabel: t('action.confirm'),
          createFolder: async (path) => {
            await app.vault.createFolder(path)
          },
          onConfirm: (paths) => {
            void persist((st) => {
              st.excludeFolders = paths
            })
          },
        }).open(),
    })
    const excludeStack = vStackField(t('ui2.excludeRulesLabel'), h('div', { cls: 'bz-sync-vfolders' }, [excludedList, addExcludeBtn]), t('ui2.excludeNote'))

    const dataRootDisplay = h('div', { cls: 'bz-sync-vpathrow' }, [
      h('span', {
        cls: 'bz-sync-vpath',
        text: s.dataRoot ? s.dataRoot : `${t('settings.dataRootDefault')} · ${effectiveRoot}`,
      }),
      vBtn(t('ui2.chooseFolderBtn'), {
        kind: 'default',
        sm: true,
        onClick: () =>
          new FolderPickModal(app, {
            heading: t('folderPick.headingSingle'),
            mode: 'single',
            initial: [effectiveRoot],
            confirmLabel: t('ui2.useFolderBtn'),
            createFolder: async (path) => {
              await app.vault.createFolder(path)
            },
            onConfirm: ([picked]) => {
              if (!picked || picked === s.dataRoot) return
              new ConfirmDangerModal(app, {
                heading: t('settings.dataRoot'),
                description: t('settings.dataRootConfirm', { path: picked }),
                confirmLabel: t('action.confirm'),
                cancelLabel: t('action.cancel'),
                onConfirm: () => {
                  void persist((st) => {
                    st.dataRoot = picked
                  }, true).then(() => host.toast(t('settings.dataRootSaved')))
                },
              }).open()
            },
          }).open(),
      }),
    ])

    wrap.append(
      foldFor('scopeGrp', [
        excludeStack,
        ...pluginDataSyncRows(s),
        vSetRow({
          title: t('ui2.billReloadLabel'),
          meta: t('ui2.billReloadMeta'),
          control: vSwitch(s.autoReloadBill, t('ui2.billReloadLabel'), (next) => void persist((st) => { st.autoReloadBill = next })),
        }),
        vStackField(t('settings.dataRoot'), dataRootDisplay, t('ui2.dataRootMeta')),
      ]),
    )

    // 4. 存储与远端 storageGrp
    const storages = s.storages ?? []
    const storageRows: HTMLElement[] = storages.map((cfg) => {
      const stStatus = host.engine.status().storages?.find((x) => x.storage.id === cfg.id)
      const limitMB = Math.min(MAX_FILE_LIMIT_MB, Math.max(1, Math.floor(cfg.maxFileMB ?? MAX_FILE_LIMIT_MB)))
      // 单测替身 engine 可能没有 uploadPreview：缺省时跳过「已跳过 N 个大文件」这行
      const preview = typeof host.engine.uploadPreview === 'function' ? host.engine.uploadPreview(limitMB * 1024 * 1024) : null
      const metaLines = [`${cfg.kind === 's3' ? 'S3' : 'WebDAV'} · ${cfg.endpoint}`]
      if (typeof cfg.quotaMB === 'number' && cfg.quotaMB > 0) {
        metaLines.push(t('ui2.storageQuotaMeta', { used: formatBytes(stStatus?.usageBytes ?? 0), limit: formatBytes(cfg.quotaMB * 1024 * 1024), mb: String(limitMB) }))
      } else if (typeof stStatus?.usageBytes === 'number') {
        metaLines.push(t('ui2.storageUsedMeta', { used: formatBytes(stStatus.usageBytes), mb: String(limitMB) }))
      } else {
        metaLines.push(t('ui2.storageLimitMeta', { mb: String(limitMB) }))
      }
      if (preview && preview.skippedLargeCount > 0) {
        metaLines.push(t('ui2.storageSkippedMeta', { n: preview.skippedLargeCount, size: formatBytes(preview.skippedLargeBytes) }))
      }
      if (stStatus?.quotaBlocked) {
        metaLines.push(t('ui2.storageQuotaBlockedMeta'))
      }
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
              ...metaLines.map((line) => h('div', { cls: 'bz-sync-vlist-meta', text: line })),
            ],
          }),
          right,
        ],
      })
    })
    const firstStorageId = storages[0]?.id ?? ''
    // 基础版额度：直连存储最多 1 个；已到上限时按钮置灰并给提示
    const storageAtLimit = !quota.paid && quota.storageMax !== null && storages.length >= quota.storageMax
    storageRows.push(
      vBtnRow([
        vBtn(t('ui2.addWebdav'), { kind: 'pri', sm: true, icon: 'plus', disabled: storageAtLimit, onClick: () => new StorageEditModal(host, null, () => render(), 'webdav').open() }),
        vBtn(t('ui2.addS3'), { kind: 'default', sm: true, icon: 'hard-drive', disabled: storageAtLimit, onClick: () => new StorageEditModal(host, null, () => render(), 's3').open() }),
      ]),
    )
    if (storageAtLimit) storageRows.push(vNote(t('quota.storageLimitHint', { max: quota.storageMax ?? 1 })))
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
        sm: true,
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
        sm: true,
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
        title: t('ui2.hubMaxFileLabel'),
        meta: t('ui2.hubMaxFileMeta'),
        control: vSelect({
          value: String(Math.min(MAX_FILE_LIMIT_MB, Math.max(1, s.hubMaxFileMB ?? 64))),
          options: numOptions([5, 10, 20, 50, MAX_FILE_LIMIT_MB], Math.min(MAX_FILE_LIMIT_MB, Math.max(1, s.hubMaxFileMB ?? 64)), (n) => `${n} MB`),
          onChange: (v) => void persist((st) => { st.hubMaxFileMB = Math.min(MAX_FILE_LIMIT_MB, Math.max(1, Number(v) || 64)) }),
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
      vStackField(
        t('settings.discovery.segments'),
        vInput({
          value: (s.discoverySegments ?? []).join(', '),
          mono: true,
          placeholder: '192.168.10',
          onCommit: (v) => {
            const segments = normalizeCustomSegments(v.split(/[\n,]/))
            void persist((st) => { st.discoverySegments = segments })
          },
        }),
        t('settings.discovery.segmentsDesc'),
      ),
      vSubhead(t('settings.p2p.turn')),
      vStackField(t('settings.p2p.turn'), vInput({
        value: (s.turn?.urls ?? []).join(', '),
        mono: true,
        placeholder: 'turns://…',
        onCommit: (v) => {
          const urls = v.split(/[\n,]/).map((x) => x.trim()).filter(Boolean)
          void persist((st) => { st.turn = { ...(st.turn ?? { urls: [] }), urls } })
        },
      }), t('settings.p2p.turnDesc')),
      vStackField(t('settings.p2p.turn'), vInput({
        value: s.turn?.username ?? '',
        mono: true,
        placeholder: 'TURN username',
        onCommit: (v) => {
          const username = v.trim()
          void persist((st) => { st.turn = { ...(st.turn ?? { urls: [] }), username } })
        },
      })),
      vStackField(t('settings.p2p.turn'), vSecretInput({
        value: s.turn?.credential ?? '',
        placeholder: 'TURN credential',
        onCommit: (v) => {
          const credential = v
          void persist((st) => { st.turn = { ...(st.turn ?? { urls: [] }), credential } })
        },
      }, t)),
      vSetRow({
        title: t('settings.transport.allowLoopbackHttp'),
        meta: t('settings.transport.allowLoopbackHttpDesc'),
        control: vSwitch(s.transportSecurity?.allowLoopbackHttp === true, t('settings.transport.allowLoopbackHttp'), (next) =>
          void persist((st) => { st.transportSecurity = { ...(st.transportSecurity ?? {}), allowLoopbackHttp: next } })),
      }),
      vNote(t('ui2.localOnlyNote')),
    )
    wrap.append(foldFor('hubGrp', hubBody))

    // 6. 冲突与版本 conflictGrp（保留天数按档位：基础版 7 天固定、高级版不限；不再提供自定义天数选择）
    wrap.append(
      foldFor('conflictGrp', [
        vSetRow({
          title: t('settings.retentionDays'),
          meta: t('quota.historyMeta'),
          valueText: quota.paid ? t('unlock.unlimited') : t('quota.daysVal', { n: quota.historyDays }),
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
          meta: t('quota.trashMeta'),
          valueText: quota.paid ? t('unlock.unlimited') : t('quota.daysVal', { n: quota.trashDays }),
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
          meta: quota.paid ? t('ui2.backupAutoMeta') : t('quota.backupAutoOff'),
          control: vSwitch(quota.paid ? quota.autoBackup : false, t('settings.backupAuto'), (next) => void persist((st) => { st.backupAuto = next }), { disabled: !quota.paid }),
        }),
        quota.paid
          ? vSetRow({
              title: t('settings.backupKeep'),
              meta: t('quota.autoKeepVal', { n: quota.backupKeep }),
              control: vSelect({ value: String(quota.backupKeep), options: numOptions([3, 5, 10, 20], quota.backupKeep, (n) => String(n)), onChange: (v) => void persist((st) => { st.backupKeep = Number(v) }) }),
            })
          : vSetRow({
              title: t('settings.backupKeep'),
              meta: t('quota.proOnly'),
              valueText: t('quota.keepFreeVal', { n: quota.backupKeep }),
            }),
        vBtnRow([
          vBtn(t('backup.title'), {
            kind: 'pri',
            sm: true,
            icon: 'database',
            onClick: () => openBackupModal(ctx, () => render()),
          }),
        ]),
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

    // 9. 高级与重置 advGrp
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
    const orderedIds: SettingsGroupId[] = ['licGrp', 'localGrp', 'scopeGrp', 'storageGrp', 'hubGrp', 'conflictGrp', 'uiGrp', 'dataGrp', 'advGrp']
    const licView = buildLicView(host.getLicenseState(), { relicense, checking, checkFail }, t)
    const quota = hostQuota(host)
    const validIds = new Set<string>(orderedIds)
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
        ...orderedIds.map((id) => {
          const meta = metaMap.get(id)
          const summary = id === 'licGrp' ? licView.tierText : (meta?.summary ?? '')
          return navItem(id, meta?.icon ?? 'settings', meta?.title ?? id, summary)
        }),
      ],
    })

    let right: HTMLElement
    if (wideSelected === 'licGrp') {
      const q = quota
      const licOpen = wideLicOpen
      const licCard = licGroup(licOpen, () => {
        wideLicOpen = !wideLicOpen
        options?.onWideLicOpenChange?.(wideLicOpen)
        render()
      })
      const devCount = host.settings.peers?.length ?? 0
      const devLimit = q.pairedDevices
      const slotsText =
        devLimit === null
          ? `${devCount} · ${t('unlock.unlimited')}`
          : t('quota.storageValFree', { used: devCount, max: devLimit })
      const slotsPct = devLimit === null ? 100 : Math.min(100, Math.round((devCount / devLimit) * 100))
      let oldestVersionAt: number | null = null
      try {
        const vers = host.allVersions?.() ?? []
        for (const v of vers) if (typeof v.at === 'number' && v.at > 0 && (oldestVersionAt === null || v.at < oldestVersionAt)) oldestVersionAt = v.at
      } catch {
        oldestVersionAt = null
      }
      const retQuota = retentionQuotaModel({ isPaid: q.paid, oldestVersionAt })
      const storageCount = (host.settings.storages ?? []).length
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
              vPill(licView.tierText, q.paid ? 'ok' : 'base'),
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
                  h('div', { cls: 'bz-sync-quota-sub', text: q.paid ? t('ui2.dunlimitedDesc') : t('ui2.dfreeSlotsDesc', { n: devLimit ?? FREE_QUOTA.devices }) }),
                  h('div', { cls: 'bz-sync-quota-lbl bz-sync-vmargin-top12', children: [h('span', { text: t('ui2.dplanRetention') }), h('span', { text: q.paid ? t('unlock.unlimited') : t('ui2.dfreeRetentionVal', { days: retQuota.days }) })] }),
                  makeMeter(retQuota.percent, 'bz-sync-meter-days'),
                  h('div', { cls: 'bz-sync-quota-sub', text: q.paid ? t('ui2.dunlimitedDesc') : t('ui2.dfreeRetentionDesc', { days: retQuota.days }) }),
                ],
              }),
              vSetRow({
                title: t('ui2.dplanStorage'),
                meta: t('gsum.storageSummaryConfigured', { n: storageCount }),
                valueText: q.storageMax === null ? t('quota.storageValPro', { used: storageCount }) : t('quota.storageValFree', { used: storageCount, max: q.storageMax }),
              }),
              vSetRow({
                title: t('ui2.dplanBackup'),
                meta: q.paid ? t('quota.proOnly') : t('quota.backupAutoOff'),
                valueText: q.paid ? t('quota.autoKeepVal', { n: q.backupKeep }) : t('quota.keepFreeVal', { n: q.backupKeep }),
              }),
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
