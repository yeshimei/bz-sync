import { describe, expect, it, vi } from 'vitest'

import { SyncSurface, cardPayloadBytes } from '../src/integration/surface'
import type { SurfaceActResult, SyncSurfaceHost } from '../src/integration/surface-host'
import type { SyncSnap } from '../src/api/snapshot'

const HOST_KEY = 'bz-home:surface'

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

/** 假 window：事件总线 + 与 Obsidian 一致的 window.* 定时器占位。 */
function fakeWindow() {
  return Object.assign(makeBus(), {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  })
}

function snapOf(over: Partial<SyncSnap> = {}): SyncSnap {
  return {
    status: 'ok',
    loadedAt: 1,
    paused: false,
    syncing: false,
    online: true,
    lastSyncAt: 1_000,
    devices: { total: 2, online: 1 },
    conflicts: { count: 0 },
    recent: [],
    storage: { bytes: 100, versions: 3, backups: 1 },
    license: { tier: 'free', status: 'free' },
    ...over,
  }
}

function setupSurface(bridgeOver: Partial<SyncSurfaceHost> = {}) {
  const posted: unknown[] = []
  const leaves: Array<{ id: string; reason?: string }> = []
  const acts: Array<{ action: string; payload: unknown }> = []
  const settingsWritten: Array<{ key: string; value: boolean | string }> = []
  interface CapturedHandlers {
    act: (action: string, payload?: unknown) => Promise<{ ok: boolean; message?: string; effects?: Array<{ kind: string; command?: string; target?: string }> }>
    config: (key: string, value: boolean | string) => Promise<{ ok: boolean; message?: string }>
  }
  let captured: { provider: Record<string, unknown>; handlers: CapturedHandlers } | null = null

  const api = {
    v: 1,
    hello(provider: Record<string, unknown>, handlers: CapturedHandlers) {
      captured = { provider, handlers }
      return { ok: true }
    },
    post(msg: unknown): void {
      posted.push(msg)
    },
    leave(id: string, reason?: string): void {
      leaves.push({ id, reason })
    },
  }

  const bridge: SyncSurfaceHost = {
    version: '0.1.0',
    homepage: 'https://github.com/yeshimei/bz-sync',
    snapshot: vi.fn(async () => snapOf()),
    act: async (action, payload) => {
      acts.push({ action, payload })
      return { ok: true, effects: [{ kind: 'command', command: 'bz-sync:open-center' }, { kind: 'hologram' as never }] }
    },
    runCommand: () => true,
    readSettings: () => ({}),
    writeSetting: async (key, value) => {
      settingsWritten.push({ key, value })
      return { ok: true }
    },
    t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
    ...bridgeOver,
  }

  const win = fakeWindow()
  ;(win as Record<string, unknown>)[HOST_KEY] = api
  const doc = makeBus()
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)

  const surface = new SyncSurface(bridge)
  surface.start()

  return { surface, posted, leaves, acts, settingsWritten, captured: () => captured, api, bus: doc }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('sync surface 握手与元数据', () => {
  it('hello 声明 provider id / 名 / 色 / 图标 / 作用域 / 设置 schema', async () => {
    const { captured } = setupSurface()
    await flush()
    const provider = captured()?.provider
    expect(provider?.id).toBe('bz-sync')
    expect(provider?.name).toBe('bz sync')
    expect(provider?.version).toBe('0.1.0')
    expect(provider?.homepage).toBe('https://github.com/yeshimei/bz-sync')
    expect(provider?.icon).toBe('refresh-cw')
    expect(provider?.accent).toBe('#2E7D8C')
    expect(provider?.scopes).toEqual(['read'])
    expect(typeof provider?.order).toBe('number')

    const settings = provider?.settings as { groups: Array<{ id: string; items: Array<{ id: string; kind: string }> }> }
    expect(settings.groups.length).toBeLessThanOrEqual(6)
    const items = settings.groups.flatMap((g) => g.items)
    expect(items.length).toBeLessThanOrEqual(12)
    for (const item of items) {
      expect(item.id).toMatch(/^[a-z0-9_-]+$/)
      expect(['switch', 'segment']).toContain(item.kind)
    }
  })
})

describe('sync surface 推卡', () => {
  it('同步中推 live 卡，有冲突推 alert 卡，空闲推 ambient 卡', async () => {
    const { surface, posted } = setupSurface({
      snapshot: vi.fn(async () => snapOf({ syncing: true, conflicts: { count: 3 }, online: true })),
    })
    surface.refresh()
    await flush()

    const cards = posted.filter((m) => (m as { kind: string }).kind === 'card')
    const keys = [...new Set(cards.map((m) => (m as { card: { key: string } }).card.key))]
    expect(keys.length).toBeLessThanOrEqual(3)
    expect(keys).toContain('sync-live')
    expect(keys).toContain('sync-conflicts')

    const conflict = (cards.find((m) => (m as { card: { key: string } }).card.key === 'sync-conflicts') as { card: { actions: Array<{ id: string; style?: string; confirm?: string }> } }).card
    expect(conflict.actions?.map((a) => a.id)).toEqual(['open-conflicts', 'resolve-local', 'resolve-remote'])
    expect(conflict.actions?.[2]?.style).toBe('danger')
    expect(conflict.actions?.[2]?.confirm).toBeTruthy()
  })

  it('空闲且在线只挂 ambient 卡，收起态用 check', async () => {
    const { surface, posted } = setupSurface()
    surface.refresh()
    await flush()
    const cards = posted.map((m) => (m as { card: { key: string; compact?: { tail?: string } } }).card)
    const ambient = cards.find((c) => c.key === 'sync-ambient')
    expect(ambient).toBeTruthy()
    expect(ambient?.compact?.tail).toBe('check')
    expect(cards.some((c) => c.key === 'sync-live')).toBe(false)
  })

  it('离线 ambient 收起态用 arrow', async () => {
    const { surface, posted } = setupSurface({
      snapshot: vi.fn(async () => snapOf({ online: false })),
    })
    surface.refresh()
    await flush()
    const ambient = posted.map((m) => (m as { card: { key: string; compact?: { tail?: string } } }).card)
      .find((c) => c.key === 'sync-ambient')
    expect(ambient?.compact?.tail).toBe('arrow')
  })
})

