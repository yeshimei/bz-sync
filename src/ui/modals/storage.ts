/* ============================================================
 * bz sync · 直连存储弹窗（接入新壳 BzsModal 体系）
 *
 * StorageEditModal：WebDAV / S3 配置编辑、密钥遮罩切换、测试连接（成功/失败态）、保存。
 * StorageSpaceModal：空间码掩码与二维码、创建空间、加入预览（竖向卡片）与确认加入、回退处理。
 *
 * 配置与密钥只经 host.saveStorage 写入插件 data.json（configDir 内，不参与库内同步）；
 * 本地空间状态由 StorageStateStore 写入插件 storages.json，同样不在同步范围。
 * ============================================================ */
import type { StorageConfig } from '../../core/types'
import { normalizeStorages } from '../../core/settings'
import { qrElement } from '../../platform/qr-code'
import {
  accessLinkForConfig,
  accessPreviewKey,
  generateAccessPin,
  isValidAccessPin,
  parseStorageInput,
} from '../../platform/storage-access'
import type { StorageAccessPreview, StorageJoinPreview, SyncHost } from '../host'
import {
  button,
  card,
  field,
  h,
  secretField,
  settingRow,
  stack,
  switchControl,
} from '../kit'
import { BzsModal } from '../kit/modal'
import { vSeg, vSelect } from '../v2-widgets'
import {
  isInsecureHttpEndpoint,
  spaceFingerprint,
  storageEditCopy,
  storageEndpointLabel,
  storageErrorText,
} from '../storage-ui'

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
  /** 该存储的单文件上限（MB，1–64） */
  maxFileMB: number
  /** 该存储的容量预算草稿（GB，空 = 不设限） */
  quotaGB: string
}

export class StorageEditModal extends BzsModal {
  private readonly host: SyncHost
  private readonly existing: StorageConfig | null
  private readonly onDone: () => void
  private draft: StorageDraft
  private saving = false
  private testing = false
  private error = ''
  private notice = ''

  constructor(
    host: SyncHost,
    existing: StorageConfig | null,
    onDone: () => void,
    initialKind?: 'webdav' | 's3',
  ) {
    super(host.app, {
      heading: host.t(storageEditCopy(initialKind ?? (existing?.kind === 's3' ? 's3' : 'webdav'), existing !== null).title),
      size: 'md',
      fullMobile: true,
      className: 'bz-sync-v2-modal bz-sync-v2-form-modal bz-sync-storage-modal',
    })
    this.host = host
    this.existing = existing
    this.onDone = onDone
    this.draft = {
      kind: initialKind ?? (existing?.kind === 's3' ? 's3' : 'webdav'),
      name: existing?.name ?? '',
      endpoint: existing?.endpoint ?? '',
      username: existing?.username ?? '',
      // 回填已保存密钥：默认以圆点遮掩，点「显示」看明文；不回填会让用户以为密码丢了又重填
      password: existing?.password ?? '',
      bucket: existing?.bucket ?? '',
      region: existing?.region ?? 'us-east-1',
      urlStyle: existing?.urlStyle === 'virtual' ? 'virtual' : 'path',
      accessKeyId: existing?.accessKeyId ?? '',
      secretAccessKey: existing?.secretAccessKey ?? '',
      sessionToken: existing?.sessionToken ?? '',
      prefix: existing?.prefix ?? '',
      autoSync: existing?.autoSync !== false,
      allowInsecureHttp: existing?.allowInsecureHttp === true,
      maxFileMB: Math.min(64, Math.max(1, Math.floor(existing?.maxFileMB ?? 64))),
      quotaGB:
        typeof existing?.quotaMB === 'number' && Number.isFinite(existing.quotaMB) && existing.quotaMB > 0
          ? String(Math.round((existing.quotaMB / 1024) * 100) / 100)
          : '',
    }
    this.refreshHeading()
  }

