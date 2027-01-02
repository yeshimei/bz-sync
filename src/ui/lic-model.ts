/* ============================================================
 * licGrp 与解锁对照表的纯模型（src/ui/lic-model.ts）
 *
 * 句式、条件行与折行结构 1:1 对齐 bz Reader settings.ts licGrp / tierText：
 *  - 状态行永远第一行，纯文字无徽章；状态行右侧仅「核对 / 重试」（有码时）；
 *  - 有激活码（codePresent）才有「上次核对」行（含失败原因与核对/重试）；
 *  - 激活码行：paid 且未点重新激活时 input 只读 + 「重新激活」，否则可编辑 + 「激活」，
 *    有码时另带「注销」；
 *  - 仅未付费（!paid）显示高级版权益行（一句话权益 + 查看功能对照 + 去购买）。
 * ============================================================ */

import type { TFn } from '../i18n'
import type { EntitlementSnapshot } from '../license/entitlement'
import { PLAN_GROUPS, PLAN_TABLE, FREE_QUOTA, planTotals, type PlanCell } from '../license/plan'

export interface LicView {
  paid: boolean
  patron: boolean
  trial: boolean
  revoked: boolean
  name: string
  hasCode: boolean
  readonly: boolean
  tierText: string
  statusOverride: string
  checkTimeText: string
  checkFailText: string
  checkFail: 'offline' | 'source' | null
  checking: boolean
  hasRecheck: boolean
  showStatusRecheck: boolean
  showLastCheckRetry: boolean
  showLastCheck: boolean
  showClearBtn: boolean
  showCodeClear: boolean
  codeActionKind: 'relicense' | 'activate'
  codeActionLabel: string
  checkButtonLabel: string
  inputValue: string
  placeholder: string
  licenseMasked: string
  showProUpsell: boolean
  rowCount: number
}

