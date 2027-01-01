/* ============================================================
 * bz sync · 冲突块工作台（src/ui/conflict-workbench.ts）
 *
 * 一页式处理全部待处理冲突（文件 + bz 插件数据）：
 * - 每个冲突 = 一个分组卡；组内是把冲突拆开的独立「冲突块」，每块二选一：本地 / 远端；
 * - 顶栏工具条：只看未决 + 全部本地 / 全部远端；组头也有本组的两级全选；点已选项可取消；
 * - 吸底条：已决定 x / y 块 + 进度 + 重置 + 统一「应用」（一次确认，逐项应用，一项失败不影响其余）；
 * - 「最近处理」：保留期内每条已处理冲突可 [查看]（两列完整全文）与 [撤回]（恢复本地版本 + 冲突回到待处理）；
 * - 键盘（桌面）：L 选本地、R 选远端并跳到下一个未决块；↑/↓ 或 J/K 移动光标；Enter 已就绪时应用。
 * ============================================================ */

import type { App } from 'obsidian'

import { utf8Decode, utf8Encode } from '../core/bytes'
import { ConflictDriftError } from '../core/engine'
import { buildFileBlocks, buildRecordBlocks, summarizeChoices, toFieldChoices, type BlockSide, type ConflictBlock, type MergeGap, type WholeReason } from '../core/conflict-blocks'
import { resolveMerge, type MergeResult } from '../core/merge3'
import { isTextPath } from '../core/text'
import { MAX_MERGE_BYTES, type ConflictRecord, type JsonRecord } from '../core/types'
import type { TFn } from '../i18n'
import type { PageCtx, PageHandle } from './contract'
import { formatBytes, formatDateTime } from './common'
import { conflictDisplayName, resolutionSummary } from './conflict-summary'
import { BzsModal, ConfirmDangerModal, button, h, iconEl } from './kit'
import { dpageHead } from './desktop-kit'
import { vBanner, vBtn, vCard, vSetRow, vSwitch } from './v2-widgets'
import { ConflictRecordModal } from './modals/conflict-record'
import type { SyncHost } from './host'

/* ─────────────────────────── 数据加载 ─────────────────────────── */

export interface LoadedConflict {
  mode: 'merge' | 'record' | 'whole'
  blocks: ConflictBlock[]
  gaps: MergeGap[]
  /** mode=merge 时的 merge3 结果（应用时按 picks 走 resolveMerge） */
  merged: (MergeResult & { text: string }) | null
  /** 记录冲突：被自动合并的叶子数 */
  autoMerged: number
  wholeReason?: WholeReason | 'no-fields'
  /** 两边的内容都读不到（已被清理） */
  missing: boolean
}

async function readContent(host: SyncHost, id: string, which: 'base' | 'local' | 'remote'): Promise<Uint8Array | null> {
  try {
    return await host.engine.conflicts.content(id, which)
  } catch {
    return null
  }
}

function decodeText(bytes: Uint8Array | null): string | null {
  if (!bytes) return null
  if (bytes.length > MAX_MERGE_BYTES) return null
  return utf8Decode(bytes)
}

function parseRecord(text: string | null): JsonRecord | undefined {
  if (!text) return undefined
  try {
    const value = JSON.parse(text) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : undefined
  } catch {
    return undefined
  }
}

/**
 * 读取一条冲突的三份内容并拆成冲突块（工作台与单条解决弹窗共用）。
 * 文本文件走 merge3；记录走 fieldDiff；删改 / 二进制 / 无共同底稿整份一块。
 */
export async function loadConflictBlocks(host: SyncHost, c: ConflictRecord): Promise<LoadedConflict> {
  const [baseB, localB, remoteB] = await Promise.all([
    readContent(host, c.id, 'base'),
    readContent(host, c.id, 'local'),
    readContent(host, c.id, 'remote'),
  ])
  if (c.kind === 'record') {
    const base = parseRecord(decodeText(baseB))
    const local = parseRecord(decodeText(localB))
    const remote = parseRecord(decodeText(remoteB))
    if (!local && !remote) {
      return { mode: 'whole', blocks: [], gaps: [], merged: null, autoMerged: 0, missing: true }
    }
    const rb = buildRecordBlocks({ base, local, remote, fields: c.fields })
    return {
      mode: rb.mode === 'record' ? 'record' : 'whole',
      blocks: rb.blocks,
      gaps: [],
      merged: null,
      autoMerged: rb.autoMerged,
      ...(rb.wholeReason ? { wholeReason: rb.wholeReason } : {}),
      missing: false,
    }
  }
  if (localB === null && remoteB === null) {
    return { mode: 'whole', blocks: [], gaps: [], merged: null, autoMerged: 0, missing: true }
  }
  const textPath = isTextPath(c.path)
  const fb = buildFileBlocks({
    path: c.path,
    base: textPath ? decodeText(baseB) : null,
    local: textPath ? decodeText(localB) : null,
    remote: textPath ? decodeText(remoteB) : null,
    localMissing: localB === null,
    remoteMissing: remoteB === null,
    ...(localB ? { localBytes: localB.length } : {}),
    ...(remoteB ? { remoteBytes: remoteB.length } : {}),
  })
  return {
    mode: fb.mode,
    blocks: fb.blocks,
    gaps: fb.gaps,
    merged: fb.merged,
    autoMerged: 0,
    ...(fb.wholeReason ? { wholeReason: fb.wholeReason } : {}),
    missing: false,
  }
}

/* ─────────────────────────── 文案小工具 ─────────────────────────── */