  private refreshHeading(): void {
    if (!this.headingEl) return
    const copy = storageEditCopy(this.draft.kind, this.existing !== null)
    this.headingEl.textContent = this.host.t(copy.title)
  }

  private rerender(): void {
    if (!this.bodyEl || !this.footerEl) return
    this.bodyEl.replaceChildren()
    this.footerEl.replaceChildren()
    this.fillBody()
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
      maxFileMB: this.draft.maxFileMB,
    }
    const quotaGB = this.draft.quotaGB.trim().replace(',', '.')
    if (quotaGB !== '' && Number.isFinite(Number(quotaGB)) && Number(quotaGB) > 0) {
      raw.quotaMB = Math.max(1, Math.round(Number(quotaGB) * 1024))
    } else {
      delete raw.quotaMB
    }
    if (this.draft.kind === 'webdav') {
      raw.username = this.draft.username
      raw.password = this.draft.password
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
    this.notice = ''
    const cfg = this.draftConfig()
    if (!cfg) {
      this.rerender()
      return
    }
    this.testing = true
    this.rerender()
    let result: { ok: boolean; code?: string } = { ok: false, code: 'raw-http-unavailable' }
    try {
      result = (await this.host.testStorageConfig?.(cfg)) ?? result
    } catch {
      result = { ok: false, code: 'storage-error' }
    }
    this.testing = false
    if (result.ok) this.notice = t('storage.testOk')
    else this.error = t('storage.testFailed', { e: storageErrorText(t, result.code) })
    this.rerender()
  }

  private async save(): Promise<void> {
    if (this.saving || this.testing) return
    const t = this.host.t
    this.error = ''
    const hadSpace = Boolean(this.existing?.spaceCode)
    const cfg = this.draftConfig()
    if (!cfg) {
      this.rerender()
      return
    }
    this.saving = true
    this.rerender()
    let saved: StorageConfig | null = null
    try {
      saved = (await this.host.saveStorage?.(cfg)) ?? null
    } catch {
      saved = null
    }
    this.saving = false
    if (!saved) {
      this.error = t('storage.invalidConfig')
      this.rerender()
      return
    }
    this.host.notify(t('storage.saved'))
    this.close()
    this.onDone()
    // 首次保存（或之前还没有空间密钥）→ 自动生成接入码并直接亮出二维码，省掉「创建空间」这一步
    if (!hadSpace && saved.spaceCode) {
      new StorageSpaceModal(this.host, saved.id, this.onDone).open()
    }
  }

