/* ============================================================
 * bz sync · 自有壳 ItemView（UI v2 4 主导航 + 设置视图 + 桌面宽壳）
 *
 * 三种壳态（由根容器 clientWidth 与 host.isMobile 决定）：
 * - wide（桌面容器 >=760px）：左侧 232px 竖向侧边导航 + 右侧满宽独立滚动工作区；
 * - compact（桌面窄分栏 1..759px）：紧凑顶部 seg 导航壳；
 * - mobile（host.isMobile）：移动壳（顶栏紧凑导航、无自有底栏，避让宿主悬浮胶囊）。
 * 跨断点切换时保留 route / recordsSub / settingsGroup / openGroups / 选中项。
 * ============================================================ */

import { ItemView, type ViewStateResult, type WorkspaceLeaf } from 'obsidian'
import { isPeerOnline } from './pages/overview'
import { h, iconEl } from './kit'
import { t as uiT } from '../i18n'
import type { PageId, PageHandle, PageCtx } from './contract'
import {
  navKeyForRoute,
  recordsSubOrDefault,
  resolveCenterTarget,
  type NavKey,
  type RecordsSub,
  type ShellRoute,
} from './nav-model'
import { resolveShellMode, type ShellMode } from './shell-mode'
import { deriveSyncHealth, mountOverviewPage } from './pages/overview'
import { mountDevicesPage } from './pages/devices'
import { mountConflictsPage } from './pages/conflicts'
import { mountRecordsPage } from './pages/records'
import { mountSettingsPage } from './pages/settings'
import { buildLicView } from './lic-model'
import type { SyncHost } from './host'

export const VIEW_TYPE = 'bz-sync-shell'

interface PersistedViewState {
  page?: string
  recordsSub?: string
  group?: string
  path?: string
}

export class BzSyncShellView extends ItemView {
  private readonly host: SyncHost
  route: ShellRoute = { page: 'overview' }
  recordsSub: RecordsSub = 'versions'
  settingsGroup = 'licGrp'
  selectedPeerId: string | null = null
  selectedPath: string | null = null
  private openGroups: string[] = []
  private lastMainPage: NavKey = 'overview'
  private syncingTop = false
  private mode: ShellMode = 'wide'
  private widthMeasured = false
  private resizeObserver: ResizeObserver | null = null
  private wideLicOpen = true

  /** 兼容旧代码可能读取的当前页（PageId 语义）。 */
  page: PageId = 'overview'

  private topbarEl: HTMLElement | null = null
  private sidebarEl: HTMLElement | null = null
  private scrollEl: HTMLElement | null = null
  private pageHostEl: HTMLElement | null = null
  private handle: PageHandle | null = null

  constructor(leaf: WorkspaceLeaf, host: SyncHost) {
    super(leaf)
    this.host = host
  }

  override getViewType(): string {
    return VIEW_TYPE
  }

  override getDisplayText(): string {
    return uiT('entry.name')
  }

  override getIcon(): string {
    return 'refresh-cw'
  }

  override getState(): Record<string, unknown> {
    return {
      page: this.route.page,
      recordsSub: this.recordsSub,
      openGroups: [...this.openGroups],
      settingsGroup: this.settingsGroup,
    }
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const st = (state && typeof state === 'object' ? state : {}) as PersistedViewState & { openGroups?: unknown; settingsGroup?: string }
    if (Array.isArray(st.openGroups)) {
      this.openGroups = st.openGroups.filter((x): x is string => typeof x === 'string')
    }
    if (st.recordsSub) this.recordsSub = recordsSubOrDefault(st.recordsSub)
    if (typeof st.settingsGroup === 'string' && st.settingsGroup) this.settingsGroup = st.settingsGroup
    if (typeof st.path === 'string' && st.path) this.selectedPath = st.path
    if (this.pageHostEl) {
      this.applyTarget(st.page ?? 'overview', st.group, true)
    } else if (st.page) {
      const r = resolveCenterTarget(st.page)
      if (r.openGroup && !this.openGroups.includes(r.openGroup)) this.openGroups.push(r.openGroup)
      this.route = { page: r.page, ...(r.page === 'records' ? { recordsSub: r.recordsSub ?? this.recordsSub } : {}) }
      this.page = this.legacyPageId(this.route)
    }
    if (st.group) {
      this.settingsGroup = st.group
      if (!this.openGroups.includes(st.group)) this.openGroups.push(st.group)
    }
    await super.setState(this.getState(), result)
  }