/** 分组头副标题：原因 · 来自谁 · 时间 */
export function conflictMetaLine(c: ConflictRecord, t: TFn): string {
  return [t(`ui2.reason.${c.reason}`), t('conflicts.from', { name: c.peerName || '—' }), formatDateTime(c.createdAt)].join(' · ')
}

/** 冲突块标题旁的说明：第 x–y 行 / 第 n 行处新增 / 字段名 / 整份文件 */
export function blockHintText(block: ConflictBlock, c: ConflictRecord, t: TFn): string {
  if (block.key === 'whole') return c.kind === 'record' ? t('cb.wholeRecord') : t('cb.wholeFile')
  if (block.field) return block.label || block.field
  if (block.inserted) return t('cb.insertedAt', { n: block.lineFrom ?? 1 })
  const from = block.lineFrom ?? 1
  const to = block.lineTo ?? from
  return from === to ? t('cb.rangeOne', { n: from }) : t('cb.range', { a: from, b: to })
}

/* ─────────────────────────── 块卡片（共用组件） ─────────────────────────── */

export interface BlockCardOptions {
  conflict: ConflictRecord
  block: ConflictBlock
  /** 块序号（画面上从 1 开始显示） */
  index: number
  pick: BlockSide | null
  cursor?: boolean
  /** 是否显示键盘提示行（未决块） */
  showKeys?: boolean
  onPick: (side: BlockSide) => void
  t: TFn
}

function blockValueEl(block: ConflictBlock, side: BlockSide, t: TFn): HTMLElement {
  const missing = side === 'local' ? block.localMissing : block.remoteMissing
  if (missing) return h('div', { cls: 'bz-sync-cb-val is-missing', text: t('cb.deleted') })
  if (block.variant === 'meta') {
    const bytes = side === 'local' ? block.localBytes : block.remoteBytes
    return h('div', { cls: 'bz-sync-cb-val', text: bytes === undefined ? '—' : formatBytes(bytes) })
  }
  const text = side === 'local' ? block.local : block.remote
  if (block.variant === 'value') {
    return h('div', { cls: 'bz-sync-cb-val', text: text.length > 0 ? text : '—' })
  }
  if (text.length === 0) return h('div', { cls: 'bz-sync-cb-code is-empty', text: t('cb.emptyBlock') })
  return h('pre', { cls: 'bz-sync-cb-code', text })
}

/** 单个冲突块卡片：两栏整块可点（本地 / 远端），上方是块号、来源行与上次同步 */
export function renderBlockCard(o: BlockCardOptions): HTMLElement {
  const { block, conflict: c, pick, t } = o
  const key = `${c.id}:${block.key}`
  const stateText = pick === 'local' ? t('cb.pickedLocal') : pick === 'remote' ? t('cb.pickedRemote') : t('cb.undecided')

  const opt = (side: BlockSide): HTMLElement => {
    const on = pick === side
    const src = side === 'local' ? t('cb.localSrc') : c.peerName || t('cb.remoteSrc')
    return h('button', {
      cls: ['bz-sync-cb-opt', on ? 'is-on' : ''].filter(Boolean),
      attr: { type: 'button', 'data-side': side, 'data-block': key, 'aria-pressed': String(on) },
      events: {
        click: (event) => {
          event.stopPropagation()
          o.onPick(side)
        },
      },
      children: [
        h('div', {
          cls: 'bz-sync-cb-opt-h',
          children: [
            h('span', { cls: 'bz-sync-cb-radio', children: [iconEl('check')] }),
            h('span', { cls: 'bz-sync-cb-optname', text: side === 'local' ? t('cb.local') : t('cb.remote') }),
            h('span', { cls: 'bz-sync-cb-optsrc', text: src }),
          ],
        }),
        blockValueEl(block, side, t),
      ],
    })
  }

  const children: HTMLElement[] = [
    (() => {
      const hint = blockHintText(block, c, t)
      return h('div', {
        cls: 'bz-sync-cb-bhead',
        children: [
          h('div', {
            cls: 'bz-sync-cb-btitle',
            children: [
              h('span', { text: t('cb.block', { n: o.index + 1 }) }),
              h('i', { text: '·' }),
              h('span', { cls: 'bz-sync-cb-bhint', text: hint }),
              ...(block.field && block.field !== hint ? [h('code', { cls: 'bz-sync-cb-bpath', text: block.field })] : []),
            ],
          }),
          h('span', { cls: ['bz-sync-cb-bstate', pick ? 'is-ok' : ''].filter(Boolean), text: stateText }),
        ],
      })
    })(),
  ]

  if (block.key !== 'whole' && block.base !== undefined && block.base.length > 0) {
    children.push(
      h('div', {
        cls: 'bz-sync-cb-base',
        children: [
          h('span', { cls: 'bz-sync-cb-baselbl', text: t('cb.lastSync') }),
          h('span', { cls: 'bz-sync-cb-basetxt', text: block.base }),
        ],
      }),
    )
  }

  children.push(h('div', { cls: 'bz-sync-cb-opts', children: [opt('local'), opt('remote')] }))

  if (pick === null && o.showKeys !== false) {
    children.push(
      h('div', {
        cls: 'bz-sync-cb-bkeys',
        children: [
          h('kbd', { text: 'L' }),
          h('span', { text: t('cb.keyLocal') }),
          h('kbd', { text: 'R' }),
          h('span', { text: t('cb.keyRemote') }),
          h('span', { cls: 'bz-sync-cb-bkeys-sp' }),
          h('span', { text: t('cb.keyHint') }),
        ],
      }),
    )
  }

  return h('article', {
    cls: ['bz-sync-cb-block', o.cursor ? 'is-cursor' : ''].filter(Boolean),
    attr: { 'data-pick': pick ?? 'none', 'data-block': key },
    children,
  })
}