  protected override fillBody(): void {
    const t = this.host.t
    const copy = storageEditCopy(this.draft.kind, this.existing !== null)
    this.setFooter([
      button('ghost', {
        label: t('storage.cancel'),
        onClick: () => this.close(),
      }),
      button('ink', {
        label: this.testing ? t('storage.testing') : t('storage.test'),
        disabled: this.testing || this.saving,
        onClick: () => void this.runTest(),
      }),
      button('primary', {
        label: this.saving ? t('storage.syncing') : t('storage.save'),
        disabled: this.saving || this.testing,
        onClick: () => void this.save(),
      }),
    ])

    const kindSwitch = h('div', {
      cls: 'bz-sync-storage-kind-tabs',
      children: [
        vSeg(
          [
            { id: 'webdav', label: t('storage.kindWebdav'), active: this.draft.kind === 'webdav' },
            { id: 's3', label: t('storage.kindS3'), active: this.draft.kind === 's3' },
          ],
          (id) => {
            const nextKind: 'webdav' | 's3' = id === 's3' ? 's3' : 'webdav'
            if (nextKind !== this.draft.kind) {
              this.draft.kind = nextKind
              this.error = ''
              this.notice = ''
              this.refreshHeading()
              this.rerender()
            }
          },
        ),
      ],
    })

    const textField = (
      label: string,
      value: string,
      onChange: (next: string) => void,
      placeholder = '',
      mono = true,
    ): HTMLElement =>
      field({ label, value, placeholder, mono, onChange }).root

    const rows: Array<HTMLElement> = [
      kindSwitch,
      h('div', { cls: 'bz-sync-row-meta', text: t(copy.desc) }),
      textField(t('storage.field.name'), this.draft.name, (v) => (this.draft.name = v), t(copy.namePlaceholder), false),
      textField(t(copy.endpointLabel), this.draft.endpoint, (v) => (this.draft.endpoint = v), t(copy.endpointPlaceholder)),
    ]

    if (this.draft.kind === 'webdav') {
      rows.push(
        textField(t('storage.field.username'), this.draft.username, (v) => (this.draft.username = v)),
        secretField({
          showLabel: this.host.t('storage.space.show'),
          hideLabel: this.host.t('storage.space.hide'),
          label: t('storage.field.password'),
          desc: t('storage.field.passwordDesc'),
          value: this.draft.password,
          onChange: (v) => (this.draft.password = v),
        }).root,
      )
    } else {
      rows.push(
        textField(t('storage.field.bucket'), this.draft.bucket, (v) => (this.draft.bucket = v)),
        textField(t('storage.field.region'), this.draft.region, (v) => (this.draft.region = v)),
        settingRow({
          cls: 'bz-sync-urlstyle-row',
          title: t('storage.field.urlStyle'),
          desc: t('storage.field.urlStyleDesc'),
          control: h('div', { cls: 'bz-sync-storage-kind-row' }, [
            button(this.draft.urlStyle === 'path' ? 'primary' : 'plain', {
              label: t('storage.field.urlStylePath'),
              onClick: () => {
                this.draft.urlStyle = 'path'
                this.rerender()
              },
            }),
            button(this.draft.urlStyle === 'virtual' ? 'primary' : 'plain', {
              label: t('storage.field.urlStyleVirtual'),
              onClick: () => {
                this.draft.urlStyle = 'virtual'
                this.rerender()
              },
            }),
          ]),
        }),
        textField(t('storage.field.accessKeyId'), this.draft.accessKeyId, (v) => (this.draft.accessKeyId = v)),
        secretField({
          showLabel: this.host.t('storage.space.show'),
          hideLabel: this.host.t('storage.space.hide'),
          label: t('storage.field.secretAccessKey'),
          value: this.draft.secretAccessKey,
          onChange: (v) => (this.draft.secretAccessKey = v),
        }).root,
        secretField({
          showLabel: this.host.t('storage.space.show'),
          hideLabel: this.host.t('storage.space.hide'),
          label: t('storage.field.sessionToken'),
          desc: t('storage.field.sessionTokenDesc'),
          value: this.draft.sessionToken,
          onChange: (v) => (this.draft.sessionToken = v),
        }).root,
      )
    }

    rows.push(
      textField(t(copy.prefixLabel), this.draft.prefix, (v) => (this.draft.prefix = v)),
      settingRow({
        title: t('storage.field.maxFile'),
        desc: t('storage.field.maxFileDesc'),
        control: vSelect({
          value: String(this.draft.maxFileMB),
          options: (() => {
            const base = [5, 10, 20, 50, 64]
            const cur = Math.min(64, Math.max(1, Math.floor(this.draft.maxFileMB || 64)))
            const list = base.includes(cur) ? base : [...base, cur].sort((a, b) => a - b)
            return list.map((n) => ({ value: String(n), label: `${n} MB` }))
          })(),
          onChange: (v) => {
            this.draft.maxFileMB = Math.min(64, Math.max(1, Math.floor(Number(v) || 64)))
            this.rerender()
          },
        }),
      }),
      field({
        label: t('storage.field.quotaGB'),
        value: this.draft.quotaGB,
        placeholder: t('storage.field.quotaGBPlaceholder'),
        mono: true,
        onChange: (v) => (this.draft.quotaGB = v),
      }).root,
      h('div', { cls: 'bz-sync-row-meta', text: t('storage.field.quotaGBDesc') }),
      settingRow({
        title: t('storage.field.autoSync'),
        desc: t('storage.field.autoSyncDesc'),
        control: switchControl({
          checked: this.draft.autoSync,
          onChange: (next) => {
            this.draft.autoSync = next
            this.rerender()
          },
        }),
      }),
      settingRow({
        title: t('storage.field.allowInsecureHttp'),
        desc: t(copy.insecureDesc),
        control: switchControl({
          checked: this.draft.allowInsecureHttp,
          onChange: (next) => {
            this.draft.allowInsecureHttp = next
            this.rerender()
          },
        }),
      }),
    )

    if (isInsecureHttpEndpoint(this.draft.endpoint.trim())) {
      rows.push(h('div', { cls: 'bz-sync-error-text', text: t(copy.insecureWarn) }))
    }
    if (this.notice) rows.push(h('div', { cls: 'bz-sync-storage-ok', text: `✓ ${this.notice}` }))
    if (this.error) rows.push(h('div', { cls: 'bz-sync-error-text', text: this.error }))
    rows.push(h('div', { cls: 'bz-sync-row-meta', text: t('storage.localOnlyHint') }))
    this.bodyEl.append(stack(rows, 'bz-sync-storage-form'))
  }
}

