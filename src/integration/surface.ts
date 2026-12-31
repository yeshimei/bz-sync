/* ============================================================
 * bz sync · BSP v1 状态卡（src/integration/surface.ts）
 *
 * 同步进行中、有待处理冲突、上次同步 / 离线时，把收口好的状态推上 bz home
 * 灵动岛；动作从岛上回来再落回 syncApi。协议字段与 docs/bsp-v1.md 对齐：
 * 宿主不在（没装 / 没开）时整段安静退出，绝不影响同步本身。
 * ============================================================ */

import type { SyncSnap } from '../api/snapshot'
import type { SurfaceActResult, SurfaceEffect, SurfaceSettingsValue, SyncSurfaceHost } from './surface-host'

const HOST_KEY = 'bz-home:surface'
const HOST_EVENT = 'bz-surface:host'
const PROVIDER_EVENT = 'bz-surface:provider'
const REVOKED_EVENT = 'bz-surface:revoked'

const PROVIDER_ID = 'bz-sync'
const DOMAIN_ACCENT = '#2E7D8C'
const PUSH_GAP_MS = 2_000
const HEARTBEAT_MS = 20_000
const ACTION_TIMEOUT_MS = 6_000
/** 连续异常次数达到阈值熔断 5 分钟（协议 v1 §5） */
const ACTION_FAIL_LIMIT = 3
const MUTE_MS = 5 * 60_000
const MAX_CARD_BYTES = 16 * 1024
const RATE_WINDOW_MS = 1_000
const RATE_PER_SECOND = 2
const RATE_BURST = 4
const MAX_CARDS = 3

type CardStatus = 'live' | 'due' | 'done' | 'ambient'

type Block =
  | { type: 'title'; text: string; sub?: string }
  | { type: 'progress'; value: number; label?: string }
  | { type: 'rows'; items: Array<{ k: string; v: string; meta?: string; state?: 'done' | 'active' | 'idle' | 'warn' }> }
  | { type: 'badge'; text: string; tone?: 'ok' | 'warn' | 'info' }
  | { type: 'text'; text: string; dim?: boolean }

interface Card {
  key: string
  status: CardStatus
  importance?: number
  since: number
  ttl?: number
  accent?: string
  privacy?: boolean
  layout?: 'reader' | 'focus' | 'metric' | 'brief' | 'list' | 'rail' | 'pulse' | 'alert' | 'queue' | 'minimal'
  surfaces?: string[]
  blocks: Block[]
  actions?: Array<{ id: string; label: string; icon?: string; style?: 'primary' | 'plain' | 'danger'; confirm?: string }>
  compact?: { title?: string; sub?: string; tail?: 'pct' | 'ring' | 'bar' | 'dots' | 'check' | 'arrow' | 'alert'; value?: string }
}

interface SurfaceHostApi {
  v: number
  hello(provider: Record<string, unknown>, handlers?: {
    act?: (action: string, payload?: unknown) => SurfaceActResult | Promise<SurfaceActResult>
    config?: (key: string, value: SurfaceSettingsValue) => { ok: boolean; message?: string } | Promise<{ ok: boolean; message?: string }>
  }): { ok: boolean; message?: string }
  post(message: unknown): void
  leave(providerId: string, reason?: string): void
}

interface SchemaItem {
  id: string
  kind: 'switch' | 'segment'
  label: string
  sub?: string
  default?: SurfaceSettingsValue
  options?: Array<{ value: string; label: string }>
}

interface SchemaGroup {
  id: string
  label: string
  items: SchemaItem[]
}

/** 上岛设置声明：只用 switch / segment，item id 全小写（协议 §7）。 */
function islandSettings(t: SyncSurfaceHost['t']): { groups: SchemaGroup[] } {
  return {
    groups: [
      {
        id: 'cards',
        label: t('island.group.cards'),
        items: [
          { id: 'live', kind: 'switch', label: t('island.item.live.label'), sub: t('island.item.live.sub'), default: true },
          { id: 'conflicts', kind: 'switch', label: t('island.item.conflicts.label'), sub: t('island.item.conflicts.sub'), default: true },
          { id: 'ambient', kind: 'switch', label: t('island.item.ambient.label'), sub: t('island.item.ambient.sub'), default: true },
        ],
      },
      {
        id: 'privacy',
        label: t('island.group.privacy'),
        items: [
          { id: 'mask', kind: 'switch', label: t('island.item.mask.label'), sub: t('island.item.mask.sub'), default: true },
        ],
      },
    ],
  }
}

const SETTING_DEFAULTS: Record<string, SurfaceSettingsValue> = {
  'cards.live': true,
  'cards.conflicts': true,
  'cards.ambient': true,
  'privacy.mask': true,
}