/** 块与块之间的折叠行：「第 x–y 行相同 · 已自动合并」，点开看原文 */
export function renderGapRow(gap: MergeGap, open: boolean, onToggle: () => void, t: TFn): HTMLElement {
  const label = gap.from === gap.to ? t('cb.gapOne', { n: gap.from }) : t('cb.gap', { a: gap.from, b: gap.to })
  const kids: HTMLElement[] = [
    h('button', {
      cls: ['bz-sync-cb-gap', open ? 'is-open' : ''].filter(Boolean),
      attr: { type: 'button', 'aria-expanded': String(open) },
      events: { click: (e) => { e.stopPropagation(); onToggle() } },
      children: [h('span', { cls: 'bz-sync-cb-gap-lbl', text: label }), iconEl('chevron-down')],
    }),
  ]
  if (open) kids.push(h('pre', { cls: 'bz-sync-cb-gaptext', text: gap.text.length > 0 ? gap.text : ' ' }))
  return h('div', { cls: 'bz-sync-cb-gapwrap' }, kids)
}

/* ─────────────────────────── 应用确认弹窗 ─────────────────────────── */

export interface ApplyConfirmOptions {
  heading: string
  intro: string
  lines: Array<{ title: string; summary: string }>
  confirmLabel: string
  cancelLabel: string
  onConfirm: () => void
}

export class ApplyConfirmModal extends BzsModal {
  private readonly opts: ApplyConfirmOptions

  constructor(app: App, opts: ApplyConfirmOptions) {
    super(app, { heading: opts.heading, size: 'sm', closable: true, className: 'bz-sync-v2-modal bz-sync-cb-confirmm' })
    this.opts = opts
  }

  protected override fillBody(): void {
    this.bodyEl.append(
      h('div', { cls: 'bz-sync-cb-confirm-intro', text: this.opts.intro }),
      h('div', {
        cls: 'bz-sync-cb-confirm-list',
        children: this.opts.lines.map((line) =>
          h('div', {
            cls: 'bz-sync-cb-confirm-row',
            children: [
              h('span', { cls: 'bz-sync-cb-confirm-title', text: line.title }),
              h('span', { cls: 'bz-sync-cb-confirm-sum', text: line.summary }),
            ],
          }),
        ),
      }),
    )
  }

  override onOpen(): void {
    super.onOpen()
    this.setFooter([
      button('ghost', { label: this.opts.cancelLabel, onClick: () => this.close() }),
      button('primary', {
        label: this.opts.confirmLabel,
        onClick: () => {
          this.close()
          this.opts.onConfirm()
        },
      }),
    ])
  }
}

/* ─────────────────────────── 工作台 ─────────────────────────── */

type Pick = BlockSide | null

interface WorkItem {
  conflict: ConflictRecord
  status: 'loading' | 'ready' | 'error'
  error?: string
  /** 漂移后被重载过（提示「内容已更新，已重新载入」） */
  drift?: boolean
  loaded?: LoadedConflict
  picks: Pick[]
}

interface Toast {
  text: string
  ids: string[]
  at: number
}

/** 刚应用完、跨 refreshShell 重挂载后仍要显示一次的 toast（带撤回） */
let pendingToast: Toast | null = null

/** 底部 toast 自动消失时间：给足点「撤回」的时间；消失后仍可在「最近处理」里撤回 */
const TOAST_TTL_MS = 10000

interface FlatEntry {
  key: string
  item: WorkItem
  idx: number
}

function isReady(item: WorkItem): boolean {
  if (item.status !== 'ready' || !item.loaded) return false
  return item.picks.every((p) => p !== null)
}

function picksSummary(picks: Pick[], item: WorkItem, t: TFn): string {
  const sides = picks.filter((p): p is BlockSide => p === 'local' || p === 'remote')
  if (item.loaded && item.loaded.blocks.length === 0) return t('cb.autoCleanSummary')
  if (sides.length === 0) return t('cb.sumMerge')
  return resolutionSummary({ choices: sides }, t)
}

