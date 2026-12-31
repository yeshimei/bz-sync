/* ============================================================
 * 顶栏更新提醒条（壳第 1 页配套）
 *
 * 数据来自 host.updateState()：有新版本时通栏展示铃铛 + 文案。
 * 「去下载」打开 Release 页；「忽略本次」调 host.dismissUpdate()。
 * 无更新时整条隐藏（复用 .bz-sync-hidden）。
 *
 * 挂载方式（主线程在 shell-view / main.ts 接线，本批次不替你改）：
 *   import { createUpdateBar } from './update-bar'
 *   const updateBar = createUpdateBar(host, t)
 *   // 顶栏之后、内容区之前插入：
 *   body.prepend(updateBar.el) // 或 body.insertBefore(updateBar.el, pageRoot)
 *   // 状态变化 / 语言切换后刷新：updateBar.refresh()
 *   // 视图关闭时：updateBar.destroy()
 * ============================================================ */

import { button, h, iconEl } from './kit'
import type { SyncHost } from './host'
import type { TFn } from '../i18n'
import { RELEASE_URL } from '../data/links'

export interface UpdateBarHandle {
  /** 提醒条根节点，交给壳挂到顶栏与内容区之间。 */
  el: HTMLElement
  /** 重读 host.updateState() 并重渲染（忽略后、状态变化后调用）。 */
  refresh(): void
  /** 从 DOM 移除并释放引用。 */
  destroy(): void
}

export function createUpdateBar(host: SyncHost, t: TFn): UpdateBarHandle {
  const el = h('div', { cls: 'bz-sync-update-bar' })
  const icon = iconEl('bell', 'bz-sync-update-bar-icon')
  const text = h('span', { cls: 'bz-sync-update-bar-text' })
  const actions = h('div', { cls: 'bz-sync-update-bar-actions' })
  el.append(icon, text, actions)

  const downloadBtn = button('plain', {
    label: t('update.download'),
    onClick: () => host.openLink(RELEASE_URL),
  })
  const ignoreBtn = button('plain', {
    label: t('update.ignore'),
    onClick: () => {
      host.dismissUpdate()
      refresh()
    },
  })

  function refresh(): void {
    const state = host.updateState()
    if (!state.hasUpdate || !state.latest) {
      el.classList.add('bz-sync-hidden')
      actions.replaceChildren()
      return
    }
    el.classList.remove('bz-sync-hidden')
    text.textContent = t('update.new', { v: state.latest })
    actions.replaceChildren(downloadBtn, ignoreBtn)
  }

  refresh()

  return {
    el,
    refresh,
    destroy(): void {
      el.remove()
    },
  }
}