const EFFECT_KINDS = new Set<SurfaceEffect['kind']>(['command', 'collapse', 'expand', 'refresh'])

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

/** 单卡序列化字节数（协议 §6.3：16 KiB 上限，中文按 3 字节算）。 */
export function cardPayloadBytes(card: unknown): number {
  return utf8Bytes(JSON.stringify(card ?? {}))
}

/** 超时包一层：6 秒未回按失败计（协议 §5）。 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('action-timeout')), ms)
    promise.then(
      (value) => {
        window.clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        window.clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

export class SyncSurface {
  private host: SyncSurfaceHost
  private api: SurfaceHostApi | null = null
  private helloedApi: SurfaceHostApi | null = null
  private seq = 0
  private timer: number | null = null
  private lastPushAt = 0
  private disposed = false
  private revoked = false
  private listening = false
  private boundHost: ((e: Event) => void) | null = null
  private boundProvider: ((e: Event) => void) | null = null
  private boundRevoked: ((e: Event) => void) | null = null
  /** 动作连续异常计数与熔断截止时间戳 */
  private failStreak = 0
  private mutedUntil = 0
  /** 推送时间戳滑窗：限流 2 条/秒，允许 4 条突发 */
  private pushTimes: number[] = []

  constructor(host: SyncSurfaceHost) {
    this.host = host
  }

  /** 接入宿主：先探一次全局对象，再双通道等宿主广播。 */
  start(): void {
    this.connect()
    this.startHeartbeat()
    // 晚于宿主加载：布局就绪后补发一次首推
    window.setTimeout(() => this.flush(false, true), 1_200)
  }

  stop(): void {
    this.disposed = true
    if (this.timer) {
      window.clearInterval(this.timer)
      this.timer = null
    }
    if (this.listening) {
      for (const target of [document, window]) {
        if (!target || typeof target.removeEventListener !== 'function') continue
        if (this.boundHost) target.removeEventListener(HOST_EVENT, this.boundHost)
        if (this.boundProvider) target.removeEventListener(PROVIDER_EVENT, this.boundProvider)
        if (this.boundRevoked) target.removeEventListener(REVOKED_EVENT, this.boundRevoked)
      }
      this.boundHost = null
      this.boundProvider = null
      this.boundRevoked = null
      this.listening = false
    }
    try {
      this.api?.leave(PROVIDER_ID, 'unload')
    } catch {
      /* 宿主已经走了 */
    }
    this.api = null
    this.helloedApi = null
  }

  /** 晚加载探活：宿主后装上时再试一次全局对象。 */
  ping(): void {
    if (this.disposed || this.api) return
    this.connect()
  }

  /** 状态变化后由 main.ts 调一次：按最新快照重推卡。 */
  refresh(): void {
    this.flush(false, true)
  }

  isConnected(): boolean {
    return this.api !== null
  }

  /* ---------------- 连接与生命周期 ---------------- */

  private connect(): void {
    const api = (window as unknown as Record<string, unknown>)?.[HOST_KEY] as SurfaceHostApi | undefined
    if (api && api.v === 1) {
      this.api = api
      this.hello()
    }
    if (this.listening) return
    this.listening = true

    this.boundHost = (e: Event): void => {
      const detail = (e as CustomEvent).detail as SurfaceHostApi | undefined
      if (!detail || detail.v !== 1) return
      if (detail === this.api) return
      this.api = detail
      this.hello()
    }
    this.boundProvider = (e: Event): void => {
      const detail = (e as CustomEvent).detail as { id?: string } | undefined
      if (!detail || detail.id !== PROVIDER_ID || !this.revoked) return
      this.revoked = false
      this.startHeartbeat()
      this.flush(true, true)
    }
    this.boundRevoked = (e: Event): void => {
      const detail = (e as CustomEvent).detail as { id?: string } | undefined
      if (!detail || detail.id !== PROVIDER_ID) return
      this.revoked = true
      if (this.timer) {
        window.clearInterval(this.timer)
        this.timer = null
      }
    }

    for (const target of [document, window]) {
      if (!target || typeof target.addEventListener !== 'function') continue
      target.addEventListener(HOST_EVENT, this.boundHost)
      target.addEventListener(PROVIDER_EVENT, this.boundProvider)
      target.addEventListener(REVOKED_EVENT, this.boundRevoked)
    }
  }

  private startHeartbeat(): void {
    if (this.timer || this.disposed) return
    this.timer = window.setInterval(() => this.flush(true), HEARTBEAT_MS)
  }

  private hello(): void {
    const api = this.api
    if (!api) return
    if (this.helloedApi === api) {
      this.flush(true)
      return
    }
    try {
      const reply = api.hello({
        id: PROVIDER_ID,
        name: 'bz sync',
        version: this.host.version,
        homepage: this.host.homepage,
        scopes: ['read'],
        icon: 'refresh-cw',
        accent: DOMAIN_ACCENT,
        sub: this.host.t('island.sub'),
        order: 300,
        settings: islandSettings((key, vars) => this.host.t(key, vars)),
        settingsValues: this.valuesOf(),
      }, {
        act: (action, payload) => this.act(action, payload),
        config: (key, value) => this.applyConfig(key, value),
      })
      if (reply.ok) {
        this.helloedApi = api
        this.flush(true)
      }
    } catch {
      this.api = null
    }
  }

  private valuesOf(): Record<string, SurfaceSettingsValue> {
    const current = this.host.readSettings()
    const out: Record<string, SurfaceSettingsValue> = { ...SETTING_DEFAULTS }
    for (const [key, value] of Object.entries(current)) {
      if (key in out) out[key] = value
    }
    return out
  }

  private async applyConfig(key: string, value: SurfaceSettingsValue): Promise<{ ok: boolean; message?: string }> {
    if (!(key in SETTING_DEFAULTS)) return { ok: false, message: this.host.t('island.err.unknown') }
    const result = await this.host.writeSetting(key, value)
    if (result.ok) this.pushSettings()
    this.flush(false, true)
    return result
  }

  /** 设置变更后回推一次全量值，宿主复选框与真实状态保持一致。 */
  private pushSettings(): void {
    const api = this.api
    if (!api) return
    this.seq += 1
    try {
      api.post({
        v: 1,
        kind: 'event',
        id: `${PROVIDER_ID}-settings-${this.seq}`,
        from: PROVIDER_ID,
        name: 'settings',
        data: { values: this.valuesOf() },
      })
    } catch {
      this.api = null
    }
  }

  /* ---------------- 推送 ---------------- */

  private flush(heartbeat: boolean, force = false): void {
    if (this.disposed || this.revoked) return
    if (!this.api) {
      this.connect()
      if (!this.api) return
    }
    const now = Date.now()
    if (!heartbeat && !force && now - this.lastPushAt < PUSH_GAP_MS) return

    void this.host.snapshot().then((snap) => {
      if (this.disposed || !this.api) return
      const cards = this.cardsFor(snap, Date.now())
      if (!cards.length) {
        try {
          this.api.leave(PROVIDER_ID, 'nothing to show')
        } catch {
          this.api = null
        }
        return
      }
      this.lastPushAt = Date.now()
      for (const card of cards.slice(0, MAX_CARDS)) this.sendCard(card)
    }).catch(() => {
      /* 快照读取失败：本轮不推，等下一次心跳 */
    })
  }

  private cardsFor(snap: SyncSnap | null, now: number): Card[] {
    if (!snap) return []
    const values = this.valuesOf()
    const cards: Card[] = []

    if (Boolean(values['cards.live']) && snap.syncing) {
      const live = this.liveCard(snap, now)
      if (live) cards.push(live)
    }
    if (Boolean(values['cards.conflicts']) && snap.conflicts.count > 0) {
      const due = this.conflictCard(snap, now)
      if (due) cards.push(due)
    }
    if (Boolean(values['cards.ambient']) && !snap.syncing) {
      const ambient = this.ambientCard(snap, now)
      if (ambient) cards.push(ambient)
    }
    return cards
  }

  private liveCard(snap: SyncSnap, now: number): Card | null {
    const total = snap.progress?.total ?? 0
    const done = snap.progress?.done ?? 0
    const pct = total > 0 ? Math.round((done / total) * 100) : 0
    const values = this.valuesOf()
    return {
      key: 'sync-live',
      status: 'live',
      importance: 900,
      since: now,
      ttl: 0,
      accent: DOMAIN_ACCENT,
      privacy: Boolean(values['privacy.mask']),
      layout: 'rail',
      surfaces: ['island'],
      blocks: [
        { type: 'title', text: this.host.t('island.live.title'), sub: this.host.t('island.live.sub') },
        { type: 'progress', value: total > 0 ? done / total : 0, label: this.host.t('island.live.progress') },
        {
          type: 'rows',
          items: [
            {
              k: this.host.t('island.live.devices'),
              v: `${snap.devices.online}/${snap.devices.total}`,
              meta: snap.online ? this.host.t('island.live.online') : this.host.t('island.live.offline'),
              state: snap.online ? 'active' : 'warn',
            },
            {
              k: this.host.t('island.live.files'),
              v: `${done}/${total}`,
              meta: `${pct}%`,
              state: total > 0 ? 'active' : 'idle',
            },
          ],
        },
      ],
      compact: {
        title: this.host.t('island.live.title'),
        sub: `${done}/${total}`,
        tail: 'bar',
        value: `${pct}%`,
      },
    }
  }

  private conflictCard(snap: SyncSnap, now: number): Card | null {
    const count = snap.conflicts.count
    const t = (key: string, vars?: Record<string, string | number>) => this.host.t(key, vars)
    return {
      key: 'sync-conflicts',
      status: 'due',
      importance: 800,
      since: now,
      ttl: 600_000,
      accent: DOMAIN_ACCENT,
      privacy: Boolean(this.valuesOf()['privacy.mask']),
      layout: 'alert',
      surfaces: ['island'],
      blocks: [
        { type: 'title', text: t('island.conflicts.title', { n: count }), sub: t('island.conflicts.sub') },
        { type: 'badge', text: String(count), tone: 'warn' },
        {
          type: 'rows',
          items: [
            { k: t('island.conflicts.pending'), v: String(count), meta: t('island.conflicts.pendingMeta'), state: 'warn' },
          ],
        },
      ],
      actions: [
        { id: 'open-conflicts', label: t('island.action.openConflicts'), icon: 'alert-circle', style: 'primary' },
        { id: 'resolve-local', label: t('island.action.local'), style: 'plain', confirm: t('island.action.local.confirm') },
        { id: 'resolve-remote', label: t('island.action.remote'), style: 'danger', confirm: t('island.action.remote.confirm') },
      ],
      compact: {
        title: t('island.conflicts.title', { n: count }),
        sub: t('island.conflicts.sub'),
        tail: 'alert',
        value: '!',
      },
    }
  }

  private ambientCard(snap: SyncSnap, now: number): Card | null {
    const t = (key: string, vars?: Record<string, string | number>) => this.host.t(key, vars)
    const sub = snap.lastSyncAt
      ? t('island.ambient.lastSync', { at: new Date(snap.lastSyncAt).toLocaleString() })
      : snap.online
        ? t('island.ambient.never')
        : t('island.ambient.offline')
    return {
      key: 'sync-ambient',
      status: 'ambient',
      importance: 400,
      since: now,
      ttl: 0,
      accent: DOMAIN_ACCENT,
      privacy: Boolean(this.valuesOf()['privacy.mask']),
      layout: 'brief',
      surfaces: ['island'],
      blocks: [
        { type: 'title', text: t('island.ambient.title'), sub },
      ],
      compact: {
        title: t('island.ambient.title'),
        sub,
        tail: snap.online ? 'check' : 'arrow',
      },
    }
  }

  private sendCard(card: Card): void {
    const api = this.api
    if (!api || !this.withinRate()) return
    const payload = {
      v: 1,
      kind: 'card',
      id: `${PROVIDER_ID}-${this.seq}`,
      from: PROVIDER_ID,
      seq: this.seq,
      card,
    }
    // 单卡 16 KiB 上限：超了整卡丢弃，不硬塞（协议 §6.3）
    if (cardPayloadBytes(payload) > MAX_CARD_BYTES) return
    this.seq += 1
    try {
      api.post(payload)
    } catch {
      this.api = null
    }
  }

  /** 客户端限流：1 秒窗口内 2 条，允许 4 条突发。 */
  private withinRate(): boolean {
    const now = Date.now()
    this.pushTimes = this.pushTimes.filter((at) => now - at < RATE_WINDOW_MS)
    if (this.pushTimes.length >= RATE_PER_SECOND + RATE_BURST) return false
    this.pushTimes.push(now)
    return true
  }

  /* ---------------- 动作 ---------------- */

  private async act(action: string, payload: unknown): Promise<SurfaceActResult> {
    const now = Date.now()
    if (now < this.mutedUntil) {
      return { ok: false, message: this.host.t('island.err.muted') }
    }
    let result: SurfaceActResult
    try {
      result = await withTimeout(Promise.resolve(this.host.act(action, payload)), ACTION_TIMEOUT_MS)
    } catch {
      this.recordFailure()
      return { ok: false, message: this.host.t('island.err.timeout') }
    }
    if (result && typeof result.ok === 'boolean' && result.ok) {
      this.failStreak = 0
    } else {
      this.recordFailure()
    }
    const effects = (result?.effects ?? [])
      .filter((effect) => effect && EFFECT_KINDS.has(effect.kind))
      .map((effect) => ({
        kind: effect.kind,
        ...(effect.command ? { command: effect.command } : {}),
        ...(effect.target ? { target: effect.target } : {}),
      }))
    return {
      ok: Boolean(result?.ok),
      ...(result?.message ? { message: result.message } : {}),
      ...(effects.length ? { effects } : {}),
    }
  }

  private recordFailure(): void {
    this.failStreak += 1
    if (this.failStreak >= ACTION_FAIL_LIMIT) {
      this.mutedUntil = Date.now() + MUTE_MS
      this.failStreak = 0
    }
  }
}
