/* ============================================================
 * 三源取数（src/license/remote-source.ts，纯核心）
 *
 * 在线资源三条平的：GitHub、GitHub 反代、码云。三者同一套探活、
 * 同一套超时、同一套降级，区别只有优先级——GitHub 先，反代之，码云最后。
 *
 * 为什么不能只靠 GitHub：国内直连 raw.githubusercontent.com 常失败，
 * 而且失败得很慢（要等 TCP 超时）。只留两条腿时，一次启动能把首屏钉住
 * 十几秒；有了反代，国内用户多数时候第一条就能拿到。
 *
 * 取数按优先级逐个试，一个拿不到就换下一个；拿不到的源标坏几分钟。
 * 内容不合法（反代返回 HTML 错误页）只换源、不标坏——可能只是这个
 * 文件还没推到那条源上，不是整条源挂了。
 *
 * 网络通道由调用方注入（平台层 license-http），本模块不 import obsidian，
 * 便于在 Node 下纯函数测试。
 * ============================================================ */

/** 三条源，优先级就是这个顺序 */
export type SourceId = 'github' | 'proxy' | 'gitee'

export const SOURCE_ORDER: readonly SourceId[] = ['github', 'proxy', 'gitee']

/** GitHub 反代前缀：后面直接拼 GitHub 的完整地址 */
export const PROXY_PREFIX = 'https://gh-proxy.com/'

/** 小 JSON 的单源上限（名单、配置、支持者、版本清单都在这一档） */
export const TIMEOUT_JSON_MS = 15_000

/** 某条源取数失败后，多久之内不再先试它 */
export const BAD_TTL_MS = 5 * 60 * 1000

/** 一个功能最多等多久：够三条源各超时一次（15 × 3），不会只试到一半就放弃 */
export const BUDGET_MS = 45_000

/** 某条源取数失败后的结构化结果：null 正文 / 抛错都算这条源没拿到 */
export type SourceFetch = (source: SourceId, timeoutMs: number) => Promise<string | null>

const badUntil: Record<SourceId, number> = { github: 0, proxy: 0, gitee: 0 }

/** 某条 GitHub 地址对应的反代地址 */
export function proxyUrl(url: string): string {
  return PROXY_PREFIX + url
}

/** 破缓存：三条源各自会缓存，参数换一个就是新地址 */
export function withBust(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`
}

/** 标坏一条源：接下来的几分钟先不试它 */
export function markBad(source: SourceId, now = Date.now()): void {
  badUntil[source] = now + BAD_TTL_MS
}

/**
 * 当前可试的源，按优先级。
 * 三条都被标坏时**退回完整顺序**——宁可白试一次，也不能因为一张过期的
 * 健康表让功能彻底不出声。
 */
export function healthyOrder(now = Date.now()): SourceId[] {
  const list = SOURCE_ORDER.filter((id) => badUntil[id] <= now)
  return list.length ? list : [...SOURCE_ORDER]
}

export interface PickOpts {
  /** 单源上限，缺省 15 秒 */
  timeoutMs?: number
  /** 整个功能的总预算，缺省 45 秒 */
  budgetMs?: number
}

/**
 * 按优先级取第一份**内容合法**的正文。
 *
 * `accept` 由调用方给：名单验签、清单查 id、配置查必填字段——不合法就
 * 换下一条源，但不标坏（内容问题不等于通道问题）。
 */
export async function fetchFirstValid(
  fetchOne: SourceFetch,
  accept: (text: string) => boolean,
  opts: PickOpts = {},
): Promise<{ text: string; source: SourceId } | null> {
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_JSON_MS
  const deadline = Date.now() + (opts.budgetMs ?? BUDGET_MS)
  for (const id of healthyOrder()) {
    const left = deadline - Date.now()
    if (left <= 0) return null
    let text: string | null = null
    try {
      text = await fetchOne(id, Math.min(timeoutMs, left))
    } catch {
      text = null
    }
    if (text == null) {
      markBad(id)
      continue
    }
    if (accept(text)) return { text, source: id }
  }
  return null
}

/** 清空坏标记（测试隔离用） */
export function _resetRemoteSourceForTests(): void {
  badUntil.github = 0
  badUntil.proxy = 0
  badUntil.gitee = 0
}
