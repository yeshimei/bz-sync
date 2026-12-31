/* ============================================================
 * bz sync · 关于页
 *
 * 品牌 + 版本 + 当前档位徽章；出口：GitHub 仓库 / 社区插件市场 / 视频教程 /
 * QQ 群 / 支持作者 / 更新日志 / 许可证；外链一律走 host.openLink。
 * ============================================================ */
import type { App } from 'obsidian'

import {
  LICENSE_URL,
  MARKET_QUERY,
  QQ_GROUP_NUMBER,
  REPO_URL,
  qqGroupUrl,
  videoTutorialUrl,
} from '../../data/links'
import { isChineseUI, type TFn } from '../../i18n'
import type { PageCtx, PageHandle } from '../contract'
import { badge, button, card, h, iconEl, type BadgeTone } from '../kit'
import { openChangelogModal } from '../modals/changelog'
import { PatronsModal } from '../modals/patrons'
import { SupportModal } from '../modals/support'

interface HostSetting {
  open?: () => void
  openTabById?: (id: string) => void
}

/** 打开第三方插件市场并把搜索词填好；任一步失败只停在插件页，不报错。 */
function openMarket(app: App, query: string): void {
  const setting = (app as unknown as { setting?: HostSetting }).setting
  if (!setting?.open) return
  setting.open()
  setting.openTabById?.('community-plugins')

  window.setTimeout(() => {
    const browse = document.querySelector<HTMLElement>('.vertical-tab-content button.mod-cta')
    browse?.click()
    window.setTimeout(() => {
      const modals = document.body.querySelectorAll<HTMLElement>('.modal-container')
      for (let i = modals.length - 1; i >= 0; i -= 1) {
        const modal = modals[i]
        if (!modal) continue
        if (modal.querySelector('.vertical-tab-content')) continue
        const input = modal.querySelector('input[type="search"]')
        if (input instanceof HTMLInputElement) {
          input.value = query
          input.dispatchEvent(new Event('input', { bubbles: true }))
          break
        }
      }
    }, 220)
  }, 160)
}

const FREE_META: { tone: BadgeTone; label: string } = { tone: 'base', label: 'license.free' }

const TIER_META: Record<string, { tone: BadgeTone; label: string }> = {
  free: FREE_META,
  grace: FREE_META,
  invalid: FREE_META,
  pro: { tone: 'accent', label: 'license.pro' },
  patron: { tone: 'ok', label: 'license.patron' },
  expired: { tone: 'warn', label: 'license.expired' },
  revoked: { tone: 'danger', label: 'license.revoked' },
}

export function mountAboutPage(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx

  const openSupport = (): void => {
    ctx.openModal(
      new SupportModal(ctx.app, {
        host,
        t: ctx.t,
        openPatrons: () => ctx.openModal(new PatronsModal(ctx.app, { host, t: ctx.t })),
      }),
    )
  }

  const openChangelog = (): void => {
    openChangelogModal(ctx)
  }

  const render = (): void => {
    root.replaceChildren()
    root.classList.add('bz-sync-about-page')
    const tier = host.getLicenseState().tier
    const meta = TIER_META[tier] ?? FREE_META
    const isZh = isChineseUI()
    const tutorial = videoTutorialUrl(isZh)

    const head = h(
      'div',
      { cls: 'bz-sync-about-head' },
      [
        h('span', { cls: 'bz-sync-brand-mark', children: [iconEl('refresh-cw')] }),
        h('div', {
          cls: 'bz-sync-row-main',
          children: [
            h('div', { cls: 'bz-sync-card-title', text: t('app.name') }),
            h('div', { cls: 'bz-sync-row-meta', text: t('about.version', { v: host.version }) }),
          ],
        }),
        badge(meta.tone, t(meta.label)),
      ],
    )

    const actions: HTMLElement[] = [
      button('ink', {
        icon: 'github',
        label: t('about.github'),
        onClick: () => host.openLink(REPO_URL),
      }),
      button('ink', {
        icon: 'store',
        label: t('about.market'),
        onClick: () => openMarket(ctx.app, MARKET_QUERY),
      }),
    ]
    if (tutorial) {
      actions.push(
        button('ink', {
          icon: 'book',
          label: t('about.tutorial'),
          onClick: () => host.openLink(tutorial),
        }),
      )
    }
    actions.push(
      button('ink', {
        icon: 'message-circle',
        label: t('about.qq'),
        children: [h('span', { cls: 'bz-sync-row-meta', text: QQ_GROUP_NUMBER })],
        onClick: () => host.openLink(qqGroupUrl()),
      }),
      button('ink', {
        icon: 'heart',
        label: t('about.support'),
        onClick: openSupport,
      }),
      button('ink', {
        icon: 'clock',
        label: t('about.changelog'),
        onClick: openChangelog,
      }),
      button('ink', {
        icon: 'file-text',
        label: t('about.license'),
        onClick: () => host.openLink(LICENSE_URL),
      }),
    )

    const cardEl = card({
      children: [
        head,
        h('div', { cls: 'bz-sync-about-actions', children: actions }),
        h('div', { cls: 'bz-sync-about-note', text: t('about.privacyNote') }),
      ],
    })
    root.append(cardEl)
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

// 保留 TFn / App 类型引用，弹窗构造与后续扩展使用。
export type { TFn, App }
