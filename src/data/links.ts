/* ============================================================
 * 固定外链（src/data/links.ts，纯核心）
 *
 * 所有去处集中在这一份：仓库、Release、市场搜索词、QQ 群、赞助 / 购买、
 * 视频教程。别处不写裸 URL，改链接只改这里。
 *
 * 语言判断由调用方传入（isChinese），本模块不 import i18n / obsidian，
 * 便于在 Node 下纯函数测试。
 * ============================================================ */

/** 赞助店（链动小铺）：简中界面「支持作者」的去处 */
export const SPONSOR_URL = 'https://wzyp.cn/shop/IFCEI5I3'

/** 国际店（Creem）：非简中界面「购买 / 支持作者」去处，三插件共用一份商品与激活码体系 */
export const PURCHASE_URL_INTL = 'https://www.creem.io/stores/baizai'

/** QQ 交流群号（更新日志页脚 / 关于页共用） */
export const QQ_GROUP_NUMBER = '1130883117'

/** 仓库地址：「给个 Star」与「去 GitHub 下载」共用 */
export const REPO_URL = 'https://github.com/yeshimei/bz-sync'

/** Release 页：更新提示里「去下载」的去处（latest 随发版自动指向最新一版） */
export const RELEASE_URL = 'https://github.com/yeshimei/bz-sync/releases/latest'

/** 许可证文件（关于页许可入口） */
export const LICENSE_URL = 'https://github.com/yeshimei/bz-sync/blob/main/LICENSE'

/** 插件在社区插件市场的搜索词（点「去市场」时填进搜索框） */
export const MARKET_QUERY = 'bz sync'

/**
 * 视频教程地址。
 *
 * 暂无教程：空串，调用方据此隐藏入口；有片子后填这里，按语言分流。
 */
export const VIDEO_TUTORIAL_URL = ''

/** 购买链接：简中走赞助店，其余语言走国际店 */
export function purchaseUrl(isChinese: boolean = true): string {
  return isChinese ? SPONSOR_URL : PURCHASE_URL_INTL
}

/** 教程地址：没有教程时返回空串，调用方隐藏入口 */
export function videoTutorialUrl(isChinese: boolean = true): string {
  return VIDEO_TUTORIAL_URL && isChinese ? VIDEO_TUTORIAL_URL : ''
}

/** QQ 群加群链接（兜底可直接用群号） */
export function qqGroupUrl(): string {
  return `https://qm.qq.com/q/${QQ_GROUP_NUMBER}`
}

/**
 * 交给系统浏览器打开；桌面端优先 electron.shell.openExternal，
 * 拿不到（移动端 / WebView）退回 window.open。
 */
export function openExternalUrl(url: string): void {
  if (!url) return
  try {
    const req = (window as unknown as { require?: (m: string) => unknown }).require
    const electron = req?.('electron') as
      | { shell?: { openExternal?: (u: string) => Promise<void> | void } }
      | undefined
    if (electron?.shell?.openExternal) {
      void electron.shell.openExternal(url)
      return
    }
  } catch {
    /* 移动端 / 拿不到 electron：走下面的兜底 */
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

/**
 * `2026-11-10` → `2026.11.10`。
 *
 * 名单是同一份数据、两种界面语言，点分写法在哪一版都读得通；解析不了
 * 就原样返回，不猜。
 */
export function formatRewardDate(iso: string): string {
  const raw = String(iso ?? '').trim()
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw)
  if (!m) return raw
  const [, y, mo, d] = m
  if (y === undefined || mo === undefined || d === undefined) return raw
  return `${y}.${mo.padStart(2, '0')}.${d.padStart(2, '0')}`
}