export interface LicModelOptions {
  relicense?: boolean
  checking?: boolean
  checkFail?: 'offline' | 'source' | null
  limitReached?: boolean
  maxDevices?: number
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatDateOnly(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function formatFullDateTime(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function buildLicView(
  snap: EntitlementSnapshot,
  opts: LicModelOptions,
  t: TFn,
  now: number = Date.now(),
): LicView {
  const relicense = opts.relicense === true
  const checking = opts.checking === true
  const checkFail = opts.checkFail ?? null
  const hasCode = Boolean(snap.codePresent || snap.masked)
  const tier = snap.tier
  const isTrialPlan = snap.plan === 'trial'
  const isTrial = snap.trial === true || isTrialPlan

  let paid = tier === 'pro' || tier === 'patron'
  let patron = false
  let trial = false
  let revoked = false
  let tierText = t('lic.base')
  const name = (snap.name ?? '').trim()
  const who = name ? t('lic.who', { name }) : ''
  const forever = t('lic.forever')
  const until = snap.exp > 0 ? t('lic.until', { date: formatDateOnly(snap.exp) }) : forever

  /* 判定顺序与 bz Reader tierText 一致：
     限设备数 → 有效档（试用 / 付费）→ 停用 → 过期 → 验签失败 → 离线宽限超期
     → 最低版本 → 试用码版本（落后 / 拿不到最新版）→ 基础版。 */
  if (opts.limitReached) {
    paid = false
    tierText = t('lic.limit', { max: opts.maxDevices ?? FREE_QUOTA.devices })
  } else if (tier === 'pro' || tier === 'patron') {
    if (isTrial) {
      trial = true
      const days = snap.exp > 0 ? Math.max(1, Math.floor((snap.exp - now) / 86_400_000)) : 1
      tierText = t('lic.trial', { who, days })
    } else {
      if (tier === 'patron' || snap.patron) patron = true
      tierText = patron
        ? t('lic.tierPatron', { who, until })
        : t('lic.tierPaid', { who, until })
    }
  } else if (tier === 'revoked') {
    paid = false
    revoked = true
    const idPart = snap.id ? t('lic.revokedId', { id: snap.id }) : ''
    tierText = t('lic.revoked', { id: idPart })
  } else if (tier === 'expired') {
    paid = false
    const date = formatDateOnly(snap.exp)
    tierText = isTrial ? t('lic.trialExpired', { date }) : t('lic.expired', { date })
  } else if (tier === 'invalid') {
    paid = false
    tierText = t('lic.invalid')
  } else if (tier === 'free' && snap.offlineBlocked && hasCode) {
    paid = false
    tierText = t('lic.offlineGrace')
  } else if (tier === 'free' && snap.minVersionBlocked === true) {
    paid = false
    tierText = t('lic.minVersion')
  } else if (tier === 'free' && hasCode && isTrial) {
    paid = false
    if (snap.trialBlock === 'outdated') {
      tierText = t('lic.trialOutdated', {
        now: snap.pluginVersion ? `v${snap.pluginVersion}` : '',
        latest: snap.latestVersion ? `v${snap.latestVersion}` : '',
      })
    } else if (snap.trialBlock === 'unknown') {
      tierText = t('lic.trialNeedLatest')
    }
  }

  const readonly = paid && hasCode && !relicense
  const codeActionKind: 'relicense' | 'activate' = paid && !relicense ? 'relicense' : 'activate'
  const showProUpsell = !paid
  const showLastCheck = hasCode
  const hasRecheck = hasCode && !checkFail
  const showStatusRecheck = hasCode && !checkFail
  const showLastCheckRetry = hasCode && Boolean(checkFail)
  // 行数严格与 lic-group.ts 实际渲染的 .bz-sync-setrow 数量一致
  const totalRows = 1 /* 状态 */ + (hasCode ? 1 : 0) + 1 /* 激活码 */ + (showProUpsell ? 1 : 0)

  const checkFailText =
    checkFail === 'offline' ? t('lic.failOffline') : checkFail === 'source' ? t('lic.failSource') : ''

  return {
    paid,
    patron,
    trial,
    revoked,
    name,
    hasCode,
    readonly,
    tierText,
    statusOverride: checking ? t('lic.checking') : '',
    checkTimeText: snap.checkedAt > 0 ? t('lic.checkedAt', { time: formatFullDateTime(snap.checkedAt) }) : t('lic.checkedNever'),
    checkFailText,
    checkFail,
    checking,
    hasRecheck,
    showStatusRecheck,
    showLastCheckRetry,
    showLastCheck,
    showClearBtn: hasCode,
    showCodeClear: hasCode,
    codeActionKind,
    codeActionLabel: codeActionKind === 'relicense' ? t('lic.relicense') : t('lic.activate'),
    checkButtonLabel: checkFail ? t('lic.retry') : t('lic.recheck'),
    inputValue: relicense || !hasCode ? '' : snap.masked,
    placeholder: t('unlock.codePlaceholder'),
    licenseMasked: hasCode ? snap.masked : '',
    showProUpsell,
    rowCount: totalRows,
  }
}

export interface AboutBarBadge {
  label: string
  tone: 'base' | 'accent' | 'ok'
  withSeal: boolean
}

export function aboutBarBadge(view: LicView, t: TFn): AboutBarBadge {
  if (view.patron) {
    return { label: view.name || t('lic.pro'), tone: 'accent', withSeal: true }
  }
  if (view.paid) {
    return { label: view.trial ? t('lic.trialBadge') : t('lic.pro'), tone: 'accent', withSeal: false }
  }
  return { label: t('lic.base'), tone: 'base', withSeal: false }
}

/* ---------------- 查看功能对照（reader overlayUnlock 行结构） ---------------- */

export interface PlanCompareRowView {
  key: string
  title: string
  freeCell: PlanCell
  proCell: PlanCell
  part: boolean
  note: string
}

export interface PlanCompareModel {
  groups: Array<{ title: string; keys: string[]; rows: PlanCompareRowView[] }>
  rows: PlanCompareRowView[]
  totals: { free: number; pro: number }
}

/** 分组顺序、分组标题、行键都来自 src/license/plan.ts 的 PLAN_GROUPS（单一数据源，README 对齐） */
const COMPARE_GROUPS: ReadonlyArray<{ titleKey: string; keys: readonly string[] }> = PLAN_GROUPS.map((group) => ({
  titleKey: group.titleKey,
  keys: group.rows,
}))

/** part 备注：免费额度 / 高级额度（英文化用 t 覆盖，保证英界面显示英文额度文案） */
export function partNote(key: string, langZh: boolean): string {
  const notes: Record<string, { zh: string; en: string }> = {
    devices: { zh: `${FREE_QUOTA.devices} 台 / 不限`, en: `${FREE_QUOTA.devices} devices / Unlimited` },
    history: { zh: `${FREE_QUOTA.historyDays} 天 / 不限`, en: `${FREE_QUOTA.historyDays} days / Unlimited` },
    trash: { zh: `${FREE_QUOTA.trashDays} 天 / 不限`, en: `${FREE_QUOTA.trashDays} days / Unlimited` },
    backup: {
      zh: `手动保留 ${FREE_QUOTA.backupKeepFree} 份 / 同步前自动，轮换 ${FREE_QUOTA.backupKeepPro} 份`,
      en: `Manual, keep ${FREE_QUOTA.backupKeepFree} / Auto before sync, rotate ${FREE_QUOTA.backupKeepPro}`,
    },
    storageDirect: {
      zh: `${FREE_QUOTA.storageMax} 个 / 不限`,
      en: `${FREE_QUOTA.storageMax} / Unlimited`,
    },
  }
  const hit = notes[key]
  if (hit) return langZh ? hit.zh : hit.en
  const row = PLAN_TABLE.find((item) => item.key === key)
  if (!row) return ''
  return [row.freeNote, row.proNote].filter(Boolean).join(' / ')
}

export function planCompareModel(t: TFn): PlanCompareModel {
  // 中文判断：解锁标题 key 与英文一致但基础版文案不同
  const langZh = t('lic.base') === '基础版'
  const rows: PlanCompareRowView[] = []
  const groups = COMPARE_GROUPS.map((g) => {
    const gRows = g.keys.map((key) => {
      const def = PLAN_TABLE.find((item) => item.key === key)
      const freeCell: PlanCell = def ? def.free : 'no'
      const proCell: PlanCell = def ? def.pro : 'yes'
      const isPart = freeCell === 'part'
      const item: PlanCompareRowView = {
        key,
        title: t(`plan.${key}`),
        freeCell,
        proCell,
        part: isPart,
        note: isPart ? partNote(key, langZh) : '',
      }
      rows.push(item)
      return item
    })
    return { title: t(g.titleKey), keys: [...g.keys], rows: gRows }
  })
  return { groups, rows, totals: planTotals() }
}
