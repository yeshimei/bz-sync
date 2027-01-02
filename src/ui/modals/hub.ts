/* ============================================================
 * bz sync · Hub 服务器与邀请弹窗（BzsModal 新壳体系）
 *
 * - 服务器地址 / 连接状态测试（healthz）
 * - 已连接空间状态（空间 ID、设备 ID、上次同步、配额/速率/吊销错误提示）
 * - 生成邀请链接 + 二维码 + 有效期选择 + 过期时间 + 复制
 * - 输入邀请链接加入（竖向预览卡片 + 确认加入）
 * - 自建管理员建库（管理员令牌仅本次使用）/ 已有设备令牌与恢复码连接
 * ============================================================ */
import type { HubStatusView } from '../host'
import type { SyncHost } from '../host'
import { t as uiT } from '../../i18n'
import { parseHubInviteLink } from '../../core/hub-protocol'
import { hubErrorI18nKey } from '../../platform/hub-client'
import { qrElement } from '../../platform/qr-code'
import {
  button,
  card,
  field,
  h,
  secretField,
  segmentedTabs,
  settingRow,
  stack,
  switchControl,
} from '../kit'
import { BzsModal } from '../kit/modal'
import { formatDateTime } from '../common'
import { ConfirmDangerModal } from '../kit/modal'

export class HubModal extends BzsModal {
  private readonly host: SyncHost
  private readonly onDone: () => void
  private hubUrl: string
  private ttl = 600
  private inviteLink = ''
  private inviteExpiresAt = 0
  private joinLink: string
  private joinPreview: { hubUrl: string; vaultId: string; expiresAt: number } | null = null
  private adminToken = ''
  private tokenVaultId = ''
  private tokenValue = ''
  private tokenVk = ''
  private notice = ''
  private error = ''
  private busy = false

  constructor(host: SyncHost, onDone: () => void, prefillLink = '') {
    super(host.app, { heading: '', size: 'lg', fullMobile: true, className: 'bz-sync-v2-modal bz-sync-v2-form-modal bz-sync-hub-modal' })
    this.host = host
    this.onDone = onDone
    this.hubUrl = host.hubStatus?.().hubUrl ?? host.settings.hub?.hubUrl ?? host.settings.hubServerUrl ?? ''
    this.joinLink = prefillLink
    if (prefillLink) this.previewInvite(prefillLink)
  }

  override onOpen(): void {
    super.onOpen()
    this.render()
  }

  private render(): void {
    const titleEl = this.cardEl.firstElementChild?.firstElementChild
    if (titleEl instanceof HTMLElement) titleEl.textContent = uiT('hub.action.open')
    this.bodyEl.replaceChildren()
    this.footerEl.replaceChildren()
    this.setFooter([button('primary', { label: uiT('action.close') || this.host.t('storage.close'), onClick: () => this.close() })])
    this.fillBody()
  }

  private finish(): void {
    this.onDone()
    this.render()
  }

  private previewInvite(link: string): void {
    this.joinPreview = null
    this.error = ''
    const parsed = parseHubInviteLink(link, { now: Date.now() })
    if (!parsed.ok) {
      this.error = this.host.t(hubErrorI18nKey(parsed.reason === 'expired' ? 'invite-expired' : 'invite-invalid'))
      return
    }
    this.joinPreview = {
      hubUrl: parsed.invite.hubUrl,
      vaultId: parsed.invite.vaultId,
      expiresAt: parsed.invite.expiresAt,
    }
  }