describe('sync surface 动作与设置回传', () => {
  it('act 回传结果，非法 effect 类型被过滤', async () => {
    const { captured, acts } = setupSurface()
    await flush()
    const result = await captured()?.handlers.act('open-conflicts')
    expect(result?.ok).toBe(true)
    expect(result?.effects).toEqual([{ kind: 'command', command: 'bz-sync:open-center' }])
    expect(acts[0]?.action).toBe('open-conflicts')
  })

  it('动作 6 秒未回按超时失败计', async () => {
    vi.useFakeTimers()
    const { captured } = setupSurface({ act: () => new Promise(() => {}) })
    let result: SurfaceActResult | undefined
    const pending = captured()?.handlers.act('slow').then((r) => {
      result = r as SurfaceActResult
    })
    vi.advanceTimersByTime(6_000)
    await pending
    expect(result?.ok).toBe(false)
    expect(result?.message).toBe('island.err.timeout')
    vi.useRealTimers()
  })

  it('config 写回设置并推一次 settings event', async () => {
    const { captured, posted, settingsWritten } = setupSurface()
    await flush()
    const result = await captured()?.handlers.config('cards.live', false)
    expect(result?.ok).toBe(true)
    expect(settingsWritten).toEqual([{ key: 'cards.live', value: false }])
    const settingsEvent = posted.find((m) => (m as { name: string }).name === 'settings')
    expect(settingsEvent).toBeTruthy()
  })

  it('未知设置 key 拒绝写回', async () => {
    const { captured } = setupSurface()
    await flush()
    const result = await captured()?.handlers.config('ghost.item', true)
    expect(result?.ok).toBe(false)
  })
})

describe('sync surface 生命周期', () => {
  it('revoked 后停推；provider 广播后恢复', async () => {
    const { surface, posted, bus } = setupSurface()
    surface.refresh()
    await flush()
    const before = posted.length

    bus.dispatchEvent(new CustomEvent('bz-surface:revoked', { detail: { id: 'bz-sync' } }))
    surface.refresh()
    await flush()
    expect(posted.length).toBe(before)

    bus.dispatchEvent(new CustomEvent('bz-surface:provider', { detail: { id: 'bz-sync' } }))
    surface.refresh()
    await flush()
    expect(posted.length).toBeGreaterThan(before)
  })

  it('stop 时 leave 自己的 provider', () => {
    const { surface, leaves } = setupSurface()
    surface.stop()
    expect(leaves).toContainEqual({ id: 'bz-sync', reason: 'unload' })
  })

  it('晚加载：先没有宿主对象，收到 host 广播后握手', async () => {
    const win = fakeWindow()
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', makeBus())
    const api = {
      v: 1,
      hello: () => ({ ok: true }),
      post: vi.fn(),
      leave: vi.fn(),
    }
    const bridge: SyncSurfaceHost = {
      version: '0.1.0',
      homepage: 'https://github.com/yeshimei/bz-sync',
      snapshot: vi.fn(async () => snapOf()),
      act: async () => ({ ok: true }),
      runCommand: () => true,
      readSettings: () => ({}),
      writeSetting: async () => ({ ok: true }),
      t: (key) => key,
    }
    const surface = new SyncSurface(bridge)
    surface.start()
    surface.ping()
    expect(surface.isConnected()).toBe(false)

    ;(win as Record<string, unknown>)[HOST_KEY] = api
    win.dispatchEvent(new CustomEvent('bz-surface:host', { detail: api }))
    expect(surface.isConnected()).toBe(true)
    surface.stop()
  })
})

describe('sync surface 熔断与限流', () => {
  it('连续 3 次动作异常后熔断，再调用直接返回 muted', async () => {
    const { captured } = setupSurface({
      act: async () => ({ ok: false, message: 'boom' }),
    })
    await flush()
    for (let i = 0; i < 3; i += 1) {
      const r = await captured()?.handlers.act('x')
      expect(r?.ok).toBe(false)
    }
    const muted = await captured()?.handlers.act('x')
    expect(muted?.ok).toBe(false)
    expect(muted?.message).toBe('island.err.muted')
  })

  it('单卡超 16KiB 字节口径超限；限流窗口内突发不超预算，在线卡 ≤ 3', async () => {
    const big = snapOf({ syncing: true, conflicts: { count: 1 } })
    const { surface, posted } = setupSurface({ snapshot: vi.fn(async () => big) })
    for (let i = 0; i < 5; i += 1) surface.refresh()
    await flush()
    const cards = posted.filter((m) => (m as { kind: string }).kind === 'card')
    const keys = [...new Set(cards.map((m) => (m as { card: { key: string } }).card.key))]
    expect(keys.length).toBeLessThanOrEqual(3)
    // 突发预算 4 + 2 条/秒：同窗口内卡片消息不超过 6 条
    expect(cards.length).toBeLessThanOrEqual(6)

    const huge = { blocks: [{ type: 'text', text: '中'.repeat(20_000) }] }
    expect(cardPayloadBytes(huge)).toBeGreaterThan(16 * 1024)
  })
})