/** 接入确认卡：将连接哪个网盘 / 空间指纹 / 已有设备与文件数（不含凭据） */
function accessPreviewCard(host: SyncHost, preview: StorageAccessPreview): HTMLElement {
  const t = host.t
  const kind = preview.kind === 's3' ? t('storage.kindS3') : t('storage.kindWebdav')
  const hostLabel = storageEndpointLabel({
    kind: preview.kind === 's3' ? 's3' : 'webdav',
    endpoint: preview.endpoint ?? '',
    bucket: preview.bucket,
  })
  return card({
    children: [
      h('div', { cls: 'bz-sync-card-title', text: t('storage.space.accessPreviewTitle') }),
      h('div', { cls: 'bz-sync-storage-preview', text: t('storage.space.accessPreview', { kind, host: hostLabel }) }),
      h('div', {
        cls: 'bz-sync-row-meta',
        text: t('storage.space.accessPreviewSummary', {
          fp: spaceFingerprint(preview.spaceCode ?? ''),
          devices: String(preview.devices ?? 0),
          files: String(preview.files ?? 0),
        }),
      }),
      h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.accessPreviewHint') }),
    ],
  })
}

/** 接入与成员配对：展示接入二维码（含网盘配置 + 空间码，口令加密）、设备与回退状态；加入其他设备的空间 */
export class StorageSpaceModal extends BzsModal {
  private readonly host: SyncHost
  private readonly storageId: string
  private readonly onDone: () => void
  private joinInput: string
  private joinPin = ''
  private preview: StorageJoinPreview | null = null
  private previewRaw = ''
  private accessPreview: StorageAccessPreview | null = null
  private accessPreviewMatch = ''
  private pin = ''
  private accessLink = ''
  private activeSpaceCode = ''
  private linkBuilding = false
  private linkError = false
  private linkSeq = 0
  private busy = false
  private error = ''

  constructor(host: SyncHost, storageId: string, onDone: () => void, prefill = '') {
    super(host.app, { heading: host.t('storage.space.title'), size: 'md', fullMobile: true, className: 'bz-sync-v2-modal bz-sync-v2-form-modal bz-sync-space-modal' })
    this.host = host
    this.storageId = storageId
    this.onDone = onDone
    this.joinInput = prefill
  }

  override onOpen(): void {
    super.onOpen()
    this.setHeading(this.host.t('storage.space.title'))
    void this.prepareLink()
  }

  private rerender(): void {
    if (!this.bodyEl || !this.footerEl) return
    this.bodyEl.replaceChildren()
    this.footerEl.replaceChildren()
    this.fillBody()
  }

  private current(): StorageConfig | undefined {
    return (this.host.settings.storages ?? []).find((item) => item.id === this.storageId)
  }

