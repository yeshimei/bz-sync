/* ============================================================
 * bz sync · 自有壳 ItemView（UI v2 4 主导航 + 设置视图）
 *
 * 结构（1:1 对齐冻结原型壳）：
 * - 顶部一条紧凑导航：左侧 4 段 seg「同步 | 设备(冲突数角标挂在冲突) | 冲突 | 记录」，
 *   右侧「立即同步」主按钮（桌面带字、移动图标）+ 齿轮设置按钮（在设置视图时点亮）；
 * - 无授权 / 设置 / 关于文字页签，无任何端底部 tabbar，无重复品牌头；
 * - 「记录」内部维护 versions / trash / ledger 子 tab（跨页面切换保留）；
 * - 设置折叠组 openGroups 在壳内跨重绘保留（默认全收起）。
 *
 * 兼容 main.ts 与 SyncApi 的旧入口：go(page: PageId)、openTarget(target, group?)、
 * goRecords(sub)、openSettingsView(groupId?)、refreshCurrent()。
 * ============================================================ */

import { ItemView, type ViewStateResult, type WorkspaceLeaf } from 'obsidian'
import { h, iconEl } from './kit'
import { t as uiT } from '../i18n'
import type { PageId, PageHandle } from './contract'
import type { PageCtx } from './contract'
import {
  navKeyForRoute,
  recordsSubOrDefault,
  resolveCenterTarget,
  type NavKey,
  type RecordsSub,
  type ShellRoute,
} from './nav-model'
import { mountOverviewPage } from './pages/overview'
import { mountDevicesPage } from './pages/devices'
import { mountConflictsPage } from './pages/conflicts'
import { mountRecordsPage } from './pages/records'
import { mountSettingsPage } from './pages/settings'
import type { SyncHost } from './host'

export const VIEW_TYPE = 'bz-sync-shell'

interface PersistedViewState {
  page?: string
  recordsSub?: string
  group?: string
}

export class BzSyncShellView extends ItemView {
  private readonly host: SyncHost
  private route: ShellRoute = { page: 'overview' }
  private recordsSub: RecordsSub = 'versions'
  private openGroups: string[] = []
  private lastMainPage: NavKey = 'overview'
  private syncingTop = false

  /** 兼容旧代码可能读取的当前页（PageId 语义）。 */
  page: PageId = 'overview'

  private topbarEl: HTMLElement | null = null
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
    }
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const st = (state && typeof state === 'object' ? state : {}) as PersistedViewState & { openGroups?: unknown }
    if (Array.isArray(st.openGroups)) {
      this.openGroups = st.openGroups.filter((x): x is string => typeof x === 'string')
    }
    if (st.recordsSub) this.recordsSub = recordsSubOrDefault(st.recordsSub)
    if (this.topbarEl) {
      this.applyTarget(st.page ?? 'overview', st.group, true)
    } else if (st.page) {
      const r = resolveCenterTarget(st.page)
      if (r.openGroup && !this.openGroups.includes(r.openGroup)) this.openGroups.push(r.openGroup)
      this.route = { ...r, ...(r.page === 'records' ? { recordsSub: r.recordsSub ?? this.recordsSub } : {}) }
      this.page = this.legacyPageId(this.route)
    }
    if (st.group && !this.openGroups.includes(st.group)) this.openGroups.push(st.group)
    await super.setState({ page: this.route.page, recordsSub: this.recordsSub, openGroups: [...this.openGroups] }, result)
  }

  override async onOpen(): Promise<void> {
    this.contentEl.replaceChildren()
    this.contentEl.classList.add('bz-sync-shell', 'bz-sync-v2-shell')
    this.topbarEl = h('div', { cls: 'bz-sync-vtopbar' })
    this.pageHostEl = h('div', { cls: 'bz-sync-page-host' })
    this.scrollEl = h('div', {
      cls: 'bz-sync-scroll',
      children: [this.pageHostEl, h('div', { cls: 'bz-sync-bottom-pad' })],
    })
    this.contentEl.append(this.topbarEl, this.scrollEl)
    this.renderTopbar()
    this.mountCurrentPage()
  }

  override async onClose(): Promise<void> {
    this.destroyPage()
    this.topbarEl = null
    this.scrollEl = null
    this.pageHostEl = null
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
    }
  }

  /** 旧 PageId 入口兼容映射。 */
  go(page: PageId): void {
    this.openTarget(page)
  }

  goRecords(sub: RecordsSub): void {
    this.recordsSub = sub
    this.openTarget('records')
  }

  openSettingsGroup(groupId: string): void {
    this.applyTarget('settings', groupId)
  }

  openSettingsView(groupId?: string): void {
    this.applyTarget('settings', groupId)
  }

  refreshCurrent(): void {
    if (!this.topbarEl || !this.pageHostEl) return
    this.renderTopbar()
    this.mountCurrentPage()
  }

  /** 统一外部 / API 目标入口：支持 overview/devices/conflicts/records/versions/trash/ledger/settings/license 等。 */
  openTarget(target?: string, group?: string): void {
    this.applyTarget(target ?? 'overview', group)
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
      if (g && !this.openGroups.includes(g)) this.openGroups = [...this.openGroups, g]
    } else {
      this.lastMainPage = navKeyForRoute({ page: nextPage }) ?? this.lastMainPage
    }

    this.route = { page: nextPage }
    this.page = this.legacyPageId(this.route)
    if (!fromState || this.topbarEl) {
      this.renderTopbar()
      this.mountCurrentPage()
    }
  }

  private destroyPage(): void {
    this.handle?.destroy()
    this.handle = null
  }

  private runTopSync(): void {
    if (this.syncingTop) return
    this.syncingTop = true
    this.renderTopbar()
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
    const conflictsCount = this.host.engine.listConflicts().length

    const items: Array<{ id: NavKey; label: string; count?: number }> = [
      { id: 'overview', label: uiT('nav.sync') },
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
          events: { click: () => this.openTarget(it.id) },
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
            this.openTarget(this.lastMainPage)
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
    switch (this.route.page) {
      case 'overview':
        this.handle = mountOverviewPage(ctx, hostEl)
        break
      case 'devices':
        this.handle = mountDevicesPage(ctx, hostEl)
        break
      case 'conflicts':
        this.handle = mountConflictsPage(ctx, hostEl)
        break
      case 'records':
        this.handle = mountRecordsPage(ctx, hostEl, {
          sub: this.recordsSub,
          onSubChange: (sub) => {
            this.recordsSub = sub
            this.page = sub
          },
        })
        break
      case 'settings':
        this.handle = mountSettingsPage(ctx, hostEl, {
          isMobile: this.isMobileDevice(),
          openGroups: this.openGroups,
          onOpenGroupsChange: (ids) => {
            this.openGroups = ids
          },
        })
        break
    }
  }
}