export function mountConflictWorkbench(ctx: PageCtx, root: HTMLElement): PageHandle {
  const { host, t } = ctx
  const doc = root.ownerDocument
  let alive = true
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  const initialToast = pendingToast && Date.now() - pendingToast.at < TOAST_TTL_MS ? pendingToast : null

  const state = {
    items: [] as WorkItem[],
    recent: [] as ConflictRecord[],
    onlyUndecided: false,
    cursorKey: null as string | null,
    expandedGaps: new Set<string>(),
    busy: false,
    rescanning: false,
    toast: initialToast,
  }
  pendingToast = null

  const scheduleToastClear = (): void => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    const toast = state.toast
    if (!toast) return
    const remain = TOAST_TTL_MS - (Date.now() - toast.at)
    if (remain <= 0) {
      state.toast = null
      return
    }
    toastTimer = setTimeout(() => {
      toastTimer = null
      if (!alive) return
      if (state.toast && Date.now() - state.toast.at >= TOAST_TTL_MS) {
        state.toast = null
        render()
      }
    }, remain + 40)
  }

  /* ── 派生数据 ── */

  const flatEntries = (): FlatEntry[] => {
    const out: FlatEntry[] = []
    for (const item of state.items) {
      if (!item.loaded || item.status !== 'ready') continue
      item.loaded.blocks.forEach((block, idx) => {
        if (state.onlyUndecided && item.picks[idx] !== null) return
        out.push({ key: `${item.conflict.id}:${block.key}`, item, idx })
      })
    }
    return out
  }

  const stats = () => {
    let blocks = 0
    let decided = 0
    let readyItems = 0
    let readyBlocks = 0
    let waitingItems = 0
    let waitingBlocks = 0
    let loading = 0
    let errored = 0
    for (const item of state.items) {
      if (item.status === 'loading') {
        loading += 1
        continue
      }
      if (item.status === 'error') {
        errored += 1
        continue
      }
      const n = item.loaded ? item.loaded.blocks.length : 0
      const dec = item.picks.filter((p) => p !== null).length
      blocks += n
      decided += dec
      if (isReady(item)) {
        readyItems += 1
        readyBlocks += n
      } else {
        waitingItems += 1
        waitingBlocks += n - dec
      }
    }
    return { blocks, decided, undecided: blocks - decided, readyItems, readyBlocks, waitingItems, waitingBlocks, loading, errored }
  }

  /* ── 数据加载 / 刷新 ── */

  const listOpen = (): ConflictRecord[] => host.engine.listConflicts().filter((c) => (c.status ?? 'open') === 'open')
  const listResolved = (): ConflictRecord[] => {
    try {
      return typeof host.engine.listResolvedConflicts === 'function' ? host.engine.listResolvedConflicts() : []
    } catch {
      return []
    }
  }

  const loadItem = async (item: WorkItem): Promise<void> => {
    try {
      const loaded = await loadConflictBlocks(host, item.conflict)
      if (loaded.missing) {
        item.status = 'error'
        item.error = t('cb.missingContent')
        item.picks = []
        item.loaded = undefined
        return
      }
      item.loaded = loaded
      item.picks = loaded.blocks.map(() => null)
      item.status = 'ready'
      delete item.error
    } catch {
      item.status = 'error'
      item.error = t('cb.loadError')
    }
  }

  const reloadAll = async (): Promise<void> => {
    const open = listOpen()
    state.recent = listResolved()
    state.items = open.map((conflict) => ({ conflict, status: 'loading' as const, picks: [] as Pick[] }))
    render()
    await Promise.all(state.items.map((item) => loadItem(item)))
    if (!alive) return
    render()
  }

  const refreshAfterChange = (): void => {
    if (ctx.refreshShell) ctx.refreshShell()
    else void reloadAll()
  }

  /* ── 选择操作 ── */

  const pickOption = (item: WorkItem, idx: number, side: BlockSide): void => {
    if (state.busy) return
    item.picks[idx] = item.picks[idx] === side ? null : side
    render()
  }

  const setItemAll = (item: WorkItem, side: BlockSide): void => {
    if (state.busy || !item.loaded) return
    item.picks = item.loaded.blocks.map(() => side)
    render()
  }

  const setAll = (side: BlockSide): void => {
    if (state.busy) return
    for (const item of state.items) {
      if (item.status !== 'ready' || !item.loaded || item.loaded.blocks.length === 0) continue
      item.picks = item.loaded.blocks.map(() => side)
    }
    render()
  }

  const resetAll = (): void => {
    if (state.busy) return
    for (const item of state.items) {
      if (!item.loaded) continue
      item.picks = item.loaded.blocks.map(() => null)
    }
    render()
  }

  /* ── 应用 ── */

  const openApplyConfirm = (): void => {
    if (state.busy) return
    const targets = state.items.filter((item) => isReady(item))
    if (targets.length === 0) return
    new ApplyConfirmModal(ctx.app, {
      heading: t('cb.applyConfirmTitle'),
      intro: t('cb.applyConfirmBody'),
      lines: targets.map((item) => ({ title: conflictDisplayName(item.conflict), summary: picksSummary(item.picks, item, t) })),
      confirmLabel: t('cb.applyConfirmLabel'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => void applyItems(targets),
    }).open()
  }

  const applyItems = async (targets: WorkItem[]): Promise<void> => {
    if (state.busy) return
    state.busy = true
    render()
    const appliedIds: string[] = []
    let appliedItems = 0
    let appliedBlocks = 0
    let failed = 0
    let drifted = 0

    for (const item of targets) {
      const c = item.conflict
      const picks = item.picks as BlockSide[]
      try {
        if (c.kind === 'file') {
          if (item.loaded && item.loaded.mode === 'merge' && item.loaded.merged) {
            const merged = item.loaded.merged
            const text = resolveMerge(merged, picks, merged.doc.eol, merged.doc.trailingNewline)
            await host.engine.resolveFileConflict(c.id, 'merge', utf8Encode(text), picks)
          } else {
            const side = picks[0] ?? 'local'
            await host.engine.resolveFileConflict(c.id, side, undefined, [side])
          }
        } else if (item.loaded && item.loaded.mode === 'record') {
          await host.engine.resolveRecordConflict(c.id, toFieldChoices(item.loaded.blocks, picks), undefined, picks)
        } else {
          const side = picks[0] ?? 'local'
          await host.engine.resolveRecordConflict(c.id, {}, side, [side])
        }
        appliedItems += 1
        appliedBlocks += item.loaded ? item.loaded.blocks.length : 0
        appliedIds.push(c.id)
      } catch (error) {
        if (error instanceof ConflictDriftError) {
          drifted += 1
          // 内容已更新：重读三份内容，清空该项选择，其它项保留
          await loadItem(item)
          item.drift = true
        } else {
          failed += 1
          item.error = t('cb.loadError')
        }
      }
    }

    state.busy = false
    if (drifted > 0) host.notify(t('cb.driftNote'), 4000)
    if (failed > 0) host.notify(t('cb.applyFailed', { n: failed }), 4000)

    if (appliedItems === 0) {
      if (alive) render()
      return
    }
    const toast: Toast = { text: t('cb.appliedToast', { n: appliedItems, m: appliedBlocks }), ids: appliedIds, at: Date.now() }
    if (ctx.refreshShell) {
      pendingToast = toast
      ctx.refreshShell()
      return
    }
    // 无外壳可刷新（测试 / 嵌入场景）：本地移除已应用的项，保留失败 / 漂移的项及其状态
    const done = new Set(appliedIds)
    state.items = state.items.filter((item) => !done.has(item.conflict.id))
    state.recent = listResolved()
    state.toast = toast
    render()
  }

  /* ── 撤回 ── */

  const confirmRevertToast = (toast: Toast): void => {
    new ConfirmDangerModal(ctx.app, {
      heading: t('cb.revertTitle'),
      description: t('cb.revertToastDesc', { n: toast.ids.length }),
      confirmLabel: t('cb.revertConfirmLabel'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => void revertIds(toast.ids),
    }).open()
  }

  const confirmRevertOne = (record: ConflictRecord): void => {
    new ConfirmDangerModal(ctx.app, {
      heading: t('cb.revertTitle'),
      description: t('cb.revertDesc'),
      confirmLabel: t('cb.revertConfirmLabel'),
      cancelLabel: t('action.cancel'),
      onConfirm: () => void revertIds([record.id]),
    }).open()
  }

  const revertIds = async (ids: string[]): Promise<void> => {
    if (state.busy) return
    state.busy = true
    render()
    let ok = 0
    for (const id of ids) {
      try {
        const done = await host.engine.revertResolvedConflict(id)
        if (done) ok += 1
      } catch {
        /* 计入失败数 */
      }
    }
    state.busy = false
    state.toast = null
    pendingToast = null
    if (ok > 0) host.notify(t('cb.revertedToast'), 2600)
    if (ok < ids.length) host.notify(t('cb.revertFailed', { n: ids.length - ok }), 4000)
    if (ok > 0) refreshAfterChange()
    else if (alive) render()
  }

  const openRecord = (record: ConflictRecord): void => {
    ctx.openModal(new ConflictRecordModal(ctx, record, { onReverted: () => refreshAfterChange() }))
  }

  /* ── 重新扫描 ── */

  const doRescan = (): void => {
    if (state.rescanning) return
    state.rescanning = true
    render()
    void host
      .rescan()
      .catch(() => undefined)
      .finally(() => {
        state.rescanning = false
        if (alive) refreshAfterChange()
      })
  }

  /* ── 键盘 ── */

  const isEditable = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false
    const tag = target.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
    return target.isContentEditable
  }

  const isInteractive = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false
    return target.closest('button, [role="button"], a, input, textarea, select, [contenteditable="true"]') !== null
  }

  const moveCursor = (delta: number): void => {
    const flat = flatEntries()
    if (flat.length === 0) return
    let idx = flat.findIndex((e) => e.key === state.cursorKey)
    if (idx < 0) idx = delta > 0 ? 0 : flat.length - 1
    else idx = Math.min(flat.length - 1, Math.max(0, idx + delta))
    state.cursorKey = flat[idx]!.key
    render({ revealCursor: true })
  }

  const pickWithKey = (side: BlockSide): void => {
    const flat = flatEntries()
    if (flat.length === 0) return
    let idx = flat.findIndex((e) => e.key === state.cursorKey)
    if (idx < 0) idx = 0
    const entry = flat[idx]!
    entry.item.picks[entry.idx] = side
    const undecided = (e: FlatEntry): boolean => e.item.picks[e.idx] === null
    const next = flat.slice(idx + 1).find(undecided) ?? flat.slice(0, idx).find(undecided) ?? null
    state.cursorKey = next ? next.key : entry.key
    render({ revealCursor: true })
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!alive || event.defaultPrevented) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (isEditable(event.target)) return
    if (doc.querySelector('.bz-sync-modal-layer .bz-sync-modal')) return
    if (state.busy) return
    const key = event.key
    if (key === 'ArrowDown' || key === 'j' || key === 'J') {
      if (isInteractive(event.target)) return
      event.preventDefault()
      moveCursor(1)
      return
    }
    if (key === 'ArrowUp' || key === 'k' || key === 'K') {
      if (isInteractive(event.target)) return
      event.preventDefault()
      moveCursor(-1)
      return
    }
    if (key === 'l' || key === 'L') {
      event.preventDefault()
      pickWithKey('local')
      return
    }
    if (key === 'r' || key === 'R') {
      event.preventDefault()
      pickWithKey('remote')
      return
    }
    if (key === 'Enter') {
      if (isInteractive(event.target)) return
      if (state.items.some((item) => isReady(item))) {
        event.preventDefault()
        openApplyConfirm()
      }
    }
  }

  /* ── 渲染 ── */

  const renderHead = (): HTMLElement => {
    const s = stats()
    let sub: string
    if (state.items.length === 0) sub = t('cb.subEmpty')
    else if (s.loading > 0) sub = t('cb.subLoading', { items: state.items.length })
    else sub = t('cb.sub', { items: state.items.length, blocks: s.blocks, decided: s.decided })
    const rescanBtn = vBtn(state.rescanning ? t('ui2.syncing') : t('ui2.rescan'), {
      kind: 'default',
      icon: 'refresh-cw',
      disabled: state.rescanning,
      onClick: doRescan,
    })
    return dpageHead(t('cb.title'), sub, [rescanBtn], 'bz-sync-cb-head')
  }

  const renderToolbar = (): HTMLElement => {
    const s = stats()
    return h('div', {
      cls: 'bz-sync-cb-toolbar',
      children: [
        h('div', {
          cls: 'bz-sync-cb-filter',
          children: [
            vSwitch(state.onlyUndecided, t('cb.onlyUndecided'), (next) => {
              state.onlyUndecided = next
              render()
            }),
            h('span', { cls: 'bz-sync-cb-filter-lbl', text: t('cb.onlyUndecided') }),
            h('span', { cls: 'bz-sync-cb-filter-n', text: String(s.undecided) }),
          ],
        }),
        h('div', {
          cls: 'bz-sync-cb-toolbar-r',
          children: [
            vBtn(t('cb.allLocal'), { kind: 'default', sm: true, disabled: s.blocks === 0 || state.busy, onClick: () => setAll('local') }),
            vBtn(t('cb.allRemote'), { kind: 'default', sm: true, disabled: s.blocks === 0 || state.busy, onClick: () => setAll('remote') }),
          ],
        }),
      ],
    })
  }

  const renderGroup = (item: WorkItem): HTMLElement => {
    const c = item.conflict
    const loaded = item.loaded
    const blocks = loaded ? loaded.blocks : []
    const n = blocks.length
    const done = item.picks.filter((p) => p !== null).length
    const ready = isReady(item)
    const flatKey = (block: ConflictBlock): string => `${c.id}:${block.key}`
    const gapKey = (gap: MergeGap): string => `${c.id}:${gap.key}`

    const head = h('header', {
      cls: 'bz-sync-cb-ghead',
      children: [
        h('span', {
          cls: ['bz-sync-cb-gicon', c.kind === 'record' ? 'is-record' : ''].filter(Boolean),
          children: [iconEl(c.kind === 'record' ? 'database' : 'file-text')],
        }),
        h('div', {
          cls: 'bz-sync-cb-gmain',
          children: [
            h('div', { cls: 'bz-sync-cb-gtitle', text: conflictDisplayName(c) }),
            h('div', { cls: 'bz-sync-cb-gmeta', text: conflictMetaLine(c, t) }),
          ],
        }),
        h('span', { cls: 'bz-sync-cb-gcount', text: t('cb.blockCount', { total: n, done }) }),
        ...(ready
          ? [h('span', { cls: 'bz-sync-cb-ready', children: [iconEl('check'), h('span', { text: t('cb.ready') })] })]
          : []),
        h('div', {
          cls: 'bz-sync-cb-gacts',
          children: [
            vBtn(t('cb.allLocal'), { kind: 'default', sm: true, disabled: n === 0 || state.busy, attr: { 'data-act': 'group-local', 'data-cid': c.id }, onClick: () => setItemAll(item, 'local') }),
            vBtn(t('cb.allRemote'), { kind: 'default', sm: true, disabled: n === 0 || state.busy, attr: { 'data-act': 'group-remote', 'data-cid': c.id }, onClick: () => setItemAll(item, 'remote') }),
          ],
        }),
      ],
    })

    const bodyChildren: HTMLElement[] = []

    if (item.status === 'loading') {
      bodyChildren.push(h('div', { cls: 'bz-sync-cb-loading', text: t('cb.loading') }))
    } else if (item.status === 'error') {
      bodyChildren.push(h('div', { cls: 'bz-sync-cb-error', text: item.error ?? t('cb.loadError') }))
    } else if (loaded) {
      if (item.drift) bodyChildren.push(h('div', { cls: 'bz-sync-cb-drift', text: t('cb.driftNote') }))
      const note =
        loaded.wholeReason === 'deleted'
          ? t('cb.noteDelete')
          : loaded.wholeReason === 'no-base'
            ? t('cb.noteAddAdd')
            : loaded.wholeReason === 'binary'
              ? t('cb.noteBinary')
              : null
      if (note) bodyChildren.push(h('div', { cls: 'bz-sync-cb-bnote', text: note }))

      if (n === 0) {
        if (!item.drift) bodyChildren.push(h('div', { cls: 'bz-sync-cb-clean', text: t('cb.autoClean') }))
      } else {
        const pickBlock = (idx: number, side: BlockSide): void => pickOption(item, idx, side)
        if (loaded.mode === 'merge') {
          blocks.forEach((block, idx) => {
            if (!state.onlyUndecided) {
              const gap = loaded.gaps.find((g) => g.before === idx)
              if (gap) bodyChildren.push(renderGapRow(gap, state.expandedGaps.has(gapKey(gap)), () => { toggleGap(gapKey(gap)); render() }, t))
            }
            if (state.onlyUndecided && item.picks[idx] !== null) return
            bodyChildren.push(
              renderBlockCard({
                conflict: c,
                block,
                index: idx,
                pick: item.picks[idx] ?? null,
                cursor: state.cursorKey === flatKey(block),
                onPick: (side) => pickBlock(idx, side),
                t,
              }),
            )
          })
          if (!state.onlyUndecided) {
            const tail = loaded.gaps.find((g) => g.before === blocks.length)
            if (tail) bodyChildren.push(renderGapRow(tail, state.expandedGaps.has(gapKey(tail)), () => { toggleGap(gapKey(tail)); render() }, t))
          }
        } else {
          blocks.forEach((block, idx) => {
            bodyChildren.push(
              renderBlockCard({
                conflict: c,
                block,
                index: idx,
                pick: item.picks[idx] ?? null,
                cursor: state.cursorKey === flatKey(block),
                onPick: (side) => pickBlock(idx, side),
                t,
              }),
            )
          })
        }
      }
      if (loaded.mode === 'record' && loaded.autoMerged > 0) {
        bodyChildren.push(
          h('div', { cls: 'bz-sync-cb-footnote', text: t('cb.autoFields', { n: n + loaded.autoMerged, m: loaded.autoMerged }) }),
        )
      }
    }

    return h('section', {
      cls: 'bz-sync-cb-group',
      attr: { 'data-cid': c.id, 'data-kind': c.kind },
      children: [head, h('div', { cls: 'bz-sync-cb-blocks', children: bodyChildren })],
    })
  }

  const toggleGap = (key: string): void => {
    if (state.expandedGaps.has(key)) state.expandedGaps.delete(key)
    else state.expandedGaps.add(key)
  }

  const renderRecent = (): HTMLElement | null => {
    if (state.recent.length === 0) return null
    const now = Date.now()
    const rows = state.recent.map((c) => {
      const sum = summarizeChoices(c.choices)
      // 纯本地 / 纯远端：摘要用不带数量的短文案，再接总块数，避免「保留远端 · 1 块 · 1 块」
      // 逐块混合：摘要含两端块数，再补一个总块数（与原型「逐块合并（本地 1 · 远端 1）· 2 块」一致）
      let metaText: string
      if (sum && sum.local > 0 && sum.remote > 0) metaText = `${resolutionSummary(c, t)} · ${t('cb.blocksN', { n: sum.total })}`
      else if (sum) metaText = `${sum.remote === 0 ? t('cb.sumLocal') : t('cb.sumRemote')} · ${t('cb.blocksN', { n: sum.total })}`
      else {
        const ch = c.choices && c.choices.length > 0 ? c.choices.length : 0
        metaText = ch > 0 ? `${resolutionSummary(c, t)} · ${t('cb.blocksN', { n: ch })}` : resolutionSummary(c, t)
      }
      const fresh = c.resolvedAt !== undefined && now - c.resolvedAt < 5 * 60 * 1000
      return h('div', {
        cls: 'bz-sync-cb-recrow',
        attr: { 'data-rid': c.id },
        children: [
          h('span', { cls: 'bz-sync-cb-recion', children: [iconEl(c.kind === 'record' ? 'database' : 'file-text')] }),
          h('div', {
            cls: 'bz-sync-cb-recmain',
            children: [
              h('div', {
                cls: 'bz-sync-cb-rectitle',
                children: [
                  h('span', { cls: 'bz-sync-cb-recname-t', text: conflictDisplayName(c) }),
                  ...(fresh ? [h('span', { cls: 'bz-sync-cb-new', text: t('cb.justNow') })] : []),
                ],
              }),
              h('div', {
                cls: 'bz-sync-cb-recmeta',
                text: `${metaText} · ${formatDateTime(c.resolvedAt ?? c.createdAt)}`,
              }),
            ],
          }),
          h('div', {
            cls: 'bz-sync-cb-recacts',
            children: [
              vBtn(t('cb.view'), { kind: 'default', sm: true, attr: { 'data-act': 'view', 'data-rid': c.id }, onClick: () => openRecord(c) }),
              vBtn(t('cb.revert'), { kind: 'default', sm: true, disabled: state.busy, attr: { 'data-act': 'revert', 'data-rid': c.id }, onClick: () => confirmRevertOne(c) }),
            ],
          }),
        ],
      })
    })
    return h('section', {
      cls: 'bz-sync-vcard bz-sync-cb-recent',
      children: [
        h('div', {
          cls: 'bz-sync-vcard-head',
          children: [
            h('div', {
              cls: 'bz-sync-cb-recent-head',
              children: [
                iconEl('history'),
                h('span', { cls: 'bz-sync-cb-recent-title', text: t('cb.recentTitle') }),
                h('span', { cls: 'bz-sync-cb-recent-sub', text: t('cb.recentSub') }),
              ],
            }),
          ],
        }),
        h('div', { cls: 'bz-sync-cb-recent-list', children: rows }),
      ],
    })
  }

  const renderRules = (): HTMLElement => {
    const s = host.settings
    const rulesBody = h('div', {
      cls: 'bz-sync-drules-body bz-sync-foldbody-pad bz-sync-vcard-padbox',
      children: [
        vSetRow({
          title: t('ui2.fieldMerge'),
          meta: t('ui2.fieldMergeSub'),
          control: vSwitch(s.syncBillData, t('ui2.fieldMerge'), (next) => {
            host.settings.syncBillData = next
            void host.saveSettings()
          }),
        }),
        vSetRow({
          title: t('ui2.deleteGuardRow'),
          meta: t('ui2.deleteGuardSub', { pct: s.deleteGuardPercent, min: s.deleteGuardMin }),
          control: vBtn(t('ui2.adjust'), {
            kind: 'ghost',
            sm: true,
            onClick: () => (ctx.openSettingsGroup ? ctx.openSettingsGroup('conflictGrp') : ctx.go('settings')),
          }),
        }),
      ],
    })
    return vCard(t('ui2.mergeRules'), [rulesBody])
  }

  const renderFooter = (): HTMLElement | null => {
    const s = stats()
    const showBar = state.items.length > 0 && s.loading === 0
    if (state.toast && Date.now() - state.toast.at >= TOAST_TTL_MS) state.toast = null
    if (!showBar && !state.toast) return null
    const children: HTMLElement[] = []

    if (state.toast) {
      const toast = state.toast
      children.push(
        h('div', {
          cls: 'bz-sync-cb-toast',
          children: [
            h('div', {
              cls: 'bz-sync-cb-toast-in',
              children: [
                iconEl('check'),
                h('span', { text: toast.text }),
                h('span', { cls: 'bz-sync-cb-toast-sep' }),
                h('button', {
                  cls: 'bz-sync-cb-toast-undo',
                  attr: { type: 'button', 'data-act': 'toast-undo' },
                  events: { click: () => confirmRevertToast(toast) },
                  children: [iconEl('undo-2'), h('span', { text: t('cb.revert') })],
                }),
              ],
            }),
          ],
        }),
      )
    }

    const parts: string[] = []
    if (s.readyItems > 0) parts.push(t('cb.readyItems', { n: s.readyItems }))
    if (s.waitingItems > 0) parts.push(t('cb.waitingItems', { n: s.waitingItems, k: s.waitingBlocks }))
    const pct = s.blocks > 0 ? Math.round((s.decided / s.blocks) * 100) : 0
    const fill = h('i')
    fill.style.width = `${pct}%`

    let primaryLabel: string
    let primaryDisabled: boolean
    if (state.busy) {
      primaryLabel = t('cb.applying')
      primaryDisabled = true
    } else if (s.readyItems > 0) {
      primaryLabel = s.readyBlocks > 0 ? t('cb.applyN', { n: s.readyItems, m: s.readyBlocks }) : t('cb.applyItemsOnly', { n: s.readyItems })
      primaryDisabled = false
    } else {
      primaryLabel = t('cb.applyShort', { k: s.waitingBlocks })
      primaryDisabled = true
    }

    if (showBar) {
      children.push(
        h('div', {
          cls: 'bz-sync-cb-bar-in',
          children: [
            h('div', {
              cls: 'bz-sync-cb-bar-info',
              children: [
                h('div', {
                  cls: 'bz-sync-cb-bar-top',
                  children: [
                    h('span', { cls: 'bz-sync-cb-barnum', text: t('cb.decided', { done: s.decided, total: s.blocks }) }),
                    ...(parts.length > 0 ? [h('span', { cls: 'bz-sync-cb-barhint', text: parts.join(' · ') })] : []),
                  ],
                }),
                h('div', { cls: 'bz-sync-cb-progress', children: [fill] }),
              ],
            }),
            h('div', {
              cls: 'bz-sync-cb-bar-acts',
              children: [
                vBtn(t('cb.reset'), {
                  kind: 'ghost',
                  sm: true,
                  disabled: s.decided === 0 || state.busy,
                  attr: { 'data-act': 'reset' },
                  onClick: resetAll,
                }),
                vBtn(primaryLabel, { kind: 'solid', disabled: primaryDisabled, attr: { 'data-act': 'apply' }, onClick: openApplyConfirm }),
              ],
            }),
          ],
        }),
      )
    }

    return h('div', { cls: 'bz-sync-cb-foot', children })
  }

  const buildPage = (): HTMLElement => {
    const nodes: HTMLElement[] = [renderHead()]

    if (state.items.length === 0) {
      nodes.push(
        h('div', {
          cls: 'bz-sync-cb-empty',
          children: [vBanner({ tone: 'ok', icon: 'check', title: t('ui2.noConflictsTitle'), sub: t('ui2.noConflictsSub') })],
        }),
      )
    } else {
      nodes.push(renderToolbar())
      for (const item of state.items) {
        if (state.onlyUndecided && item.status === 'ready' && item.loaded && item.loaded.blocks.length > 0) {
          if (!item.picks.some((p) => p === null)) continue
        }
        nodes.push(renderGroup(item))
      }
    }

    const recent = renderRecent()
    if (recent) nodes.push(recent)
    nodes.push(renderRules())

    const foot = renderFooter()
    if (foot) nodes.push(foot)

    return h('div', {
      cls: 'bz-sync-vpage bz-sync-v2 bz-sync-cb-page',
      children: [h('div', { cls: 'bz-sync-cb-wrap', children: nodes })],
    })
  }

  function render(opts: { revealCursor?: boolean } = {}): void {
    if (!alive) return
    const scroller = root.closest<HTMLElement>('.bz-sync-scroll')
    const keepTop = scroller ? scroller.scrollTop : 0
    root.replaceChildren(buildPage())
    if (scroller) scroller.scrollTop = keepTop
    if (opts.revealCursor) {
      const cur = root.querySelector('.bz-sync-cb-block.is-cursor')
      if (cur instanceof HTMLElement) {
        try {
          const scRect = scroller ? scroller.getBoundingClientRect() : null
          const curRect = cur.getBoundingClientRect()
          const bar = root.querySelector('.bz-sync-cb-bar-in')
          const barTop = bar instanceof HTMLElement ? bar.getBoundingClientRect().top : 0
          if (scroller && scRect && curRect.height > 0) {
            const topLimit = scRect.top + 8
            const bottomLimit = Math.min(scRect.bottom, barTop > scRect.top ? barTop : scRect.bottom) - 8
            if (curRect.bottom > bottomLimit) scroller.scrollTop += curRect.bottom - bottomLimit
            else if (curRect.top < topLimit) scroller.scrollTop -= topLimit - curRect.top
          }
        } catch {
          /* jsdom 等环境无布局，忽略 */
        }
      }
    }
    scheduleToastClear()
  }

  doc.addEventListener('keydown', onKeyDown)
  render()
  void reloadAll()

  return {
    destroy(): void {
      alive = false
      if (toastTimer !== null) {
        clearTimeout(toastTimer)
        toastTimer = null
      }
      doc.removeEventListener('keydown', onKeyDown)
    },
    refresh(): void {
      void reloadAll()
    },
  }
}