  protected override fillBody(): void {
    const nodes: HTMLElement[] = []

    /* 1. 服务器地址与连接测试 */
    const urlField = field({
      label: uiT('hub.field.hubUrl'),
      value: this.hubUrl,
      placeholder: uiT('hub.field.hubUrlPlaceholder'),
      mono: true,
      onChange: (v) => (this.hubUrl = v),
    })
    nodes.push(
      card({
        children: [
          stack([
            h('div', { cls: 'bz-sync-row-meta', text: uiT('hub.field.hubUrlDesc') }),
            urlField.root,
            h('div', { cls: 'bz-sync-settings-actions' }, [
              button('plain', {
                label: uiT('hub.action.test'),
                disabled: this.busy,
                onClick: () => {
                  void this.runTask(async () => {
                    const res = await this.host.testHub?.(this.hubUrl)
                    if (res?.ok) this.notice = this.host.t('hub.test.ok', { version: res.version || '1' })
                    else this.error = this.host.t(hubErrorI18nKey(res?.code ?? 'network'))
                  })
                },
              }),
              button('ink', {
                label: this.host.t('storage.save'),
                disabled: this.busy,
                onClick: () => {
                  void this.runTask(async () => {
                    const res = await this.host.saveHubServerUrl?.(this.hubUrl)
                    if (res?.ok) this.notice = this.host.t('storage.saved')
                    else this.error = this.host.t(hubErrorI18nKey(res?.code ?? 'hub-url'))
                  })
                },
              }),
            ]),
          ]),
        ],
      }),
    )

    /* 2. 当前空间状态与邀请生成 */
    const status: HubStatusView | undefined = this.host.hubStatus?.()
    const hubCfg = this.host.settings.hub
    if (hubCfg && status?.configured) {
      const stateRows: Array<HTMLElement> = [
        h('div', { cls: 'bz-sync-card-title', text: this.host.t('hub.status.connected') }),
        h('div', { cls: 'bz-sync-row-meta', text: `${uiT('hub.field.hubUrl')}: ${hubCfg.hubUrl}` }),
        h('div', { cls: 'bz-sync-storage-code', text: `${uiT('hub.field.vaultId')}: ${hubCfg.vaultId}` }),
        h('div', { cls: 'bz-sync-row-meta', text: `${uiT('hub.field.deviceId')}: ${hubCfg.deviceId}` }),
        h('div', {
          cls: 'bz-sync-row-meta',
          text: this.host.t('storage.lastSuccess', { t: hubCfg.lastSyncAt ? formatDateTime(hubCfg.lastSyncAt) : this.host.t('storage.neverSynced') }),
        }),
        settingRow({
          title: uiT('hub.autoSync'),
          desc: uiT('hub.autoSyncDesc'),
          control: switchControl({
            checked: hubCfg.autoSync,
            onChange: (next) => {
              hubCfg.autoSync = next
              void this.host.saveSettings().then(() => this.finish())
            },
          }),
        }),
      ]
      if (hubCfg.lastError) {
        stateRows.push(
          h('div', {
            cls: 'bz-sync-error-text',
            text: this.host.t(hubErrorI18nKey(hubCfg.lastError), { code: hubCfg.lastError }),
          }),
        )
      }
      stateRows.push(
        h('div', { cls: 'bz-sync-settings-actions' }, [
          button('ink', {
            label: status.syncing ? uiT('hub.action.syncing') : uiT('hub.action.sync'),
            disabled: status.syncing || this.busy,
            onClick: () => {
              void this.runTask(async () => {
                const r = await this.host.syncHubNow?.()
                if (r && !r.ok) this.error = this.host.t(hubErrorI18nKey(r.code ?? 'network'), { code: r.code ?? '' })
                else this.notice = uiT('hub.sync.ok')
              })
            },
          }),
          button('danger', {
            label: uiT('hub.action.disconnect'),
            onClick: () => {
              new ConfirmDangerModal(this.host.app, {
                heading: uiT('hub.action.disconnect'),
                description: uiT('hub.action.disconnectConfirm'),
                confirmLabel: uiT('hub.action.disconnect'),
                cancelLabel: this.host.t('storage.cancel'),
                onConfirm: () => void this.host.disconnectHub?.().then(() => {
                  this.notice = uiT('hub.disconnected')
                  this.finish()
                }),
              }).open()
            },
          }),
        ]),
      )
      nodes.push(card({ children: stateRows }))

      const ttlTabs = segmentedTabs({
        active: String(this.ttl),
        options: [
          { id: '300', label: uiT('hub.invite.ttl5') },
          { id: '600', label: uiT('hub.invite.ttl10') },
          { id: '1800', label: uiT('hub.invite.ttl30') },
          { id: '3600', label: uiT('hub.invite.ttl60') },
        ],
        onChange: (id) => {
          this.ttl = Number(id)
          this.render()
        },
      })
      const inviteNodes: Array<HTMLElement> = [
        h('div', { cls: 'bz-sync-card-title', text: uiT('hub.invite.title') }),
        h('div', { cls: 'bz-sync-row-meta', text: uiT('hub.invite.desc') }),
        ttlTabs,
        button('ink', {
          label: uiT('hub.action.invite'),
          disabled: this.busy,
          onClick: () => {
            void this.runTask(async () => {
              const res = await this.host.inviteToHub?.(this.ttl)
              if (res?.ok && res.link && res.expiresAt) {
                this.inviteLink = res.link
                this.inviteExpiresAt = res.expiresAt
              } else {
                this.error = this.host.t(hubErrorI18nKey(res?.code ?? 'network'), { code: res?.code ?? '' })
              }
            })
          },
        }),
      ]
      if (this.inviteLink) {
        const qrBox = h('div', { cls: 'bz-sync-storage-qr' })
        qrBox.append(qrElement(this.inviteLink, 164))
        inviteNodes.push(
          field({
            label: uiT('hub.invite.linkLabel'),
            value: this.inviteLink,
            mono: true,
            onChange: () => undefined,
          }).root,
          h('div', { cls: 'bz-sync-storage-code', text: this.inviteLink }),
          qrBox,
          h('div', { cls: 'bz-sync-row-meta', text: uiT('hub.invite.expiresAt', { time: formatDateTime(this.inviteExpiresAt) }) }),
          h('div', { cls: 'bz-sync-row-meta', text: uiT('hub.invite.qrHint') }),
          button('plain', {
            label: uiT('hub.action.copy'),
            onClick: () => {
              void navigator.clipboard?.writeText(this.inviteLink)
              this.host.notify(uiT('hub.action.copied'))
            },
          }),
        )
      }
      nodes.push(card({ children: inviteNodes }))
    }

    /* 3. 邀请链接加入（预览竖向卡片） */
    const joinNodes: Array<HTMLElement> = [
      h('div', { cls: 'bz-sync-card-title', text: uiT('hub.join.title') }),
      h('div', { cls: 'bz-sync-row-meta', text: uiT('hub.join.desc') }),
      field({
        label: uiT('hub.invite.linkLabel'),
        value: this.joinLink,
        placeholder: uiT('hub.join.placeholder'),
        mono: true,
        onChange: (v) => {
          this.joinLink = v
        },
      }).root,
      button('plain', {
        label: uiT('hub.action.join'),
        disabled: this.busy,
        onClick: () => {
          this.previewInvite(this.joinLink)
          this.render()
        },
      }),
    ]
    if (this.joinPreview) {
      joinNodes.push(
        h('div', { cls: 'bz-sync-storage-preview' }, [
          h('div', { cls: 'bz-sync-card-title', text: uiT('hub.join.previewTitle') }),
          h('div', { cls: 'bz-sync-row-meta', text: `${uiT('hub.field.hubUrl')}: ${this.joinPreview.hubUrl}` }),
          h('div', { cls: 'bz-sync-storage-code', text: this.joinPreview.vaultId }),
          h('div', { cls: 'bz-sync-row-meta', text: uiT('hub.invite.expiresAt', { time: formatDateTime(this.joinPreview.expiresAt) }) }),
        ]),
        button('primary', {
          label: this.busy ? uiT('hub.action.joining') : uiT('hub.join.confirm'),
          disabled: this.busy,
          onClick: () => {
            void this.runTask(async () => {
              const res = await this.host.joinHubInvite?.(this.joinLink)
              if (res?.ok) {
                this.joinLink = ''
                this.joinPreview = null
                this.notice = uiT('hub.join.success')
                this.finish()
              } else {
                this.error = this.host.t(hubErrorI18nKey(res?.code ?? 'invite-invalid'), { code: res?.code ?? '' })
              }
            })
          },
        }),
      )
    }
    nodes.push(card({ children: joinNodes }))

    /* 4. 自建管理员建库 */
    nodes.push(
      card({
        children: [
          h('div', { cls: 'bz-sync-card-title', text: uiT('hub.admin.title') }),
          h('div', { cls: 'bz-sync-row-meta', text: uiT('hub.admin.hint') }),
          secretField({
            label: uiT('hub.admin.tokenLabel'),
            value: this.adminToken,
            showLabel: uiT('storage.space.show'),
            hideLabel: uiT('storage.space.hide'),
            onChange: (v) => (this.adminToken = v),
          }).root,
          button('plain', {
            label: this.busy ? uiT('hub.action.creatingVault') : uiT('hub.action.createVault'),
            disabled: this.busy || !this.adminToken.trim(),
            onClick: () => {
              void this.runTask(async () => {
                const res = await this.host.createHubVault?.({ hubUrl: this.hubUrl, adminToken: this.adminToken })
                this.adminToken = ''
                if (res?.ok) this.notice = uiT('hub.vault.created')
                else this.error = this.host.t(hubErrorI18nKey(res?.code ?? 'network'), { code: res?.code ?? '' })
              })
            },
          }),
        ],
      }),
    )

    /* 5. 已有设备令牌与恢复码连接 */
    nodes.push(
      card({
        children: [
          h('div', { cls: 'bz-sync-card-title', text: uiT('hub.token.title') }),
          h('div', { cls: 'bz-sync-row-meta', text: uiT('hub.token.hint') }),
          stack([
            field({
              label: uiT('hub.field.vaultId'),
              value: this.tokenVaultId,
              mono: true,
              onChange: (v) => (this.tokenVaultId = v),
            }).root,
            secretField({
              label: uiT('hub.field.token'),
              value: this.tokenValue,
              showLabel: uiT('storage.space.show'),
              hideLabel: uiT('storage.space.hide'),
              onChange: (v) => (this.tokenValue = v),
            }).root,
            secretField({
              label: uiT('hub.field.vk'),
              value: this.tokenVk,
              showLabel: uiT('storage.space.show'),
              hideLabel: uiT('storage.space.hide'),
              onChange: (v) => (this.tokenVk = v),
            }).root,
            button('plain', {
              label: uiT('hub.action.connectToken'),
              disabled: this.busy || !this.tokenValue.trim() || !this.tokenVk.trim(),
              onClick: () => {
                void this.runTask(async () => {
                  const res = await this.host.connectHubWithToken?.({
                    hubUrl: this.hubUrl,
                    vaultId: this.tokenVaultId,
                    token: this.tokenValue,
                    vk: this.tokenVk,
                  })
                  if (res?.ok) {
                    this.tokenValue = ''
                    this.tokenVk = ''
                    this.notice = this.host.t('hub.status.connected')
                  } else this.error = this.host.t(hubErrorI18nKey(res?.code ?? 'network'), { code: res?.code ?? '' })
                })
              },
            }),
          ]),
        ],
      }),
    )

    nodes.push(h('div', { cls: 'bz-sync-row-meta', text: uiT('hub.localOnly') }))
    if (this.notice) nodes.push(h('div', { cls: 'bz-sync-storage-ok', text: `✓ ${this.notice}` }))
    if (this.error) nodes.push(h('div', { cls: 'bz-sync-error-text', text: this.error }))
    this.bodyEl.append(stack(nodes, 'bz-sync-storage-form'))
  }

  private async runTask(fn: () => Promise<void>): Promise<void> {
    if (this.busy) return
    this.busy = true
    this.notice = ''
    this.error = ''
    this.render()
    try {
      await fn()
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
    } finally {
      this.busy = false
      this.render()
    }
  }
}