  /** 生成接入链接：优先用已有空间码；旧数据没有空间码时自动补生成（不再有手动「创建空间」） */
  private async prepareLink(): Promise<void> {
    const cfg = this.current()
    if (!cfg) return
    const seq = ++this.linkSeq
    this.linkBuilding = true
    this.linkError = false
    if (this.bodyEl) this.rerender()
    let spaceCode = cfg.spaceCode ?? ''
    if (!spaceCode && this.host.createStorageSpace) {
      const info = await this.host.createStorageSpace(cfg.id)
      spaceCode = info?.spaceCode ?? ''
    }
    if (seq !== this.linkSeq) return
    if (!spaceCode) {
      this.linkBuilding = false
      this.linkError = true
      this.rerender()
      return
    }
    const pin = generateAccessPin()
    try {
      const link = await accessLinkForConfig({ ...cfg, spaceCode }, pin)
      if (seq !== this.linkSeq) return
      this.activeSpaceCode = spaceCode
      this.pin = pin
      this.accessLink = link
    } catch {
      if (seq !== this.linkSeq) return
      this.accessLink = ''
      this.linkError = true
    }
    this.linkBuilding = false
    this.rerender()
  }

  private accessPreviewReady(): boolean {
    const parsed = parseStorageInput(this.joinInput)
    if (parsed?.kind !== 'access' || !this.accessPreview?.ok) return false
    return this.accessPreviewMatch === accessPreviewKey(parsed.token, this.joinPin)
  }

  private legacyPreviewReady(): boolean {
    const parsed = parseStorageInput(this.joinInput)
    return parsed?.kind === 'space' && this.preview?.ok === true && this.previewRaw === this.joinInput.trim()
  }

  private async runPreview(): Promise<void> {
    if (this.busy) return
    const t = this.host.t
    this.error = ''
    const parsed = parseStorageInput(this.joinInput)
    if (!parsed) {
      this.error = t('storage.space.badCode')
      this.rerender()
      return
    }
    if (parsed.kind === 'access') {
      if (!isValidAccessPin(this.joinPin)) {
        this.error = t('storage.space.needPin')
        this.rerender()
        return
      }
      this.busy = true
      this.rerender()
      const result = (await this.host.previewStorageAccess?.(parsed.token, this.joinPin)) ?? { ok: false, code: 'raw-http-unavailable' }
      this.busy = false
      if (result.ok) {
        this.accessPreview = result
        this.accessPreviewMatch = accessPreviewKey(parsed.token, this.joinPin)
        this.preview = null
      } else {
        this.accessPreview = null
        this.error = storageErrorText(t, result.code)
      }
      this.rerender()
      return
    }
    this.busy = true
    this.rerender()
    const result = (await this.host.previewStorageJoin?.(this.storageId, parsed.spaceCode)) ?? { ok: false, code: 'raw-http-unavailable' }
    this.busy = false
    if (result.ok) {
      this.preview = { ...result, spaceCode: result.spaceCode ?? parsed.spaceCode }
      this.previewRaw = this.joinInput.trim()
      this.accessPreview = null
    } else {
      this.error = storageErrorText(t, result.code)
    }
    this.rerender()
  }

  private async confirmJoin(): Promise<void> {
    if (this.busy) return
    const t = this.host.t
    const parsed = parseStorageInput(this.joinInput)
    if (!parsed) {
      this.error = t('storage.space.badCode')
      this.rerender()
      return
    }
    if (parsed.kind === 'access' && !isValidAccessPin(this.joinPin)) {
      this.error = t('storage.space.needPin')
      this.rerender()
      return
    }
    this.busy = true
    this.error = ''
    this.rerender()
    if (parsed.kind === 'access') {
      const res = (await this.host.joinStorageAccess?.(parsed.token, this.joinPin)) ?? { ok: false, code: 'raw-http-unavailable' }
      this.busy = false
      if (res.ok) {
        this.host.notify(t('storage.space.accessJoined'))
        this.preview = null
        this.accessPreview = null
        this.onDone()
        this.close()
        return
      }
      this.error = storageErrorText(t, res.code)
      this.rerender()
      return
    }
    const ok = (await this.host.joinStorageSpace?.(this.storageId, parsed.spaceCode)) ?? false
    this.busy = false
    if (ok) {
      this.preview = null
      this.onDone()
      this.close()
    } else {
      this.error = t('storage.space.badCode')
      this.rerender()
    }
  }

