/** 直连存储：添加/编辑 WebDAV 配置、创建/加入空间、显示空间码与设备。 */
import { Modal, Setting } from 'obsidian'

import { normalizeStorages } from '../core/settings'
import type { StorageConfig } from '../core/types'
import { qrElement } from '../platform/qr-code'
import { makeButton, makeCard } from './common'
import type { StorageJoinPreview, SyncHost } from './host'
import {
  isInsecureHttpEndpoint,
  maskSpaceCode,
  parseSpaceCodeInput,
  spaceFingerprint,
  storageErrorText,
  storageEditCopy,
  storageSpaceLink,
} from './storage-ui'

interface StorageDraft {
  kind: 'webdav' | 's3'
  name: string
  endpoint: string
  username: string
  password: string
  bucket: string
  region: string
  urlStyle: 'path' | 'virtual'
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string
  prefix: string
  autoSync: boolean
  allowInsecureHttp: boolean
}

/** 添加/编辑一个直连存储（WebDAV / S3）。保存前用 normalizeStorages 归一（密码/密钥留空=沿用旧值）。 */
export class StorageEditModal extends Modal {
  private host: SyncHost
  private existing: StorageConfig | null
  private onDone: () => void
  private draft: StorageDraft
  private saving = false
  private testing = false
  private error = ''

