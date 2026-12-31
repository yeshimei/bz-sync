/* ============================================================
 * bz sync · 自有壳（ItemView）
 *
 * 单视图壳：顶栏（品牌 + 页签 + 右侧动作）+ 内容区 + 移动端底栏。
 * 页面按 contract.ts 签名挂载；本批次 8 个导航页 + about 均为占位实现。
 *
 * 接线：main.ts 用 `new BzSyncShellView(leaf, host)` 注册视图并打开。
 * ============================================================ */

import { ItemView, type Modal, type WorkspaceLeaf } from 'obsidian'

import { t } from '../i18n'
import { h, iconButton, iconEl } from './kit'
import type { PageCtx, PageHandle, PageId, PageMount } from './contract'
import type { SyncHost } from './host'

import { mountAboutPage } from './pages/about'
import { createUpdateBar, type UpdateBarHandle } from './update-bar'
import { openChangelogModal } from './modals/changelog'
import { SupportModal } from './modals/support'
import { openAnnouncementModal } from './modals/announcement'
import { resolveAnnouncement } from '../data/changelog'
import {
  isAnnouncementSeen,
  markAnnouncementSeen,
  readSeenIdsFromAdapter,
  type SeenAdapter,
} from '../data/announcement-seen'
import { mountConflictsPage } from './pages/conflicts'
import { mountDevicesPage } from './pages/devices'
import { mountLedgerPage } from './pages/ledger'
import { mountLicensePage } from './pages/license'
import { mountOverviewPage } from './pages/overview'
import { mountSettingsPage } from './pages/settings'
import { mountTrashPage } from './pages/trash'
import { mountVersionsPage } from './pages/versions'

export const VIEW_TYPE = 'bz-sync-shell'

/** 导航页签顺序（about 不在页签里，由顶栏动作进入）。 */
const NAV_ITEMS: ReadonlyArray<{ id: PageId; icon: string }> = [
  { id: 'overview', icon: 'refresh-cw' },
  { id: 'devices', icon: 'monitor' },
  { id: 'conflicts', icon: 'alert' },
  { id: 'versions', icon: 'history' },
  { id: 'trash', icon: 'trash' },
  { id: 'ledger', icon: 'scroll-text' },
  { id: 'license', icon: 'key-round' },
  { id: 'settings', icon: 'gear' },
]

const PAGE_REGISTRY: Record<PageId, PageMount> = {
  overview: mountOverviewPage,
  devices: mountDevicesPage,
  conflicts: mountConflictsPage,
  versions: mountVersionsPage,
  trash: mountTrashPage,
  ledger: mountLedgerPage,
  license: mountLicensePage,
  settings: mountSettingsPage,
  about: mountAboutPage,
}

export class BzSyncShellView extends ItemView {
  private readonly host: SyncHost
  private current: PageId = 'overview'
  private handle: PageHandle | null = null
  private pageRoot!: HTMLElement
  private navButtons = new Map<PageId, HTMLButtonElement>()
  private overflowMenu: HTMLElement | null = null
  private updateBar: UpdateBarHandle | null = null
  private announced = false

  constructor(leaf: WorkspaceLeaf, host: SyncHost) {
    super(leaf)
    this.host = host
  }

  override getViewType(): string {
    return VIEW_TYPE
  }

  override getDisplayText(): string {
    return t('app.name')
  }

  override async onOpen(): Promise<void> {
    this.contentEl.classList.add('bz-sync-shell')

    const nav = h('nav', { cls: 'bz-sync-nav' })
    for (const item of NAV_ITEMS) {
      const btn = h(
        'button',
        {
          cls: ['bz-sync-nav-tab'],
          attr: { type: 'button', 'data-page': item.id },
          events: { click: () => this.go(item.id) },
          children: [iconEl(item.icon), t(`nav.${item.id}`)],
        },
      )
      this.navButtons.set(item.id, btn)
      nav.append(btn)
    }

    const actions = h('div', { cls: 'bz-sync-top-actions' })
    actions.append(
      iconButton('info', { cls: 'bz-sync-action-aux', label: t('nav.about'), onClick: () => this.go('about') }),
      iconButton('history', { cls: 'bz-sync-action-aux', label: t('about.changelog'), onClick: () => this.openChangelog() }),
      iconButton('heart', { cls: 'bz-sync-action-aux', label: t('about.support'), onClick: () => this.openSupport() }),
      iconButton('refresh-cw', { cls: 'bz-sync-action-sync', label: t('action.syncNow'), onClick: () => this.refresh() }),
      this.buildOverflow(),
    )

    const brand = h('div', {
      cls: 'bz-sync-brand',
      children: [h('span', { cls: 'bz-sync-brand-mark', children: [iconEl('refresh-cw')] }), t('app.name')],
    })

    const topbar = h('header', { cls: 'bz-sync-topbar', children: [brand, nav, actions] })

    this.pageRoot = h('div', { cls: 'bz-sync-page' })
    const body = h('div', { cls: 'bz-sync-body', children: [this.pageRoot] })
    this.updateBar = createUpdateBar(this.host, t)
    body.prepend(this.updateBar.el)

    const tabbar = h('nav', { cls: 'bz-sync-tabbar' })
    for (const item of NAV_ITEMS) {
      tabbar.append(
        h(
          'button',
          {
            cls: ['bz-sync-tabbar-item'],
            attr: { type: 'button', 'data-page': item.id },
            events: { click: () => this.go(item.id) },
            children: [iconEl(item.icon), h('span', { text: t(`nav.${item.id}`) })],
          },
        ),
      )
    }

    this.contentEl.append(topbar, body, tabbar)
    this.activatePage(this.current)
    if (!this.announced) {
      this.announced = true
      void this.checkAnnouncement()
    }
  }

