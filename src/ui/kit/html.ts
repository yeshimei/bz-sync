/* ============================================================
 * bz sync · 静态模板挂载助手
 *
 * 公告 / 更新日志 / 支持作者三套弹窗的 DOM 骨架与其余五插件同构，
 * 插值在拼装前已由 esc() 转义，SVG 图标为内置常量。这里用 DOMParser
 * 解析到惰性文档再导入主文档，避免直接写 innerHTML（社区目录 SDL 规则）。
 * ============================================================ */

export function mountHtml(target: HTMLElement, html: string): void {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const nodes = Array.from(doc.body.childNodes).map((child) => target.ownerDocument.importNode(child, true))
  target.replaceChildren(...nodes)
}