  override async onOpen(): Promise<void> {
    this.measureWidth()
    this.mode = resolveShellMode(this.clientWidthNow, this.widthMeasured, this.isMobileDevice())
    this.renderChrome()
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1]
        const w = entry?.contentRect.width || this.contentEl.clientWidth
        this.applyMeasuredWidth(w)
      })
      this.resizeObserver.observe(this.contentEl)
    }
    this.mountCurrentPage()
  }

  override async onClose(): Promise<void> {
    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    this.destroyPage()
    this.topbarEl = null
    this.sidebarEl = null
    this.scrollEl = null
    this.pageHostEl = null
  }

  private measureWidth(): void {
    const w = this.contentEl?.clientWidth ?? 0
    if (w > 0) {
      this.clientWidthNow = w
      this.widthMeasured = true
    } else {
      this.clientWidthNow = 0
    }
  }

  private clientWidthNow = 0

  private applyMeasuredWidth(width: number): void {
    this.clientWidthNow = width
    if (width > 0) this.widthMeasured = true
    const nextMode = resolveShellMode(width, this.widthMeasured, this.isMobileDevice())
    if (nextMode !== this.mode) {
      this.mode = nextMode
      this.renderChrome()
      this.mountCurrentPage()
    }
  }

  private isMobileDevice(): boolean {
    return this.host.isMobile
  }

  private legacyPageId(route: ShellRoute): PageId {
    switch (route.page) {
      case 'overview':
        return 'overview'
      case 'devices':
        return 'devices'
      case 'conflicts':
        return 'conflicts'
      case 'records':
        return this.recordsSub
      case 'settings':
        return 'settings'
    }
  }

  private makeCtx(): PageCtx {
    return {
      host: this.host,
      app: this.app,
      t: uiT,
      openModal: (modal) => modal.open(),
      go: (page) => this.go(page),
      goRecords: (sub) => this.goRecords(sub),
      openSettingsGroup: (id) => this.openSettingsGroup(id),
      wide: this.mode === 'wide',
      openDevice: (peerId) => {
        this.selectedPeerId = peerId
        this.applyTarget('devices')
      },
      selectedPath: this.selectedPath,
      refreshShell: () => this.refreshCurrent(),
    }
  }

  /** 旧 PageId 入口兼容映射。 */
  go(page: PageId): void {
    this.openTarget(page)
  }

  goRecords(sub: RecordsSub): void {
    this.recordsSub = sub
    this.applyTarget('records')
  }

  openSettingsGroup(groupId: string): void {
    this.applyTarget('settings', groupId)
  }

  openSettingsView(groupId?: string): void {
    this.applyTarget('settings', groupId)
  }

  refreshCurrent(): void {
    this.measureWidth()
    const nextMode = resolveShellMode(this.clientWidthNow, this.widthMeasured, this.isMobileDevice())
    if (nextMode !== this.mode || this.pageHostEl === null) {
      this.renderChrome()
    }
    if (this.sidebarEl) this.renderSidebar()
    if (this.topbarEl) this.renderTopbar()
    if (this.pageHostEl) this.mountCurrentPage()
  }

  /** 统一外部 / API 目标入口：支持 overview/sync/devices/conflicts/records/versions/trash/ledger/settings/license 等。 */
  openTarget(target?: string, group?: string, extra?: { sub?: RecordsSub; path?: string }): void {
    if (extra?.sub) this.recordsSub = extra.sub
    if (extra?.path !== undefined) this.selectedPath = extra.path
    this.applyTarget(target ?? 'overview', group)
  }

  /** 记录页直接指定子 tab 与可选预选文件路径（SyncApi.openVersions(path) 走这里）。 */
  openRecordsAt(sub: RecordsSub, path?: string): void {
    this.recordsSub = sub
    this.selectedPath = path ?? null
    this.applyTarget('records')
  }

  private applyTarget(input: string, group?: string, fromState = false): void {
    const resolved = resolveCenterTarget(input)
    const nextPage = resolved.page
    if (nextPage === 'records') {
      if (resolved.recordsSub) this.recordsSub = resolved.recordsSub
      else if (input === 'records') {
        // 保持当前子 tab
      } else {
        this.recordsSub = recordsSubOrDefault(input)
      }
    }

    if (nextPage === 'settings') {
      const g = group ?? resolved.openGroup
      if (g) {
        this.settingsGroup = g
        if (!this.openGroups.includes(g)) this.openGroups = [...this.openGroups, g]
      }
    } else {
      this.lastMainPage = navKeyForRoute({ page: nextPage }) ?? this.lastMainPage
    }

    this.route = { page: nextPage }
    this.page = this.legacyPageId(this.route)
    if (!fromState || this.pageHostEl) {
      const m = resolveShellMode(this.clientWidthNow, this.widthMeasured, this.isMobileDevice())
      if (this.mode !== m) {
        this.mode = m
        this.renderChrome()
      }
      if (this.sidebarEl) this.renderSidebar()
      if (this.topbarEl) this.renderTopbar()
      this.mountCurrentPage()
    }
  }

  private destroyPage(): void {
    this.handle?.destroy()
    this.handle = null
  }

  private renderChrome(): void {
    this.destroyPage()
    this.topbarEl = null
    this.sidebarEl = null
    this.scrollEl = null
    this.pageHostEl = null

    this.contentEl.replaceChildren()
    this.contentEl.classList.remove('bz-sync-dwide', 'bz-sync-shell-compact', 'bz-sync-shell-mobile')
    this.contentEl.classList.add('bz-sync-shell', 'bz-sync-v2-shell')

    if (this.mode === 'wide') {
      this.contentEl.classList.add('bz-sync-dwide')
      this.sidebarEl = h('aside', { cls: 'bz-sync-dside' })
      this.pageHostEl = h('div', { cls: 'bz-sync-page-host' })
      this.scrollEl = h('div', { cls: 'bz-sync-dmain bz-sync-scroll', children: [this.pageHostEl] })
      const layout = h('div', { cls: 'bz-sync-dlayout', children: [this.sidebarEl, this.scrollEl] })
      this.contentEl.append(layout)
      this.renderSidebar()
      return
    }

    this.contentEl.classList.add(this.mode === 'mobile' ? 'bz-sync-shell-mobile' : 'bz-sync-shell-compact')
    this.topbarEl = h('div', { cls: 'bz-sync-vtopbar' })
    this.pageHostEl = h('div', { cls: 'bz-sync-page-host bz-sync-vbody' })
    this.scrollEl = h('div', {
      cls: 'bz-sync-scroll',
      children: [this.pageHostEl, h('div', { cls: 'bz-sync-bottom-pad' })],
    })
    this.contentEl.append(this.topbarEl, this.scrollEl)
    this.renderTopbar()
  }

  private sidebarStatusInfo(): { title: string; tone: 'ok' | 'warn' | 'danger' } {
    const eng = this.host.engine.status()
    const health = deriveSyncHealth({
      syncing: Boolean(eng.syncing || this.host.progress?.()),
      paused: Boolean(this.host.isPaused?.()),
      onlineNet: typeof navigator === 'undefined' || navigator.onLine !== false,
      lastError: eng.lastError,
      storageErrors: (eng.storages ?? []).map((st) => st.lastError).filter((x): x is string => Boolean(x)),
    })
    if (health === 'paused') return { title: uiT('ui2.paused'), tone: 'warn' }
    if (health === 'syncing') return { title: uiT('ui2.syncing'), tone: 'ok' }
    if (health === 'offline') return { title: uiT('ui2.offline'), tone: 'danger' }
    if (health === 'channel-issue') return { title: uiT('ui2.channelIssueTitle'), tone: 'warn' }
    return { title: uiT('ui2.allSync'), tone: 'ok' }
  }

  private renderSidebar(): void {
    if (!this.sidebarEl) return
    const nav = navKeyForRoute(this.route)
    const conflictsCount = this.host.engine.listConflicts().filter((c) => (c.status ?? 'open') === 'open').length
    const peersCount = this.host.settings.peers?.length ?? 0
    const onlineCount = (this.host.settings.peers ?? []).filter((p) => isPeerOnline(p)).length
    const totalDevices = peersCount
    const licView = buildLicView(this.host.getLicenseState(), {}, uiT)
    const st = this.sidebarStatusInfo()

    const items: Array<{ id: NavKey; label: string; icon: string; meta?: string; badge?: number }> = [
      { id: 'overview', label: uiT('nav.sync'), icon: 'refresh-cw' },
      { id: 'devices', label: uiT('nav.devices'), icon: 'laptop', meta: peersCount > 0 ? String(peersCount) : undefined },
      { id: 'conflicts', label: uiT('nav.conflicts'), icon: 'git-merge', badge: conflictsCount },
      { id: 'records', label: uiT('nav.records'), icon: 'history' },
    ]

    const dot = h('span', { cls: `bz-sync-status-dot bz-sync-tone-${st.tone}`, attr: { 'aria-hidden': 'true' } })
    const mini = h('button', {
      cls: 'bz-sync-dsync-mini',
      attr: { type: 'button', 'data-action': 'sidebar-status' },
      events: { click: () => this.applyTarget('overview') },
      children: [
        h('div', { cls: 'bz-sync-dsync-mini-top', children: [dot, h('span', { text: st.title })] }),
        h('div', {
          cls: 'bz-sync-dsync-mini-sub',
          children: [
            h('span', { text: uiT('ui2.donlineDevicesSub', { online: onlineCount, total: totalDevices }) }),
            iconEl('chevron-right'),
          ],
        }),
      ],
    })

    this.sidebarEl.replaceChildren(
      h('div', {
        cls: 'bz-sync-dbrand',
        children: [
          h('span', { cls: 'bz-sync-dbrand-mark', children: [iconEl('refresh-cw')] }),
          h('div', {
            cls: 'bz-sync-dbrand-txt',
            children: [
              h('div', { cls: 'bz-sync-dbrand-name', text: 'bz sync' }),
              h('div', { cls: 'bz-sync-dbrand-sub', text: `v${this.host.version || '0.0.0'} · ${licView.tierText}` }),
            ],
          }),
        ],
      }),
      h('div', { cls: 'bz-sync-dnav-label', text: uiT('ui2.dworkbench') }),
      h('nav', {
        cls: 'bz-sync-dnav',
        attr: { 'data-role': 'sidebar-nav' },
        children: items.map((it) =>
          h('button', {
            cls: ['bz-sync-dnav-item', nav === it.id ? 'is-active' : ''].filter(Boolean),
            attr: { type: 'button', 'data-nav': it.id },
            events: { click: () => this.applyTarget(it.id) },
            children: [
              iconEl(it.icon),
              h('span', { cls: 'bz-sync-dnav-txt', text: it.label }),
              ...(it.badge && it.badge > 0 ? [h('span', { cls: 'bz-sync-dnav-cnt', text: String(it.badge) })] : []),
              ...(it.meta ? [h('span', { cls: 'bz-sync-dnav-meta', text: it.meta })] : []),
            ],
          }),
        ),
      }),
      h('div', {
        cls: 'bz-sync-dside-foot',
        children: [
          h('button', {
            cls: ['bz-sync-dnav-item', this.route.page === 'settings' ? 'is-active' : ''].filter(Boolean),
            attr: { type: 'button', 'data-dnav': 'settings' },
            events: { click: () => this.applyTarget('settings') },
            children: [
              iconEl('settings'),
              h('span', { cls: 'bz-sync-dnav-txt', text: uiT('ui2.navSettings') }),
            ],
          }),
          mini,
        ],
      }),
    )
  }

  private runTopSync(): void {
    if (this.syncingTop) return
    this.syncingTop = true
    if (this.topbarEl) this.renderTopbar()
    void Promise.resolve(this.host.syncAll())
      .catch(() => undefined)
      .finally(() => {
        this.syncingTop = false
        if (this.topbarEl) this.renderTopbar()
        this.handle?.refresh?.()
      })
  }

  private renderTopbar(): void {
    if (!this.topbarEl) return
    const nav = navKeyForRoute(this.route)
    const conflictsCount = this.host.engine.listConflicts().filter((c) => (c.status ?? 'open') === 'open').length

    const items: Array<{ id: NavKey; label: string; count?: number }> = [
      { id: 'overview', label: uiT('nav.sync'), count: undefined },
      { id: 'devices', label: uiT('nav.devices') },
      { id: 'conflicts', label: uiT('nav.conflicts'), count: conflictsCount },
      { id: 'records', label: uiT('nav.records') },
    ]

    const seg = h('div', {
      cls: 'bz-sync-vseg',
      attr: { 'data-role': 'main-nav' },
      children: items.map((it) =>
        h('button', {
          cls: ['bz-sync-vseg-item', nav === it.id ? 'is-active' : ''].filter(Boolean),
          attr: { type: 'button', 'data-nav': it.id },
          events: { click: () => this.applyTarget(it.id) },
          children: [
            h('span', { text: it.label }),
            ...(it.count && it.count > 0 ? [h('span', { cls: 'bz-sync-vseg-count', text: String(it.count) })] : []),
          ],
        }),
      ),
    })

    const syncBtn = this.isMobileDevice()
      ? h('button', {
          cls: 'bz-sync-viconbtn bz-sync-top-sync-m',
          attr: { type: 'button', 'data-action': 'top-sync' },
          events: { click: () => this.runTopSync() },
          children: [iconEl('refresh-cw'), h('span', { cls: 'bz-sync-sr-only', text: uiT('action.syncNow') })],
        })
      : h('button', {
          cls: ['bz-sync-vbtn', 'bz-sync-vbtn-pri', 'bz-sync-vbtn-sm', 'bz-sync-top-sync-d'].filter(Boolean),
          attr: { type: 'button', 'data-action': 'top-sync' },
          events: { click: () => this.runTopSync() },
          children: [iconEl('refresh-cw'), h('span', { text: uiT('action.syncNow') })],
        })

    const gearBtn = h('button', {
      cls: ['bz-sync-viconbtn', this.route.page === 'settings' ? 'is-on' : ''].filter(Boolean),
      attr: { type: 'button', 'data-action': 'open-settings-gear' },
      events: {
        click: () => {
          if (this.route.page === 'settings') {
            this.applyTarget(this.lastMainPage)
          } else {
            this.applyTarget('settings')
          }
        },
      },
      children: [iconEl('settings'), h('span', { cls: 'bz-sync-sr-only', text: uiT('ui2.navSettings') })],
    })

    this.topbarEl.replaceChildren(
      h('div', {
        cls: 'bz-sync-vtopbar-inner',
        children: [seg, h('div', { cls: 'bz-sync-vtop-actions', children: [syncBtn, gearBtn] })],
      }),
    )
  }

  private mountCurrentPage(): void {
    if (!this.pageHostEl) return
    this.destroyPage()
    const ctx = this.makeCtx()
    const hostEl = this.pageHostEl
    hostEl.replaceChildren()
    const wide = this.mode === 'wide'
    switch (this.route.page) {
      case 'overview':
        this.handle = mountOverviewPage(ctx, hostEl)
        break
      case 'devices':
        this.handle = mountDevicesPage(ctx, hostEl, {
          selectedPeerId: this.selectedPeerId,
          onSelectedPeerChange: (id) => {
            this.selectedPeerId = id
          },
        })
        break
      case 'conflicts':
        this.handle = mountConflictsPage(ctx, hostEl, {
          selectedPath: this.selectedPath,
        })
        break
      case 'records':
        this.handle = mountRecordsPage(ctx, hostEl, {
          sub: this.recordsSub,
          wide,
          initialPath: this.selectedPath,
          onSubChange: (sub) => {
            this.recordsSub = sub
            this.page = sub
          },
        })
        break
      case 'settings':
        this.handle = mountSettingsPage(ctx, hostEl, {
          isMobile: this.isMobileDevice(),
          wide,
          selectedGroup: this.settingsGroup,
          onSelectedGroupChange: (id) => {
            this.settingsGroup = id
          },
          openGroups: this.openGroups,
          onOpenGroupsChange: (ids) => {
            this.openGroups = ids
          },
          wideLicOpen: this.wideLicOpen,
          onWideLicOpenChange: (open) => {
            this.wideLicOpen = open
          },
        })
        break
    }
  }
}