  override async onClose(): Promise<void> {
    this.handle?.destroy()
    this.handle = null
    this.updateBar?.destroy()
    this.updateBar = null
    this.navButtons.clear()
  }

  /** 切到壳内某页（页面批次通过 ctx.go 复用）。 */
  go(page: PageId): void {
    this.activatePage(page)
  }

  private buildOverflow(): HTMLElement {
    const items: ReadonlyArray<{ label: string; onPick: () => void }> = [
      { label: t('nav.about'), onPick: () => this.go('about') },
      { label: t('about.changelog'), onPick: () => this.openChangelog() },
      { label: t('about.support'), onPick: () => this.openSupport() },
    ]
    this.overflowMenu = h('div', {
      cls: 'bz-sync-overflow',
      children: items.map((item) =>
        h('div', {
          cls: 'bz-sync-overflow-item',
          attr: { role: 'menuitem' },
          events: {
            click: () => {
              item.onPick()
              this.closeOverflow()
            },
          },
          text: item.label,
        }),
      ),
    })
    const menuButton = iconButton('ellipsis', {
      label: t('action.more'),
      onClick: () => this.toggleOverflow(),
    })
    return h('div', { cls: 'bz-sync-overflow-wrap', children: [menuButton, this.overflowMenu] })
  }

  private toggleOverflow(): void {
    if (this.overflowMenu?.classList.contains('is-open')) this.closeOverflow()
    else this.overflowMenu?.classList.add('is-open')
  }

  private closeOverflow(): void {
    this.overflowMenu?.classList.remove('is-open')
  }

  private makeCtx(): PageCtx {
    return {
      host: this.host,
      app: this.app,
      t,
      openModal: (modal: Modal) => modal.open(),
      go: (page: PageId) => this.go(page),
    }
  }

  private activatePage(page: PageId): void {
    this.handle?.destroy()
    this.handle = null
    this.current = page
    this.pageRoot.replaceChildren()

    const mount = PAGE_REGISTRY[page]
    this.handle = mount(this.makeCtx(), this.pageRoot)
    this.updateBar?.refresh()

    for (const [id, button] of this.navButtons) {
      button.classList.toggle('is-on', id === page)
    }
  }

  private refresh(): void {
    void this.host.syncAll()
  }

  /** 更新日志弹窗（顶栏 / 溢出菜单共用）。 */
  private openChangelog(): void {
    openChangelogModal(this.makeCtx(), { onReloaded: () => this.updateBar?.refresh() })
  }

  /** 支持作者弹窗（顶栏 / 溢出菜单共用）。 */
  private openSupport(): void {
    new SupportModal(this.app, { host: this.host, t }).open()
  }

  /** 打开同步中心时查一次公告：过滤 / 选文 / 已读判定，通过后开窗并记已读。 */
  private async checkAnnouncement(): Promise<void> {
    const parsed = this.host.announcement()
    if (!parsed) return
    const resolved = resolveAnnouncement(parsed, {
      now: new Date(),
      plugin: 'bz-sync',
      tier: this.host.getAnnouncementTier(),
      locale: navigator.language || '',
    })
    if (!resolved) return
    const adapter = this.app.vault.adapter as SeenAdapter
    // once 公告：判已读 + 记已读；非 once 每次都查、不落已读记录。
    const ids = parsed.once ? await readSeenIdsFromAdapter(adapter) : []
    if (parsed.once && isAnnouncementSeen(ids, resolved.id, this.host.announcementSeenId())) return
    if (parsed.once) {
      await markAnnouncementSeen(adapter, ids, resolved.id)
      this.host.recordAnnouncementSeen(resolved.id)
    }
    openAnnouncementModal(this.makeCtx(), parsed, resolved)
  }
}

/** 供 main.ts 引用的类型再导出。 */
export type { PageCtx, PageHandle, PageId, PageMount } from './contract'
