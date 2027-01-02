/* ============================================================
 * bz sync · 新界面 i18n 入口
 *
 * 新壳 / 页面批次统一从这里取文案：`t(key, vars?)`。
 * 查找顺序：新词典（zh.ts / en.ts）→ 旧词典（strings.ts）→ 原 key。
 * 旧引擎与 main.ts 继续用 strings.ts 的 createT，不受本模块影响。
 *
 * 语言：`auto` 跟随 Obsidian 界面语言（探测源由 main.ts 注入，未注入时退回 navigator.language）；`zh` / `en` 强制固定。
 * ============================================================ */

import { zh as newZh } from './zh'
import { en as newEn } from './en'
import { en as oldEn, zh as oldZh } from './strings'
import type { Lang } from './strings'

export type UiLocale = 'auto' | 'zh' | 'en'
export type ResolvedLocale = Lang

/** 文案函数签名：供 PageCtx.t 类型引用 */
export type TFn = (key: string, vars?: Record<string, string | number>) => string

let forced: UiLocale = 'auto'
/** 可选的语言探测源：由 main.ts 按 Obsidian 界面语言（moment.locale()）注入；未注入时退回 navigator.language。 */
let localeDetector: (() => string) | null = null

/** 注入语言探测源；传 null 恢复默认探测。 */
export function setLocaleDetector(fn: (() => string) | null): void {
  localeDetector = fn
}

function detect(): ResolvedLocale {
  const from =
    (typeof localeDetector === 'function' ? localeDetector() : '') ||
    (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language
      ? navigator.language
      : '')
  return from.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/** 设置语言；`auto` 跟随环境，`zh` / `en` 强制固定。 */
export function setLocale(locale: UiLocale): void {
  forced = locale
}

/** 当前实际生效的语言（auto 已解析成 zh / en）。 */
export function currentLocale(): ResolvedLocale {
  return forced === 'auto' ? detect() : forced
}

/** 当前界面是否为简中。 */
export function isChineseUI(): boolean {
  return currentLocale() === 'zh'
}

/**
 * 取文案；`vars` 替换 `{name}` 占位符。
 * 新 key 缺失时回退旧词典；两边都没有则原样返回 key（便于排查漏 key）。
 */
export function t(key: string, vars?: Record<string, string | number>): string {
  const loc = currentLocale()
  const pack = loc === 'en' ? newEn : newZh
  const oldPack = loc === 'en' ? oldEn : oldZh
  let text: string = pack[key] ?? oldPack[key as keyof typeof oldZh] ?? key
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replace(new RegExp(`\\{${name}\\}`, 'g'), String(value))
    }
  }
  return text
}
