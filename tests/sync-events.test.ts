import { afterEach, describe, expect, it, vi } from 'vitest'

import { createThrottledDomainEmitter, emitDomainChanged, DOMAIN_CHANGE_EVENT } from '../src/api/events'

type Listener = (e: Event) => void

function makeBus() {
  const map = new Map<string, Set<Listener>>()
  return {
    addEventListener(type: string, fn: Listener): void {
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: Listener): void {
      map.get(type)?.delete(fn)
    },
    dispatchEvent(e: Event): boolean {
      map.get(e.type)?.forEach((fn) => fn(e))
      return true
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('bz:domain-changed 事件派发', () => {
  it('document 与 window 双通道都收到，detail 为 bz-sync / sync', () => {
    const doc = makeBus()
    const win = makeBus()
    vi.stubGlobal('document', doc)
    vi.stubGlobal('window', win)

    const docEvents: CustomEvent[] = []
    const winEvents: CustomEvent[] = []
    doc.addEventListener(DOMAIN_CHANGE_EVENT, (e) => docEvents.push(e as CustomEvent))
    win.addEventListener(DOMAIN_CHANGE_EVENT, (e) => winEvents.push(e as CustomEvent))

    emitDomainChanged()

    expect(docEvents).toHaveLength(1)
    expect(winEvents).toHaveLength(1)
    expect(docEvents[0]?.detail).toEqual({ plugin: 'bz-sync', domain: 'sync' })
    expect(winEvents[0]?.detail).toEqual({ plugin: 'bz-sync', domain: 'sync' })
  })

  it('无 DOM 环境静默跳过，不抛错', () => {
    vi.stubGlobal('document', undefined)
    vi.stubGlobal('window', undefined)
    expect(() => emitDomainChanged()).not.toThrow()
  })

  it('节流窗口内只发一次，收尾补一次', () => {
    vi.useFakeTimers()
    const win = {
      ...makeBus(),
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
      clearTimeout: (id: number) => clearTimeout(id as unknown as NodeJS.Timeout),
    }
    vi.stubGlobal('window', win)
    const counts: number[] = []
    win.addEventListener(DOMAIN_CHANGE_EVENT, () => counts.push(1))

    const emit = createThrottledDomainEmitter(1_000)
    emit()
    emit()
    emit()
    expect(counts).toHaveLength(1)

    emit()
    vi.advanceTimersByTime(1_000)
    expect(counts).toHaveLength(2)
    vi.useRealTimers()
  })
})
