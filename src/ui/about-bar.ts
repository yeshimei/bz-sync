/* ============================================================
 * 设置页品牌头 aboutBar（原型 aboutBar 1:1，reader 质感）
 *
 * 铜底/主题色 sync 图标 + bz sync + 版本 + 单枚授权徽章 + 五出口链接；
 * VIDEO_TUTORIAL_URL 为空时隐藏视频教程链接（不留点不动的死入口）。
 * 移动端链接排成两行（两组各自 flex 排列），桌面端横向一行带点分隔。
 * ============================================================ */

import { h, iconEl } from './kit'
import { QQ_GROUP_NUMBER } from '../data/links'
import type { TFn } from '../i18n'
import type { AboutBarBadge } from './lic-model'

export interface AboutBarOptions {
  version: string
  badge: AboutBarBadge
  t: TFn
  tutorialsUrl: string
  showQq: boolean
  onGitHub: () => void
  onTutorials: () => void
  onCopyGroup: () => void
  onSupport: () => void
  onChangelog: () => void
}

function linkButton(icon: string, label: string, onClick: () => void, extraNode?: HTMLElement): HTMLButtonElement {
  return h('button', {
    cls: 'bz-sync-aboutlink',
    attr: { type: 'button' },
    events: { click: () => onClick() },
    children: [iconEl(icon), h('span', { text: label }), ...(extraNode ? [extraNode] : [])],
  })
}

export function buildAboutBar(opts: AboutBarOptions): HTMLElement {
  const { t } = opts

  const leftLinks: HTMLButtonElement[] = [linkButton('github', 'GitHub', opts.onGitHub)]
  if (opts.tutorialsUrl) {
    leftLinks.push(linkButton('book', t('ui2.tutorials'), opts.onTutorials))
  }
  if (opts.showQq) {
    leftLinks.push(
      linkButton(
        'message-circle',
        t('ui2.qqLabel'),
        opts.onCopyGroup,
        h('span', { cls: 'bz-sync-al-num', text: QQ_GROUP_NUMBER }),
      ),
    )
  }

  const rightLinks: HTMLButtonElement[] = [
    linkButton('heart', t('about.support'), opts.onSupport),
    linkButton('clock', t('about.changelog'), opts.onChangelog),
  ]

  const groupWithDots = (links: HTMLButtonElement[]): HTMLElement => {
    const g = h('div', { cls: 'bz-sync-al-group' })
    links.forEach((btn, idx) => {
      if (idx > 0) g.append(h('span', { cls: 'bz-sync-aldot' }))
      g.append(btn)
    })
    return g
  }

  const linksWrap = h('div', { cls: 'bz-sync-aboutbar-links' })
  linksWrap.append(groupWithDots(leftLinks), h('span', { cls: 'bz-sync-aldot bz-sync-aldot-mid' }), groupWithDots(rightLinks))

  const badgeChildren = [...(opts.badge.withSeal ? [iconEl('badge-check')] : []), h('span', { text: opts.badge.label })]

  return h('div', {
    cls: 'bz-sync-aboutbar',
    children: [
      h('div', {
        cls: 'bz-sync-aboutbar-top',
        children: [
          h('div', { cls: 'bz-sync-brand-mark', children: [iconEl('refresh-cw')] }),
          h('div', {
            cls: 'bz-sync-aboutbar-id',
            children: [
              h('div', { cls: 'bz-sync-aboutbar-name', text: 'bz sync' }),
              h('div', { cls: 'bz-sync-aboutbar-ver', text: `v${opts.version}` }),
            ],
          }),
          h('span', { cls: ['bz-sync-vpill', `bz-sync-vpill-${opts.badge.tone}`, 'bz-sync-aboutbar-badge'], children: badgeChildren }),
        ],
      }),
      linksWrap,
    ],
  })
}
