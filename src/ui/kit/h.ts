/* ============================================================
 * bz sync · DOM 助手 h()
 *
 * 纯 DOM 构造：class / 属性 / 事件 / 文本 / 子节点，不碰 innerHTML。
 * 元素类型按 tag 推断，便于在页面批次里直接拿到对应 HTMLElement 子类型。
 * ============================================================ */

export type KitChild = HTMLElement | Text | Node | string | null | undefined | false

/** class 字符串（空格分隔）或嵌套 class 数组（允许空槽位） */
export type Cls = string | readonly (Cls | false | undefined)[]

export interface HOptions {
  /** 追加 class */
  cls?: Cls
  /** 普通属性（value / placeholder / role / data-* 等） */
  attr?: Record<string, string>
  /** 事件监听（click / change / keydown …） */
  events?: Record<string, (event: Event) => void>
  /** 直接写入的文本节点（与 children 二选一，文本在前） */
  text?: string
  /** 子节点 */
  children?: readonly KitChild[]
}

function toClassList(cls: Cls): string[] {
  if (typeof cls === 'string') return cls.split(/\s+/).filter(Boolean)
  return cls.flatMap((item) => (item ? toClassList(item) : []))
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts: HOptions = {},
  children?: readonly KitChild[],
): HTMLElementTagNameMap[K] {
  const el = createEl(tag)

  if (opts.cls) {
    for (const item of toClassList(opts.cls)) el.classList.add(item)
  }
  if (opts.attr) {
    for (const [name, value] of Object.entries(opts.attr)) el.setAttribute(name, value)
  }
  if (opts.events) {
    for (const [name, listener] of Object.entries(opts.events)) el.addEventListener(name, listener)
  }
  if (typeof opts.text === 'string' && opts.text) el.append(opts.text)
  const kids = children ?? opts.children
  if (kids) {
    for (const child of kids) {
      if (child === null || child === undefined || child === false) continue
      el.append(child)
    }
  }
  return el
}

/** 清空节点全部子节点。 */
export function clear(el: HTMLElement): void {
  el.replaceChildren()
}

/** 取数组里第一个非空子节点用的小工具。 */
export function firstValid<T>(items: readonly (T | null | undefined)[]): T | undefined {
  return items.find((item): item is T => item !== null && item !== undefined)
}
