/* ============================================================
 * 壳层断点与桌面宽壳纯模型（src/ui/shell-mode.ts）
 *
 * - 容器宽度 >= 760px（非移动 chrome）→ 宽壳 wide
 * - 已测得容器宽度 1..759px → 紧凑顶栏壳 compact
 * - 移动 chrome（isMobile / 移动视口）→ 移动壳 mobile
 * 纯函数，无 DOM / 无宿主依赖，便于单测覆盖全部边界。
 * ============================================================ */
import { resolveCenterTarget, type RecordsSub, type ShellPage } from './nav-model'
import { FREE_QUOTA } from '../license/plan'

export interface RetentionQuotaInput {
  isPaid: boolean
  /** 已不再参与折算（保留字段兼容旧调用）；生效天数统一由配额模块决定 */
  configuredDays?: number
  oldestVersionAt?: number | null
  now?: number
}

export interface RetentionQuotaModel {
  /** 生效保留天数（0 = 不限天数） */
  days: number
  /** 0 = 不限制保留份数（仍受每路径 20 条、全局 100 MB 保护上限） */
  count: number
  percent: number
}

/** 授权右卡「历史版本保留」：基础版 7 天，高级版不限；进度按最老版本已保留时长 / 上限计算。 */
export function retentionQuotaModel(input: RetentionQuotaInput): RetentionQuotaModel {
  if (input.isPaid) {
    return { days: 0, count: 0, percent: 100 }
  }
  const limitDays = FREE_QUOTA.historyDays
  let percent = 0
  if (typeof input.oldestVersionAt === 'number' && input.oldestVersionAt > 0) {
    const now = input.now ?? Date.now()
    const ageDays = Math.max(0, (now - input.oldestVersionAt) / 86400000)
    percent = limitDays > 0 ? Math.min(100, Math.max(0, Math.round((ageDays / limitDays) * 100))) : 0
  }
  return { days: limitDays, count: 0, percent }
}

export const SHELL_BREAKPOINT = 760

export type ShellMode = 'wide' | 'compact' | 'mobile'

export type ModalRouteTarget = 'announcement' | 'support' | 'patrons' | 'changelog'

export interface NormalizedCenterPage {
  route: ShellPage
  recordsSub?: RecordsSub
  modal?: ModalRouteTarget
}

export function resolveShellMode(clientWidth: number, measured: boolean, mobileChrome: boolean): ShellMode {
  if (mobileChrome) return 'mobile'
  if (measured && clientWidth > 0 && clientWidth < SHELL_BREAKPOINT) return 'compact'
  return 'wide'
}

export function normalizeCenterPage(input?: string | null): NormalizedCenterPage {
  const raw = input ?? ''
  switch (raw) {
    case 'announcement':
    case 'support':
    case 'patrons':
    case 'changelog':
      return { route: 'overview', modal: raw }
    case 'home':
      return { route: 'overview' }
    default: {
      const r = resolveCenterTarget(raw)
      return r.recordsSub ? { route: r.page, recordsSub: r.recordsSub } : { route: r.page }
    }
  }
}

export function pickSelectedIndex<T>(
  items: readonly T[],
  selectedKey: string | null | undefined,
  keyOf: (item: T) => string,
): number {
  if (items.length === 0) return -1
  if (selectedKey == null || selectedKey === '') return 0
  const idx = items.findIndex((item) => keyOf(item) === selectedKey)
  return idx >= 0 ? idx : 0
}

export interface DiffPairRow {
  kind: 'same' | 'add' | 'del' | 'change'
  leftNo: number | null
  rightNo: number | null
  leftText: string
  rightText: string
}

interface LcsOp {
  kind: 'same' | 'add' | 'del'
  text: string
}

