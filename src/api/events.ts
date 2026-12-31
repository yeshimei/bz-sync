/**
 * 跨插件域变更事件：同步完成 / 新冲突 / 设备上下线 / 暂停切换 / 授权变化时，
 * 通知 bz-home 按域刷新。事件名与 detail 口径照 bz-home `onDomainChange` 的约定：
 * `bz:domain-changed`，detail `{ plugin, domain }`。
 *
 * 为什么 document / window 双投：宿主监听挂在 document 上，晚加载的旧写法
 * 可能挂 window；两边都发一次，谁先谁后都能收到。无 DOM 环境（Node 测试）静默跳过。
 */

export const DOMAIN_CHANGE_EVENT = 'bz:domain-changed'

export const SYNC_DOMAIN_DETAIL = { plugin: 'bz-sync', domain: 'sync' } as const

function targets(): Array<EventTarget | null> {
  const list: Array<EventTarget | null> = []
  if (typeof document !== 'undefined' && document !== null) list.push(document)
  if (typeof window !== 'undefined' && window !== null) list.push(window)
  return list
}

/** 派发一次域变更事件；任何一端派发失败都不影响另一端，也不抛到业务层。 */
export function emitDomainChanged(): void {
  let event: Event | null = null
  try {
    event = new CustomEvent(DOMAIN_CHANGE_EVENT, { bubbles: true, detail: { ...SYNC_DOMAIN_DETAIL } })
  } catch {
    return
  }
  for (const target of targets()) {
    if (!target || typeof target.dispatchEvent !== 'function') continue
    try {
      target.dispatchEvent(event)
    } catch {
      /* 单个目标不可用不影响其余目标 */
    }
  }
}

/**
 * 节流版派发：窗口内多次变化只发一次，收尾在 `intervalMs` 后补一次。
 * 返回的函数即节流后的触发口；不需要收场时忽略返回值即可。
 */
export function createThrottledDomainEmitter(intervalMs = 1_000): () => void {
  let lastAt = 0
  let timer: number | null = null

  const flush = (): void => {
    timer = null
    lastAt = Date.now()
    emitDomainChanged()
  }

  return () => {
    const now = Date.now()
    if (now - lastAt >= intervalMs) {
      if (timer) {
        window.clearTimeout(timer)
        timer = null
      }
      flush()
      return
    }
    if (timer) return
    timer = window.setTimeout(flush, intervalMs - (now - lastAt))
  }
}