  protected override fillBody(): void {
    const t = this.host.t
    this.setFooter([
      button('primary', { label: t('storage.close'), onClick: () => this.close() }),
    ])
    const cfg = this.current()
    if (!cfg) {
      this.bodyEl.append(h('div', { cls: 'bz-sync-error-text', text: t('storage.err.storageMissing') }))
      return
    }
    const status = this.host.engine.status().storages?.find((item) => item.storage.id === cfg.id)
    const nodes: HTMLElement[] = [h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.desc') })]

    // 1. 接入二维码（含网盘配置 + 空间码，口令加密）
    const accessChildren: HTMLElement[] = [
      h('div', { cls: 'bz-sync-card-title', text: t('storage.space.accessTitle') }),
      h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.accessDesc') }),
    ]
    if (this.accessLink) {
      const qrBox = h('div', { cls: 'bz-sync-storage-qr' })
      qrBox.append(qrElement(this.accessLink, 224))
      accessChildren.push(qrBox)
      accessChildren.push(h('div', { cls: 'bz-sync-storage-code', text: `${t('storage.space.pinLabel')} ${this.pin}` }))
      accessChildren.push(h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.pinHint') }))
      accessChildren.push(h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.qrHint') }))
      accessChildren.push(
        h('div', {
          cls: 'bz-sync-row-meta',
          text: t('storage.space.fingerprint', { fp: spaceFingerprint(this.activeSpaceCode || cfg.spaceCode || '') }),
        }),
      )
      accessChildren.push(
        h('div', { cls: 'bz-sync-settings-actions' }, [
          button('plain', {
            label: t('storage.space.copyLink'),
            onClick: () => {
              void navigator.clipboard?.writeText(this.accessLink)
              this.host.notify(t('storage.space.copied'))
            },
          }),
          button('plain', {
            label: t('storage.space.copyPin'),
            onClick: () => {
              void navigator.clipboard?.writeText(this.pin)
              this.host.notify(t('storage.space.copied'))
            },
          }),
          button('plain', {
            label: t('storage.space.refreshPin'),
            disabled: this.linkBuilding,
            onClick: () => {
              this.accessLink = ''
              void this.prepareLink()
            },
          }),
        ]),
      )
      accessChildren.push(h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.securityNote') }))
    } else if (this.linkError) {
      accessChildren.push(h('div', { cls: 'bz-sync-error-text', text: t('storage.space.linkFailed') }))
    } else {
      accessChildren.push(h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.linkBuilding') }))
    }
    nodes.push(card({ children: accessChildren }))

    // 2. 空间内设备
    if (status && status.devices.length > 0) {
      nodes.push(
        card({
          children: [
            h('div', { cls: 'bz-sync-card-title', text: t('storage.space.devices') }),
            ...status.devices.map((device) =>
              h('div', {
                cls: 'bz-sync-storage-device-line',
                text: `${device.deviceName || device.deviceId.slice(0, 8)}${device.isSelf ? ` (${t('storage.space.deviceSelf')})` : ''} · rev ${device.rev}`,
              }),
            ),
          ],
        }),
      )
    }

    // 3. 回滚阻断
    for (const blocked of status?.blocked ?? []) {
      nodes.push(
        card({
          cls: 'bz-sync-storage-blocked',
          children: [
            h('div', {
              cls: 'bz-sync-error-text',
              text: t('storage.space.rollback', {
                name: blocked.deviceName || blocked.deviceId.slice(0, 8),
                rev: String(blocked.rev),
                observed: String(blocked.observedRev),
              }),
            }),
            h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.acceptRollbackDesc') }),
            button('ink', {
              label: t('storage.space.acceptRollback'),
              disabled: this.busy,
              onClick: () => {
                void this.host.acceptStorageRollback?.(this.storageId, blocked.deviceId).then((ok) => {
                  if (ok) this.host.notify(t('storage.space.rollbackAccepted'))
                  this.rerender()
                })
              },
            }),
          ],
        }),
      )
    }

    // 4. 加入其他设备的空间：接入链接（含网盘配置，需口令）或旧空间码
    const joinBody: HTMLElement[] = [
      h('div', { cls: 'bz-sync-card-title', text: t('storage.space.join') }),
      h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.joinDesc') }),
      field({
        label: t('storage.space.joinInputLabel'),
        value: this.joinInput,
        mono: true,
        placeholder: t('storage.space.joinPlaceholder'),
        onChange: (v) => {
          this.joinInput = v
          this.preview = null
          this.accessPreview = null
          this.error = ''
        },
      }).root,
      field({
        label: t('storage.space.pinFieldLabel'),
        value: this.joinPin,
        mono: true,
        placeholder: t('storage.space.pinPlaceholder'),
        attr: { inputmode: 'numeric', maxlength: '6', autocomplete: 'off' },
        onChange: (v) => {
          this.joinPin = v.replace(/\D/g, '').slice(0, 6)
          this.accessPreview = null
          this.error = ''
        },
      }).root,
    ]
    if (this.accessPreviewReady() && this.accessPreview) {
      joinBody.push(accessPreviewCard(this.host, this.accessPreview))
      joinBody.push(
        h('div', { cls: 'bz-sync-settings-actions' }, [
          button('primary', {
            label: this.busy ? t('storage.space.joining') : t('storage.space.confirmJoin'),
            disabled: this.busy,
            onClick: () => void this.confirmJoin(),
          }),
          button('ghost', {
            label: t('storage.space.changeCode'),
            disabled: this.busy,
            onClick: () => {
              this.accessPreview = null
              this.rerender()
            },
          }),
        ]),
      )
    } else if (this.legacyPreviewReady() && this.preview) {
      joinBody.push(
        h('div', {
          cls: 'bz-sync-storage-preview',
          text: t('storage.space.previewSummary', { devices: this.preview.devices ?? 0, files: this.preview.files ?? 0 }),
        }),
        h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.previewHint') }),
        h('div', { cls: 'bz-sync-settings-actions' }, [
          button('primary', {
            label: this.busy ? t('storage.space.joining') : t('storage.space.confirmJoin'),
            disabled: this.busy,
            onClick: () => void this.confirmJoin(),
          }),
          button('ghost', {
            label: t('storage.space.changeCode'),
            disabled: this.busy,
            onClick: () => {
              this.preview = null
              this.rerender()
            },
          }),
        ]),
      )
    } else {
      joinBody.push(
        button('ink', {
          label: this.busy ? t('storage.space.previewing') : t('storage.space.preview'),
          disabled: this.busy,
          onClick: () => void this.runPreview(),
        }),
      )
    }
    nodes.push(card({ children: joinBody }))

    if (this.error) nodes.push(h('div', { cls: 'bz-sync-error-text', text: this.error }))
    this.bodyEl.append(stack(nodes, 'bz-sync-storage-form'))
  }
}

/** 收到接入链接（obsidian://bz-sync-space?v=2&a=…）时的确认弹窗：输口令 → 预览将连接的网盘 → 确认加入 */
export class StorageJoinAccessModal extends BzsModal {
  private readonly host: SyncHost
  private readonly token: string
  private readonly onDone?: () => void
  private pin: string
  private preview: StorageAccessPreview | null = null
  private previewMatch = ''
  private busy = false
  private error = ''

  constructor(host: SyncHost, token: string, prefillPin = '', onDone?: () => void) {
    super(host.app, {
      heading: host.t('storage.access.title'),
      size: 'md',
      fullMobile: true,
      className: 'bz-sync-v2-modal bz-sync-v2-form-modal bz-sync-space-modal bz-sync-join-access-modal',
    })
    this.host = host
    this.token = token
    this.pin = prefillPin
    this.onDone = onDone
  }

  private rerender(): void {
    if (!this.bodyEl || !this.footerEl) return
    this.bodyEl.replaceChildren()
    this.footerEl.replaceChildren()
    this.fillBody()
  }

  private previewReady(): boolean {
    return Boolean(this.preview?.ok && this.previewMatch === accessPreviewKey(this.token, this.pin))
  }

  private async runPreview(): Promise<void> {
    if (this.busy) return
    const t = this.host.t
    this.error = ''
    if (!isValidAccessPin(this.pin)) {
      this.error = t('storage.space.needPin')
      this.rerender()
      return
    }
    this.busy = true
    this.rerender()
    const result = (await this.host.previewStorageAccess?.(this.token, this.pin)) ?? { ok: false, code: 'raw-http-unavailable' }
    this.busy = false
    if (result.ok) {
      this.preview = result
      this.previewMatch = accessPreviewKey(this.token, this.pin)
    } else {
      this.preview = null
      this.error = storageErrorText(t, result.code)
    }
    this.rerender()
  }

  private async confirmJoin(): Promise<void> {
    if (this.busy) return
    const t = this.host.t
    if (!isValidAccessPin(this.pin)) {
      this.error = t('storage.space.needPin')
      this.rerender()
      return
    }
    this.busy = true
    this.error = ''
    this.rerender()
    const res = (await this.host.joinStorageAccess?.(this.token, this.pin)) ?? { ok: false, code: 'raw-http-unavailable' }
    this.busy = false
    if (res.ok) {
      this.host.notify(t('storage.space.accessJoined'))
      this.onDone?.()
      this.close()
      return
    }
    this.error = storageErrorText(t, res.code)
    this.rerender()
  }

  protected override fillBody(): void {
    const t = this.host.t
    const ready = this.previewReady()
    this.setFooter([
      button('ghost', { label: t('storage.close'), onClick: () => this.close() }),
      button(ready ? 'primary' : 'ink', {
        label: this.busy
          ? ready
            ? t('storage.space.joining')
            : t('storage.space.previewing')
          : ready
            ? t('storage.space.confirmJoin')
            : t('storage.access.previewBtn'),
        disabled: this.busy,
        onClick: () => void (ready ? this.confirmJoin() : this.runPreview()),
      }),
    ])
    const nodes: HTMLElement[] = [
      h('div', { cls: 'bz-sync-row-meta', text: t('storage.access.desc') }),
      field({
        label: t('storage.space.pinLabel'),
        value: this.pin,
        mono: true,
        placeholder: t('storage.space.pinPlaceholder'),
        attr: { inputmode: 'numeric', maxlength: '6', autocomplete: 'off' },
        onChange: (v) => {
          this.pin = v.replace(/\D/g, '').slice(0, 6)
          this.preview = null
          this.error = ''
        },
        onEnter: () => void (this.previewReady() ? this.confirmJoin() : this.runPreview()),
      }).root,
      h('div', { cls: 'bz-sync-row-meta', text: t('storage.space.pinHint') }),
    ]
    if (ready && this.preview) nodes.push(accessPreviewCard(this.host, this.preview))
    if (this.error) nodes.push(h('div', { cls: 'bz-sync-error-text', text: this.error }))
    nodes.push(h('div', { cls: 'bz-sync-row-meta', text: t('storage.localOnlyHint') }))
    this.bodyEl.append(stack(nodes, 'bz-sync-storage-form'))
  }
}
export function storageSummaryLabel(cfg: StorageConfig): string {
  return storageEndpointLabel(cfg)
}