/** 简化 LCS 行差异：先去公共前后缀，再在有限窗口内求 LCS，转成左右并排配对行。 */
export function diffPairRows(leftText: string, rightText: string): DiffPairRow[] {
  const split = (s: string): string[] => (s === '' ? [] : s.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n'))
  const a = split(leftText)
  const b = split(rightText)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }
  const midA = a.slice(start, Math.min(endA, start + 500))
  const midB = b.slice(start, Math.min(endB, start + 500))
  const n = midA.length
  const m = midB.length
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] = midA[i] === midB[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
    }
  }
  const ops: LcsOp[] = []
  for (let i = 0; i < start; i += 1) ops.push({ kind: 'same', text: a[i]! })
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && midA[i] === midB[j]) {
      ops.push({ kind: 'same', text: midA[i]! })
      i += 1
      j += 1
    } else if (i < n && (j >= m || table[i + 1]![j]! >= table[i]![j + 1]!)) {
      ops.push({ kind: 'del', text: midA[i]! })
      i += 1
    } else {
      ops.push({ kind: 'add', text: midB[j]! })
      j += 1
    }
  }
  for (let k = endA; k < a.length; k += 1) ops.push({ kind: 'same', text: a[k]! })

  const rows: DiffPairRow[] = []
  let lNo = 0
  let rNo = 0
  let k = 0
  while (k < ops.length) {
    const cur = ops[k]!
    if (cur.kind === 'same') {
      lNo += 1
      rNo += 1
      rows.push({ kind: 'same', leftNo: lNo, rightNo: rNo, leftText: cur.text, rightText: cur.text })
      k += 1
      continue
    }
    const dels: string[] = []
    const adds: string[] = []
    while (k < ops.length && ops[k]!.kind !== 'same') {
      if (ops[k]!.kind === 'del') dels.push(ops[k]!.text)
      else adds.push(ops[k]!.text)
      k += 1
    }
    const span = Math.max(dels.length, adds.length)
    for (let p = 0; p < span; p += 1) {
      const hasL = p < dels.length
      const hasR = p < adds.length
      if (hasL) lNo += 1
      if (hasR) rNo += 1
      const kind: DiffPairRow['kind'] = hasL && hasR ? 'change' : hasL ? 'del' : 'add'
      rows.push({
        kind,
        leftNo: hasL ? lNo : null,
        rightNo: hasR ? rNo : null,
        leftText: hasL ? dels[p]! : '',
        rightText: hasR ? adds[p]! : '',
      })
    }
  }
  return rows
}

export interface PlanQuotaInput {
  isPaid: boolean
  devicesUsed: number
  deviceLimit: number | null
  historyDays: number
  historyMaxDays?: number
}

export interface PlanQuotaModel {
  showActions: false
  devicesLabel: string
  devicePercent: number
  historyLabel: string
  historyPercent: number
  note: 'unlimited' | 'free-quota'
}

function clampPercent(used: number, limit: number): number {
  if (limit <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((used / limit) * 100)))
}

/** 设置授权面板右侧「当前套餐与额度」卡：只出额度进度与说明，绝不重复放购买/对照按钮。 */
export function planQuotaModel(input: PlanQuotaInput): PlanQuotaModel {
  const { isPaid, devicesUsed, deviceLimit, historyDays } = input
  const maxDays = input.historyMaxDays ?? 30
  if (isPaid) {
    return {
      showActions: false,
      devicesLabel: `${devicesUsed} · ∞`,
      devicePercent: 100,
      historyLabel: `${historyDays} d`,
      historyPercent: 100,
      note: 'unlimited',
    }
  }
  const limit = deviceLimit ?? 3
  const slotLabel = limit > 0 ? `${devicesUsed} / ${limit}` : String(devicesUsed)
  return {
    showActions: false,
    devicesLabel: slotLabel,
    devicePercent: clampPercent(devicesUsed, limit),
    historyLabel: `${historyDays} / ${maxDays} d`,
    historyPercent: clampPercent(historyDays, maxDays),
    note: 'free-quota',
  }
}

export function splitLabelValue(text: string): { key: string; value: string } {
  const idx = text.indexOf(':')
  if (idx < 0) return { key: '', value: text }
  return { key: text.slice(0, idx).trim(), value: text.slice(idx + 1).trim() }
}
