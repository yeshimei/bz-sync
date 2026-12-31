/* ============================================================
 * 授权页（src/ui/pages/license.ts）
 *
 * 五态：免费 / 高级(Pro) / 赞助人 / 已过期 / 已停用。
 * 档位、有效期、脱敏号、上次核对时间全部来自 getLicenseState() 快照；
 * 激活码只展示 masked，绝不展示完整码。功能对照表数据源在 plan.ts，
 * 本页不另写阈值。
 * ============================================================ */

import {
  badge,
  button,
  card,
  ConfirmDangerModal,
  h,
  iconEl,
  settingRow,
  stack,
  clear,
} from '../kit'
import type { BadgeTone } from '../kit/badges'
import type { PageCtx, PageHandle } from '../contract'
import type { EntitlementTier } from '../../license/entitlement'
import { purchaseUrl } from '../../data/links'
import { isChineseUI, type TFn } from '../../i18n'
import { openUnlockModal } from '../modals/unlock'

type TierKind = 'free' | 'paid' | 'blocked'

interface TierMeta {
  badgeKey: string
  tone: BadgeTone
  descKey: string
  kind: TierKind
}

const TIER_META: Record<EntitlementTier, TierMeta> = {
  free: { badgeKey: 'license.free', tone: 'base', descKey: 'license.tierFreeDesc', kind: 'free' },
  pro: { badgeKey: 'license.pro', tone: 'accent', descKey: 'license.tierProDesc', kind: 'paid' },
  patron: { badgeKey: 'license.patron', tone: 'ok', descKey: 'license.patronDesc', kind: 'paid' },
  grace: { badgeKey: 'license.pro', tone: 'warn', descKey: 'license.tierProDesc', kind: 'paid' },
  expired: { badgeKey: 'license.expired', tone: 'danger', descKey: 'license.expiredDesc', kind: 'blocked' },
  revoked: { badgeKey: 'license.revoked', tone: 'danger', descKey: 'license.revokedDesc', kind: 'blocked' },
  invalid: { badgeKey: 'license.free', tone: 'base', descKey: 'license.tierFreeDesc', kind: 'free' },
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 有效期展示：YYYY-MM-DD（本地时区）。 */
function formatExpiry(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 上次核对相对时间；0 视为从未核对。 */
function relativeWhen(ts: number, t: TFn): string {
  if (!ts) return t('time.never')
  const diff = Date.now() - ts
  if (diff < 60_000) return t('time.justNow')
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return t('time.minutes', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('time.hours', { n: hours })
  return t('time.days', { n: Math.floor(hours / 24) })
}

export function mountLicensePage(ctx: PageCtx, root: HTMLElement): PageHandle {
  let recheckBtn: HTMLButtonElement | null = null

  const render = (): void => {
    clear(root)
    const snapshot = ctx.host.getLicenseState()
    const meta = TIER_META[snapshot.tier] ?? TIER_META.free
    const t = ctx.t

    const infoRows: HTMLElement[] = []

    // 激活码（脱敏号；无码不渲染）
    if (snapshot.codePresent && snapshot.masked) {
      infoRows.push(
        settingRow({
          title: t('license.code'),
          control: hMeta(snapshot.masked, 'bz-sync-input-mono'),
        }),
      )
    }

    // 有效期：赞助人永久有效；其余按 exp 时间戳；无 exp 不渲染
    if (snapshot.patron) {
      infoRows.push(settingRow({ title: t('license.expires'), control: hMeta(t('license.forever')) }))
    } else if (snapshot.exp > 0) {
      infoRows.push(settingRow({ title: t('license.expires'), control: hMeta(formatExpiry(snapshot.exp)) }))
    }

    // 上次核对时间
    infoRows.push(
      settingRow({
        title: t('license.checkedAt', { t: relativeWhen(snapshot.checkedAt, t) }),
        control: hMeta(''),
      }),
    )

    const actions = renderActions(meta.kind)

    root.append(
      card({
        cls: 'bz-sync-license-card',
        children: [
          h('div', {
            cls: 'bz-sync-license-head',
            children: [
              h('span', { cls: 'bz-sync-license-mark' }, [iconEl('shield')]),
              h('div', {
                cls: 'bz-sync-row-main',
                children: [
                  h('div', { cls: 'bz-sync-card-title', text: t('app.name') }),
                  h('div', { cls: 'bz-sync-row-meta', text: t('about.version', { v: ctx.host.version }) }),
                ],
              }),
              badge(meta.tone, t(meta.badgeKey)),
            ],
          }),
          h('div', { cls: 'bz-sync-license-desc', text: t(meta.descKey) }),
          stack(infoRows),
          h('div', { cls: 'bz-sync-license-actions' }, actions),
        ],
      }),
    )
  }

  /** 右侧元信息槽位（settingRow 的 control 位）。 */
  function hMeta(text: string, cls?: string): HTMLElement {
    return h('div', { cls: ['bz-sync-row-meta', cls].filter(Boolean), text })
  }

  function renderActions(kind: TierKind): HTMLElement[] {
    const t = ctx.t
    const out: HTMLElement[] = []

    if (kind === 'free') {
      out.push(
        button('primary', {
          label: t('unlock.activate'),
          onClick: () => openUnlockModal(ctx, { onActivated: refresh }),
        }),
        button('ink', { label: t('license.upgradeTip'), onClick: () => ctx.host.openLink(purchaseUrl(isChineseUI())) }),
      )
      return out
    }

    if (kind === 'paid') {
      recheckBtn = button('ink', { label: t('action.recheck'), onClick: () => void recheck() })
      out.push(recheckBtn)
      out.push(
        button('danger', {
          label: t('action.deactivate'),
          onClick: () => {
            ctx.openModal(
              new ConfirmDangerModal(ctx.app, {
                heading: t('action.deactivate'),
                description: t('license.deactivateConfirm'),
                confirmLabel: t('action.deactivate'),
                cancelLabel: t('action.cancel'),
                onConfirm: () => {
                  void ctx.host.deactivateLicense().then(refresh)
                },
              }),
            )
          },
        }),
      )
      return out
    }

    // blocked：已过期 / 已停用
    out.push(
      button('primary', {
        label: t('unlock.activate'),
        onClick: () => openUnlockModal(ctx, { onActivated: refresh }),
      }),
      button('ink', { label: t('action.upgrade'), onClick: () => ctx.host.openLink(purchaseUrl(isChineseUI())) }),
    )
    return out
  }

  async function recheck(): Promise<void> {
    if (recheckBtn) recheckBtn.disabled = true
    const result = await ctx.host.checkLicenseNow()
    if (recheckBtn) recheckBtn.disabled = false
    if (result.ok) {
      ctx.host.toast(ctx.t('action.recheck'), 'check')
    } else {
      ctx.host.toast(result.error ?? ctx.t('unlock.err.offline'), 'alert')
    }
    refresh()
  }

  function refresh(): void {
    render()
  }

  render()

  return {
    destroy(): void {
      root.replaceChildren()
    },
    refresh,
  }
}
