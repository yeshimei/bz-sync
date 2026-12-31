/* ============================================================
 * bz sync · 宿主设置页门牌回调
 *
 * 设置页里点「打开 bz sync」时，先让宿主设置视图收好，再打开自有壳。
 * 不 import 其它插件；只依赖 SyncHost 接口。
 * ============================================================ */

import type { SyncHost } from './host'

/**
 * 从宿主设置页跳到自有壳：
 * 当前正停在宿主设置视图时，等布局就绪后再开壳，避免两个视图抢同一 leaf；
 * 否则直接打开。
 */
export function afterHostSettingsClosed(host: SyncHost): void {
  const activeLeaf = host.app.workspace.getMostRecentLeaf()
  const inSettings = activeLeaf?.view?.getViewType?.() === 'setting'
  if (inSettings) {
    host.app.workspace.onLayoutReady(() => host.openCenter())
  } else {
    try {
      const settingApi = (host.app as unknown as { setting?: { close?: () => void } }).setting
      settingApi?.close?.()
    } catch {
      // 宿主未暴露关闭设置弹窗接口时忽略
    }
    host.openSettings()
  }
}