  constructor(host: SyncHost, existing: StorageConfig | null, onDone: () => void) {
    super(host.app)
    this.host = host
    this.existing = existing
    this.onDone = onDone
    this.draft = {
      kind: existing?.kind === 's3' ? 's3' : 'webdav',
      name: existing?.name ?? '',
      endpoint: existing?.endpoint ?? '',
      username: existing?.username ?? '',
      password: '',
      bucket: existing?.bucket ?? '',
      region: existing?.region ?? 'us-east-1',
      urlStyle: existing?.urlStyle === 'virtual' ? 'virtual' : 'path',
      accessKeyId: existing?.accessKeyId ?? '',
      secretAccessKey: '',
      sessionToken: '',
      prefix: existing?.prefix ?? '',
      autoSync: existing?.autoSync !== false,
      allowInsecureHttp: existing?.allowInsecureHttp === true,
    }
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private draftConfig(): StorageConfig | null {
    const t = this.host.t
    const raw: Record<string, unknown> = {
      ...(this.existing ?? {}),
      kind: this.draft.kind,
      name: this.draft.name,
      endpoint: this.draft.endpoint,
      prefix: this.draft.prefix,
      autoSync: this.draft.autoSync,
      allowInsecureHttp: this.draft.allowInsecureHttp,
    }
    if (this.draft.kind === 'webdav') {
      raw.username = this.draft.username
      raw.password = this.draft.password
      // 从 S3 切回 WebDAV：不保留 S3 凭据/字段
      delete raw.bucket
      delete raw.region
      delete raw.urlStyle
      delete raw.accessKeyId
      delete raw.secretAccessKey
      delete raw.sessionToken
    } else {
      raw.bucket = this.draft.bucket
      raw.region = this.draft.region
      raw.urlStyle = this.draft.urlStyle
      raw.accessKeyId = this.draft.accessKeyId
      raw.secretAccessKey = this.draft.secretAccessKey
      raw.sessionToken = this.draft.sessionToken
      delete raw.username
      delete raw.password
    }
    if (!this.existing) delete raw.id
    const normalized = normalizeStorages([raw], this.host.settings.storages ?? [])[0]
    if (!normalized) {
      this.error = t('storage.invalidConfig')
      return null
    }
    if (normalized.kind === 's3') {
      if (!normalized.bucket) {
        this.error = t('storage.err.s3Bucket')
        return null
      }
      if (!normalized.accessKeyId || !normalized.secretAccessKey) {
        this.error = t('storage.err.s3Credentials')
        return null
      }
    }
    return normalized
  }

  private async runTest(): Promise<void> {
    if (this.testing || this.saving) return
    const t = this.host.t
    this.error = ''
    const cfg = this.draftConfig()
    if (!cfg) {
      this.render()
      return
    }
    this.testing = true
    this.render()
    let result: { ok: boolean; code?: string } = { ok: false, code: 'raw-http-unavailable' }
    try {
      result = (await this.host.testStorageConfig?.(cfg)) ?? result
    } catch {
      result = { ok: false, code: 'storage-error' }
    }
    this.testing = false
    if (!result.ok) this.error = t('storage.testFailed', { e: storageErrorText(t, result.code) })
    this.host.notify(result.ok ? t('storage.testOk') : this.error, result.ok ? 4000 : 7000)
    this.render()
  }

  private async save(): Promise<void> {
    if (this.saving || this.testing) return
    const t = this.host.t
    this.error = ''
    const cfg = this.draftConfig()
    if (!cfg) {
      this.render()
      return
    }
    this.saving = true
    this.render()
    let saved: StorageConfig | null = null
    try {
      saved = (await this.host.saveStorage?.(cfg)) ?? null
    } catch {
      saved = null
    }
    this.saving = false
    if (!saved) {
      this.error = t('storage.invalidConfig')
      this.render()
      return
    }
    this.host.notify(t('storage.saved'))
    this.close()
    this.onDone()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    const copy = storageEditCopy(this.draft.kind, this.existing !== null)
    el.empty()
    el.createEl('h2', {
      text: t(copy.title),
      cls: 'bz-sync-title',
    })
    el.createDiv({ text: t(copy.desc), cls: 'bz-sync-muted bz-sync-note' })

    new Setting(el)
      .setName(t('storage.field.kind'))
      .setDesc(t('storage.field.kindDesc'))
      .addDropdown((dropdown) => {
        dropdown.addOption('webdav', t('storage.kindWebdav'))
        dropdown.addOption('s3', t('storage.kindS3'))
        dropdown.setValue(this.draft.kind)
        dropdown.onChange((value) => {
          this.draft.kind = value === 's3' ? 's3' : 'webdav'
          this.error = ''
          this.render()
        })
      })

    new Setting(el)
      .setName(t('storage.field.name'))
      .setDesc(t(copy.nameDesc))
      .addText((text) => {
        text.setValue(this.draft.name)
        text.inputEl.placeholder = t(copy.namePlaceholder)
        text.onChange((value) => {
          this.draft.name = value
        })
      })

    new Setting(el)
      .setName(t(copy.endpointLabel))
      .setDesc(t(copy.endpointDesc))
      .addText((text) => {
        text.setValue(this.draft.endpoint)
        text.inputEl.type = 'url'
        text.inputEl.placeholder = t(copy.endpointPlaceholder)
        text.onChange((value) => {
          this.draft.endpoint = value
        })
      })

    if (this.draft.kind === 'webdav') {
      new Setting(el)
        .setName(t('storage.field.username'))
        .addText((text) => {
          text.setValue(this.draft.username)
          text.onChange((value) => {
            this.draft.username = value
          })
        })

      new Setting(el)
        .setName(t('storage.field.password'))
        .setDesc(t('storage.field.passwordDesc'))
        .addText((text) => {
          text.setValue(this.draft.password)
          text.inputEl.type = 'password'
          text.onChange((value) => {
            this.draft.password = value
          })
        })
    } else {
      new Setting(el)
        .setName(t('storage.field.bucket'))
        .setDesc(t('storage.field.bucketDesc'))
        .addText((text) => {
          text.setValue(this.draft.bucket)
          text.onChange((value) => {
            this.draft.bucket = value
          })
        })

      new Setting(el)
        .setName(t('storage.field.region'))
        .setDesc(t('storage.field.regionDesc'))
        .addText((text) => {
          text.setValue(this.draft.region)
          text.onChange((value) => {
            this.draft.region = value
          })
        })

      new Setting(el)
        .setName(t('storage.field.urlStyle'))
        .setDesc(t('storage.field.urlStyleDesc'))
        .addDropdown((dropdown) => {
          dropdown.addOption('path', t('storage.field.urlStylePath'))
          dropdown.addOption('virtual', t('storage.field.urlStyleVirtual'))
          dropdown.setValue(this.draft.urlStyle)
          dropdown.onChange((value) => {
            this.draft.urlStyle = value === 'virtual' ? 'virtual' : 'path'
          })
        })

      new Setting(el)
        .setName(t('storage.field.accessKeyId'))
        .setDesc(t('storage.field.accessKeyIdDesc'))
        .addText((text) => {
          text.setValue(this.draft.accessKeyId)
          text.onChange((value) => {
            this.draft.accessKeyId = value
          })
        })

      new Setting(el)
        .setName(t('storage.field.secretAccessKey'))
        .setDesc(t('storage.field.secretAccessKeyDesc'))
        .addText((text) => {
          text.setValue(this.draft.secretAccessKey)
          text.inputEl.type = 'password'
          text.onChange((value) => {
            this.draft.secretAccessKey = value
          })
        })

      new Setting(el)
        .setName(t('storage.field.sessionToken'))
        .setDesc(t('storage.field.sessionTokenDesc'))
        .addText((text) => {
          text.setValue(this.draft.sessionToken)
          text.inputEl.type = 'password'
          text.onChange((value) => {
            this.draft.sessionToken = value
          })
        })
    }

    new Setting(el)
      .setName(t(copy.prefixLabel))
      .setDesc(t(copy.prefixDesc))
      .addText((text) => {
        text.setValue(this.draft.prefix)
        text.onChange((value) => {
          this.draft.prefix = value
        })
      })

    new Setting(el)
      .setName(t('storage.field.autoSync'))
      .setDesc(t('storage.field.autoSyncDesc'))
      .addToggle((toggle) => {
        toggle.setValue(this.draft.autoSync)
        toggle.onChange((value) => {
          this.draft.autoSync = value
        })
      })

    new Setting(el)
      .setName(t('storage.field.allowInsecureHttp'))
      .setDesc(t(copy.insecureDesc))
      .addToggle((toggle) => {
        toggle.setValue(this.draft.allowInsecureHttp)
        toggle.onChange((value) => {
          this.draft.allowInsecureHttp = value
          this.render()
        })
      })

    if (isInsecureHttpEndpoint(this.draft.endpoint.trim())) {
      el.createDiv({ text: t(copy.insecureWarn), cls: 'bz-sync-error' })
    }
    if (this.error) el.createDiv({ text: this.error, cls: 'bz-sync-error' })

    const footer = el.createDiv('bz-sync-footer')
    const testBtn = makeButton(
      footer,
      this.testing ? t('storage.testing') : t('storage.test'),
      () => void this.runTest(),
      'bz-sync-btn bz-sync-btn-ghost',
    )
    testBtn.disabled = this.testing || this.saving
    const saveBtn = makeButton(
      footer,
      this.saving ? t('storage.syncing') : t('storage.save'),
      () => void this.save(),
      'bz-sync-btn bz-sync-btn-primary',
    )
    saveBtn.disabled = this.saving || this.testing
    makeButton(footer, t('storage.cancel'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
  }
}

/** 同步空间：显示空间码/指纹/二维码，创建新空间，或粘贴空间码/深链预览后加入。 */
export class StorageSpaceModal extends Modal {
  private host: SyncHost
  private storageId: string
  private onDone: () => void
  private joinInput: string
  private preview: StorageJoinPreview | null = null
  private reveal = false
  private busy = false
  private error = ''

  constructor(host: SyncHost, storageId: string, onDone: () => void, prefill = '') {
    super(host.app)
    this.host = host
    this.storageId = storageId
    this.onDone = onDone
    this.joinInput = prefill
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private current(): StorageConfig | undefined {
    return (this.host.settings.storages ?? []).find((item) => item.id === this.storageId)
  }

  private async createSpace(): Promise<void> {
    if (this.busy) return
    const t = this.host.t
    this.error = ''
    this.busy = true
    this.render()
    let info: { spaceCode: string; fingerprint: string } | null = null
    try {
      info = (await this.host.createStorageSpace?.(this.storageId)) ?? null
    } catch {
      info = null
    }
    this.busy = false
    if (info) {
      this.reveal = false
      this.preview = null
      this.host.notify(t('storage.space.created'))
      this.onDone()
    } else {
      this.error = t('storage.invalidConfig')
    }
    this.render()
  }

  private async runPreview(): Promise<void> {
    if (this.busy) return
    const t = this.host.t
    this.error = ''
    this.preview = null
    const code = parseSpaceCodeInput(this.joinInput)
    if (!code) {
      this.error = t('storage.space.badCode')
      this.render()
      return
    }
    this.busy = true
    this.render()
    let result: StorageJoinPreview = { ok: false, code: 'raw-http-unavailable' }
    try {
      result = (await this.host.previewStorageJoin?.(this.storageId, code)) ?? result
    } catch {
      result = { ok: false, code: 'storage-error' }
    }
    this.busy = false
    if (result.ok) {
      this.preview = { ...result, spaceCode: result.spaceCode ?? code }
    } else {
      this.error = storageErrorText(t, result.code)
    }
    this.render()
  }

  private async join(): Promise<void> {
    if (this.busy || !this.preview?.ok) return
    const t = this.host.t
    this.error = ''
    this.busy = true
    this.render()
    let ok = false
    try {
      ok = (await this.host.joinStorageSpace?.(this.storageId, this.joinInput)) ?? false
    } catch {
      ok = false
    }
    this.busy = false
    if (ok) {
      this.preview = null
      this.reveal = false
      this.host.notify(t('storage.space.joined'))
      this.onDone()
    } else {
      this.error = t('storage.space.badCode')
    }
    this.render()
  }

  private async acceptRollback(deviceId: string): Promise<void> {
    if (this.busy) return
    const t = this.host.t
    this.busy = true
    this.render()
    let ok = false
    try {
      ok = (await this.host.acceptStorageRollback?.(this.storageId, deviceId)) ?? false
    } catch {
      ok = false
    }
    this.busy = false
    if (ok) this.host.notify(t('storage.space.rollbackAccepted'))
    this.render()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    el.createEl('h2', { text: t('storage.space.title'), cls: 'bz-sync-title' })
    el.createDiv({ text: t('storage.space.desc'), cls: 'bz-sync-muted bz-sync-note' })
    const cfg = this.current()
    if (!cfg) {
      el.createDiv({ text: t('storage.err.storageMissing'), cls: 'bz-sync-error' })
      const footer = el.createDiv('bz-sync-footer')
      makeButton(footer, t('storage.close'), () => this.close(), 'bz-sync-btn bz-sync-btn-primary')
      return
    }
    const status = this.host.engine.status().storages?.find((item) => item.storage.id === cfg.id)

    // 设备列表 + 被拒的回退
    if (status && status.devices.length > 0) {
      const box = makeCard(el, 'bz-sync-space-card')
      box.createDiv({ text: t('storage.space.devices'), cls: 'bz-sync-section-title' })
      for (const device of status.devices) {
        const row = box.createDiv('bz-sync-peer-main')
        const nameRow = row.createDiv({ cls: 'bz-sync-peer-name' })
        nameRow.createSpan({ text: device.deviceName || device.deviceId.slice(0, 8) })
        if (device.isSelf) nameRow.createSpan({ text: t('storage.space.deviceSelf'), cls: 'bz-sync-tag' })
        row.createDiv({
          text: `${device.platform === 'mobile' ? t('storage.space.platformMobile') : t('storage.space.platformDesktop')} · ${t('storage.space.deviceRev', { r: String(device.rev).padStart(8, '0') })}`,
          cls: 'bz-sync-mono bz-sync-muted',
        })
      }
    } else if (cfg.spaceCode) {
      el.createDiv({ text: t('storage.space.noDevices'), cls: 'bz-sync-muted bz-sync-note' })
    }
    for (const blocked of status?.blocked ?? []) {
      const card = makeCard(el, 'bz-sync-delete-card')
      card.createDiv({
        text: t('storage.space.rollback', {
          name: blocked.deviceName || blocked.deviceId.slice(0, 8),
          rev: String(blocked.rev),
          observed: String(blocked.observedRev),
        }),
        cls: 'bz-sync-error',
      })
      card.createDiv({ text: t('storage.space.acceptRollbackDesc'), cls: 'bz-sync-muted bz-sync-note' })
      const acceptBtn = makeButton(card, t('storage.space.acceptRollback'), () => void this.acceptRollback(blocked.deviceId), 'bz-sync-btn bz-sync-btn-ghost')
      acceptBtn.disabled = this.busy
    }

    if (cfg.spaceCode) {
      const card = makeCard(el, 'bz-sync-qr-card')
      card.createDiv({ text: t('storage.space.code'), cls: 'bz-sync-section-title' })
      const codeRow = card.createDiv('bz-sync-code-row bz-sync-space-code-row')
      codeRow.createDiv({
        text: this.reveal ? cfg.spaceCode : maskSpaceCode(cfg.spaceCode),
        cls: 'bz-sync-code bz-sync-space-code',
      })
      makeButton(codeRow, this.reveal ? t('storage.space.hide') : t('storage.space.show'), () => {
        this.reveal = !this.reveal
        this.render()
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
      card.createDiv({
        text: t('storage.space.fingerprint', { fp: spaceFingerprint(cfg.spaceCode) }),
        cls: 'bz-sync-mono bz-sync-muted',
      })
      const qrBox = card.createDiv('bz-sync-qr-box')
      qrBox.appendChild(qrElement(storageSpaceLink(cfg.spaceCode)))
      card.createDiv({ text: t('storage.space.qrHint'), cls: 'bz-sync-muted' })
      const actions = card.createDiv('bz-sync-actions')
      makeButton(actions, t('storage.space.copy'), () => {
        void navigator.clipboard?.writeText(cfg.spaceCode ?? '')
        this.host.notify(t('storage.space.copied'))
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
      makeButton(actions, t('storage.space.copyLink'), () => {
        void navigator.clipboard?.writeText(storageSpaceLink(cfg.spaceCode ?? ''))
        this.host.notify(t('storage.space.copied'))
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
    } else {
      const card = makeCard(el, 'bz-sync-space-card')
      card.createDiv({ text: t('storage.space.createDesc'), cls: 'bz-sync-muted bz-sync-note' })
      const createBtn = makeButton(card, this.busy ? t('storage.syncing') : t('storage.space.create'), () => void this.createSpace(), 'bz-sync-btn bz-sync-btn-primary')
      createBtn.disabled = this.busy
    }

    // 加入/更换空间：独立纵向卡片（不要用横向的 bz-sync-peer-setting，预览态会被挤成多列）
    const joinCard = makeCard(el, 'bz-sync-space-card')
    joinCard.createDiv({
      text: cfg.spaceCode ? t('storage.space.replace') : t('storage.space.join'),
      cls: 'bz-sync-section-title',
    })
    joinCard.createDiv({ text: t('storage.space.joinDesc'), cls: 'bz-sync-muted bz-sync-note' })
    if (this.preview?.ok) {
      // 预览后不再用长明文输入框撑布局：显示掩码码（与创建空间一致的掩码）与确认/更改按钮
      joinCard.createDiv({ text: t('storage.space.code'), cls: 'bz-sync-section-title' })
      joinCard.createDiv({ text: maskSpaceCode(this.joinInput), cls: 'bz-sync-code bz-sync-space-code' })
      joinCard.createDiv({
        text: t('storage.space.previewSummary', { devices: this.preview.devices ?? 0, files: this.preview.files ?? 0 }),
        cls: 'bz-sync-muted',
      })
      joinCard.createDiv({ text: t('storage.space.previewHint'), cls: 'bz-sync-muted bz-sync-note' })
      const joinActions = joinCard.createDiv('bz-sync-actions')
      const confirmBtn = makeButton(
        joinActions,
        this.busy ? t('storage.space.joining') : t('storage.space.confirmJoin'),
        () => void this.join(),
        'bz-sync-btn bz-sync-btn-primary',
      )
      confirmBtn.disabled = this.busy
      const changeBtn = makeButton(
        joinActions,
        t('storage.space.changeCode'),
        () => {
          this.preview = null
          this.error = ''
          this.render()
        },
        'bz-sync-btn bz-sync-btn-ghost',
      )
      changeBtn.disabled = this.busy
    } else {
      new Setting(joinCard)
        .setName(t('storage.space.code'))
        .addText((text) => {
          text.setValue(this.joinInput)
          text.inputEl.placeholder = t('storage.space.joinPlaceholder')
          text.inputEl.addClass('bz-sync-space-join-input')
          text.onChange((value) => {
            this.joinInput = value
          })
        })
      const joinActions = joinCard.createDiv('bz-sync-actions')
      const previewBtn = makeButton(
        joinActions,
        this.busy ? t('storage.space.previewing') : t('storage.space.preview'),
        () => void this.runPreview(),
        'bz-sync-btn bz-sync-btn-ghost',
      )
      previewBtn.disabled = this.busy
    }
    if (this.error) el.createDiv({ text: this.error, cls: 'bz-sync-error' })

    const footer = el.createDiv('bz-sync-footer')
    makeButton(footer, t('storage.close'), () => this.close(), 'bz-sync-btn bz-sync-btn-primary')
  }
}
