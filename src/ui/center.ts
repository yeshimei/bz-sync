/** 同步中心与「添加设备」：日常入口都在这两个弹层里。 */
import { Modal, Setting } from 'obsidian'

import { helloPeer, pairWithPeer, SyncHttpError } from '../platform/client'
import { pairWithPeerWs } from '../platform/ws-client'
import { classifyFailure, normalizeAddress, peerConnectionState, type Diagnosis } from '../core/diagnosis'
import type { DeletionBatch, PeerConfig } from '../core/types'
import { isPrivateLanIPv4, hostOfAddress } from '../platform/lan-address'
import { LanPairModal } from './lan-pair'
import {
  diagnosisText,
  deleteBatchNoticeKey,
  dot,
  formatLanAddress,
  formatDateTime,
  formatRelative,
  makeButton,
  syncErrorReason,
  makeCard,
  peerFailureLines,
  peerStateText,
  platformLabel,
} from './common'
import type { SyncHost } from './host'
import { storageErrorText, storageHostLabel } from './storage-ui'

export class SyncCenterModal extends Modal {
  private host: SyncHost
  private timer: number | null = null
  private testing = new Set<string>()
  private results = new Map<string, Diagnosis>()
  private deleteBatchBusy = false

  constructor(host: SyncHost) {
    super(host.app)
    this.host = host
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
    this.timer = window.setInterval(() => this.render(), 1500)
  }

  override onClose(): void {
    if (this.timer) window.clearInterval(this.timer)
    this.timer = null
    this.deleteBatchBusy = false
    this.contentEl.empty()
  }

  /** 删除批次操作：期间禁用/loading 所有批次按钮；!ok 区分批次仍在（可重试）与已失效并刷新（R3/R9/Q4）。 */
  private async runDeleteBatchAction(batch: DeletionBatch, kind: 'keep' | 'confirm'): Promise<void> {
    if (this.deleteBatchBusy) return
    this.deleteBatchBusy = true
    this.render()
    try {
      const ok = kind === 'keep'
        ? await this.host.engine.keepDeletionBatch(batch.id)
        : await this.host.engine.confirmDeletionBatch(batch.id)
      if (!ok) {
        const stillPending = this.host.engine.listDeletionBatches().some((item) => item.id === batch.id)
        this.host.notify(this.host.t(deleteBatchNoticeKey(stillPending)), 5000)
      }
      this.deleteBatchBusy = false
      this.render()
      if (!ok) return
      if (batch.direction === 'remote') {
        if (this.host.settings.peers.some((peer) => peer.id === batch.peerId)) void this.host.syncPeer(batch.peerId)
      } else {
        void this.host.syncAll()
      }
    } catch (error) {
      this.deleteBatchBusy = false
      this.host.notify(this.host.t('center.deleteBatch.failed', { e: error instanceof Error ? error.message : String(error) }), 7000)
      this.render()
    }
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    el.createEl('h2', { text: t('center.title'), cls: 'bz-sync-title' })

    const status = this.host.engine.status()
    const device = makeCard(el, 'bz-sync-device-card')
    const head = device.createDiv('bz-sync-device-head')
    head.createSpan({ text: this.host.settings.deviceName, cls: 'bz-sync-device-name' })
    const state = head.createSpan({ cls: 'bz-sync-pill' })
    dot(state, this.host.server ? 'on' : 'off')
    state.createSpan({
      text: this.host.server ? t('center.serverOn') : t('center.serverOff'),
    })
    const meta = device.createDiv('bz-sync-muted')
    if (this.host.server) {
      const port = this.host.server.port
      const usable = this.host.addressViews().filter((view) => view.usable)
      const addressText = usable.length > 0
        ? usable.map((view) => formatLanAddress(view, port)).join('  ')
        : t('settings.server.noAddresses')
      meta.setText(`${t('center.port', { p: port })} · ${addressText}`)
    } else if (this.host.isMobile) {
      meta.setText(t('settings.server.desktopOnly'))
    } else if (this.host.serverError) {
      meta.setText(t('settings.server.failed', { e: this.host.serverError }))
    }
    if (status.lastError) {
      const raw = status.lastError.trim()
      const busy = raw === 'busy' || raw === 'peer-busy'
      device.createDiv({
        text: busy ? syncErrorReason(t, raw) : t('center.error', { e: syncErrorReason(t, raw) }),
        cls: 'bz-sync-error',
      })
    }

    const peersBox = el.createDiv('bz-sync-section')
    peersBox.createDiv({ text: `${t('settings.peers.heading')} · ${t('center.peers', { n: this.host.settings.peers.length })}`, cls: 'bz-sync-section-title' })
    if (this.host.settings.peers.length === 0) {
      peersBox.createDiv({ text: t('settings.peers.empty'), cls: 'bz-sync-empty' })
    }
    for (const peer of this.host.settings.peers) {
      const row = makeCard(peersBox, 'bz-sync-peer-row')
      const left = row.createDiv('bz-sync-peer-main')
      const enginePeer = status.peers.find((p) => p.peer.id === peer.id)
      const syncing = Boolean(enginePeer?.syncing)
      const state = peerConnectionState(peer, syncing)
      const nameRow = left.createDiv('bz-sync-peer-name')
      dot(nameRow, state === 'failed' ? 'warn' : state === 'syncing' ? 'busy' : state === 'ok' ? 'on' : 'off')
      nameRow.createSpan({ text: peer.name })
      nameRow.createSpan({
        text: peerStateText(t, state),
        cls: state === 'failed' ? 'bz-sync-tag bz-sync-tag-warn' : 'bz-sync-tag',
      })
      if (peer.hasServer) nameRow.createSpan({ text: t('settings.peers.thisServer'), cls: 'bz-sync-tag' })
      if (peer.address) {
        left.createDiv({ text: peer.address, cls: 'bz-sync-muted bz-sync-mono' })
      }
      left.createDiv({
        text: peer.lastSuccessAt
          ? t('center.lastSuccess', { t: formatRelative(peer.lastSuccessAt, t) })
          : t('center.never'),
        cls: 'bz-sync-muted',
      })
      const shown = this.results.get(peer.id)
      const failureLines = peerFailureLines(peer, shown)
      // 本次测试结果在场时只显示本次结果，旧的持久化失败记录不在同一行并排重复
      if (failureLines.persisted) {
        left.createDiv({
          text: t('center.lastFailure', {
            e: diagnosisText(t, failureLines.persisted.code),
            t: formatRelative(failureLines.persisted.at, t),
          }),
          cls: 'bz-sync-error',
        })
      }
      if (enginePeer?.retry?.stopped) {
        left.createDiv({ text: t('center.retryStopped'), cls: 'bz-sync-error' })
      }
      if (shown && failureLines.current) {
        left.createDiv({
          text: shown.ok
            ? t('center.testOk', { name: shown.deviceName || peer.name, platform: platformLabel(t, shown.platform) })
            : t('center.testFailed', { e: diagnosisText(t, shown.code) }),
          cls: shown.ok ? 'bz-sync-ok' : 'bz-sync-error',
        })
      }
      const right = row.createDiv('bz-sync-peer-actions')
      const testing = this.testing.has(peer.id)
      if (peer.address) {
        const testBtn = makeButton(right, testing ? t('center.testing') : t('center.testConnection'), () => {
          if (this.testing.has(peer.id)) return
          this.testing.add(peer.id)
          this.results.delete(peer.id)
          this.render()
          void this.host
            .testPeer(peer.id)
            .then((result) => {
              this.results.set(peer.id, result)
            })
            .catch(() => {
              /* 宿主已提示失败，界面保留上次持久化结果 */
            })
            .finally(() => {
              this.testing.delete(peer.id)
              if (this.timer !== null) this.render()
            })
        }, 'bz-sync-btn bz-sync-btn-ghost')
        testBtn.disabled = testing
      }
      makeButton(right, t('center.editAddress'), () => new PeerAddressModal(this.host, peer).open(), 'bz-sync-btn bz-sync-btn-ghost')
      if (peer.hasServer) {
        const syncBtn = makeButton(right, syncing ? t('center.syncing') : t('center.syncNow'), () => {
          if (!syncing) void this.host.syncPeer(peer.id)
        }, 'bz-sync-btn bz-sync-btn-ghost')
        syncBtn.disabled = syncing
      } else if (!peer.address) {
        right.createSpan({ text: t('center.waitingPeer'), cls: 'bz-sync-muted' })
      }
    }

    // 直连存储：独立区块，不把合成 peer（st:*）混进 LAN 设备
    const storageStatuses = status.storages ?? []
    if (storageStatuses.length > 0) {
      const storageBox = makeCard(el, 'bz-sync-peer-setting')
      storageBox.createDiv({ text: t('center.storages.heading'), cls: 'bz-sync-section-title' })
      for (const item of storageStatuses) {
        const cfg = item.storage
        const row = storageBox.createDiv('bz-sync-peer-main')
        const nameRow = row.createDiv({ cls: 'bz-sync-peer-name' })
        nameRow.createSpan({ text: cfg.name })
        nameRow.createSpan({ text: t('center.storages.devices', { n: item.devices.length }), cls: 'bz-sync-tag' })
        row.createDiv({ text: storageHostLabel(cfg.endpoint), cls: 'bz-sync-mono bz-sync-muted' })
        for (const device of item.devices) {
          row.createDiv({
            text: `${device.deviceName || device.deviceId.slice(0, 8)} · ${platformLabel(t, device.platform)} · ${t('storage.space.deviceRev', { r: String(device.rev).padStart(8, '0') })}${device.isSelf ? ` · ${t('storage.space.deviceSelf')}` : ''}`,
            cls: 'bz-sync-muted',
          })
        }
        row.createDiv({
          text: cfg.lastSyncAt
            ? t('center.storages.lastSuccess', { t: formatRelative(cfg.lastSyncAt, t) })
            : t('storage.neverSynced'),
          cls: 'bz-sync-muted',
        })
        if (cfg.lastError) {
          row.createDiv({ text: t('storage.lastError', { e: storageErrorText(t, cfg.lastError) }), cls: 'bz-sync-error' })
        }
        for (const blocked of item.blocked ?? []) {
          row.createDiv({
            text: t('center.storages.blocked', {
              name: blocked.deviceName || blocked.deviceId.slice(0, 8),
              rev: String(blocked.rev),
              observed: String(blocked.observedRev),
            }),
            cls: 'bz-sync-error',
          })
          makeButton(row, t('center.storages.acceptRollback'), () => {
            void this.host.acceptStorageRollback?.(cfg.id, blocked.deviceId).then(() => this.render())
          }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
        }
        const syncBtn = makeButton(row, item.syncing ? t('storage.syncing') : t('center.storages.sync'), () => {
          if (!item.syncing) void this.host.syncStorage?.(cfg.id)
        }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
        syncBtn.disabled = item.syncing
      }
    }

    if (!this.host.isMobile) {
      const nearbyBox = el.createDiv('bz-sync-nearby')
      nearbyBox.createDiv({ text: t('settings.discovered.heading'), cls: 'bz-sync-section-title' })
      nearbyBox.createDiv({ text: t('lanPair.securityHint'), cls: 'bz-sync-muted bz-sync-note' })
      const pairedIds = new Set(this.host.settings.peers.map((peer) => peer.id))
      const nearby = this.host
        .discoveredPeers()
        .filter((peer) => !pairedIds.has(peer.deviceId) && isPrivateLanIPv4(hostOfAddress(peer.address)))
      if (nearby.length === 0) {
        nearbyBox.createDiv({ text: t('settings.discovered.empty'), cls: 'bz-sync-muted' })
      } else {
        for (const found of nearby) {
          const card = makeCard(nearbyBox, 'bz-sync-peer-row')
          const left = card.createDiv('bz-sync-peer-main')
          left.createDiv({ text: found.deviceName, cls: 'bz-sync-peer-name' })
          left.createDiv({ text: `${found.address} · ${platformLabel(t, found.platform)}`, cls: 'bz-sync-mono bz-sync-muted' })
          makeButton(card, t('settings.discovered.pair'), () => {
            new LanPairModal(this.host, found, () => this.render()).open()
          }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
        }
      }
    }

    for (const batch of this.host.engine.listDeletionBatches()) {
      const card = makeCard(el, 'bz-sync-delete-card')
      const title = batch.direction === 'remote'
        ? t('center.deleteBatch.remote', { name: batch.peerName, n: batch.count, p: batch.percent })
        : t('center.deleteBatch.local', { n: batch.count })
      card.createDiv({ text: title, cls: 'bz-sync-delete-title' })
      if (batch.direction === 'remote') {
        card.createDiv({
          text: `${t('center.deleteBatch.summary', { n: batch.count, p: batch.percent })} · ${formatDateTime(batch.createdAt)}`,
          cls: 'bz-sync-muted',
        })
      }
      const actions = card.createDiv('bz-sync-actions')
      const viewBtn = makeButton(actions, t('center.deleteBatch.view'), () => new DeletionBatchModal(this.host, batch).open(), 'bz-sync-btn bz-sync-btn-ghost')
      viewBtn.disabled = this.deleteBatchBusy
      if (batch.direction === 'remote') {
        const keepBtn = makeButton(actions, this.deleteBatchBusy ? t('center.deleteBatch.working') : t('center.deleteBatch.keepLocal'), () => void this.runDeleteBatchAction(batch, 'keep'), 'bz-sync-btn')
        const confirmBtn = makeButton(actions, this.deleteBatchBusy ? t('center.deleteBatch.working') : t('center.deleteBatch.confirm'), () => void this.runDeleteBatchAction(batch, 'confirm'), 'bz-sync-btn bz-sync-btn-primary')
        keepBtn.disabled = this.deleteBatchBusy
        confirmBtn.disabled = this.deleteBatchBusy
      } else {
        const keepBtn = makeButton(actions, this.deleteBatchBusy ? t('center.deleteBatch.working') : t('center.deleteBatch.keep'), () => void this.runDeleteBatchAction(batch, 'keep'), 'bz-sync-btn')
        const confirmBtn = makeButton(actions, this.deleteBatchBusy ? t('center.deleteBatch.working') : t('center.deleteBatch.deleteSync'), () => void this.runDeleteBatchAction(batch, 'confirm'), 'bz-sync-btn bz-sync-btn-primary')
        keepBtn.disabled = this.deleteBatchBusy
        confirmBtn.disabled = this.deleteBatchBusy
      }
    }

    const conflictCard = makeCard(el, 'bz-sync-conflict-summary')
    const left = conflictCard.createDiv()
    left.createDiv({ text: t('center.conflicts'), cls: 'bz-sync-section-title' })
    left.createDiv({
      text: status.conflicts > 0 ? t('conflicts.openCount', { n: status.conflicts }) : t('center.noConflicts'),
      cls: 'bz-sync-muted',
    })
    makeButton(conflictCard, t('conflicts.title'), () => {
      this.close()
      this.host.openConflicts()
    }, 'bz-sync-btn bz-sync-btn-ghost')

    const footer = el.createDiv('bz-sync-footer')
    makeButton(footer, t('center.syncAll'), () => void this.host.syncAll(), 'bz-sync-btn bz-sync-btn-primary')
    makeButton(footer, t('center.restoreCenter'), () => {
      this.close()
      this.host.openRestoreCenter()
    }, 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(footer, t('center.pair'), () => new PairModal(this.host).open(), 'bz-sync-btn')
    makeButton(footer, t('center.exportDiagnostics'), () => void this.host.exportDiagnostics(), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(footer, t('center.logs'), () => {
      this.close()
      this.host.openLogs()
    }, 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(footer, t('center.settings'), () => {
      this.close()
      this.host.openSettings()
    }, 'bz-sync-btn bz-sync-btn-ghost')
  }
}

/** 待确认删除清单：可滚动，长路径换行显示。 */
export class DeletionBatchModal extends Modal {
  private host: SyncHost
  private batch: DeletionBatch

  constructor(host: SyncHost, batch: DeletionBatch) {
    super(host.app)
    this.host = host
    this.batch = batch
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    const current = this.host.engine.listDeletionBatches().find((item) => item.id === this.batch.id)
    if (!current) {
      el.createEl('h2', { text: t('center.deleteBatch.gone'), cls: 'bz-sync-title' })
      const footer = el.createDiv('bz-sync-footer')
      makeButton(footer, t('center.deleteBatch.close'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
      return
    }
    this.batch = current
    const title = this.batch.direction === 'remote'
      ? t('center.deleteBatch.listTitleRemote', { name: this.batch.peerName })
      : t('center.deleteBatch.listTitleLocal')
    el.createEl('h2', { text: title, cls: 'bz-sync-title' })
    el.createDiv({
      text: `${t('center.deleteBatch.summary', { n: this.batch.count, p: this.batch.percent })} · ${formatDateTime(this.batch.createdAt)}`,
      cls: 'bz-sync-muted',
    })
    const list = el.createDiv('bz-sync-delete-list')
    for (const file of this.batch.files) {
      list.createDiv({ text: file.path, cls: 'bz-sync-delete-path' })
    }
    const footer = el.createDiv('bz-sync-footer')
    makeButton(footer, t('center.deleteBatch.close'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
  }
}

export class PairModal extends Modal {
  private host: SyncHost
  private address = ''
  private code = ''
  private statusEl: HTMLElement | null = null
  private busy = false
  private onPaired?: () => void

  constructor(host: SyncHost, initialAddress = '', onPaired?: () => void) {
    super(host.app)
    this.host = host
    this.address = initialAddress
    this.onPaired = onPaired
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
  }

  override onClose(): void {
    this.contentEl.empty()
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    el.createEl('h2', { text: t('pair.title'), cls: 'bz-sync-title' })

    if (this.host.server) {
      const box = makeCard(el, 'bz-sync-pair-server')
      box.createDiv({ text: t('pair.localTitle'), cls: 'bz-sync-section-title' })
      const info = this.host.ensurePairCode()
      const codeRow = box.createDiv('bz-sync-code-row')
      codeRow.createDiv({ text: info.code, cls: 'bz-sync-code' })
      makeButton(codeRow, t('settings.server.refresh'), () => {
        this.host.refreshPairCode()
        this.render()
      }, 'bz-sync-btn bz-sync-btn-ghost')
      makeButton(codeRow, t('pair.qrButton'), () => this.host.showPairQr(), 'bz-sync-btn bz-sync-btn-primary')
      const port = this.host.server?.port ?? this.host.settings.port
      const usable = this.host.addressViews().filter((view) => view.usable)
      box.createDiv({
        text: usable.length > 0
          ? usable.map((view) => formatLanAddress(view, port)).join('  ·  ')
          : t('settings.server.noAddresses'),
        cls: 'bz-sync-mono bz-sync-muted',
      })
      box.createDiv({ text: t('settings.server.codeDesc'), cls: 'bz-sync-muted' })
    } else {
      el.createDiv({ text: t('pair.serverOff'), cls: 'bz-sync-muted bz-sync-note' })
    }

    new Setting(el)
      .setName(t('pair.address'))
      .setDesc(t('pair.addressDesc'))
      .addText((text) => {
        text.setPlaceholder('192.168.1.5:8747')
        text.setValue(this.address)
        text.onChange((value) => {
          this.address = value
        })
      })

    new Setting(el)
      .setName(t('pair.code'))
      .setDesc(t('pair.codeDesc'))
      .addText((text) => {
        text.inputEl.addClass('bz-sync-code-input')
        text.setValue(this.code)
        text.onChange((value) => {
          this.code = value.replace(/\D/g, '').slice(0, 6)
          if (text.inputEl.value !== this.code) text.inputEl.value = this.code
        })
      })

    this.statusEl = el.createDiv({ cls: 'bz-sync-status' })
    const footer = el.createDiv('bz-sync-footer')
    const connect = makeButton(footer, t('pair.connect'), () => void this.connect(), 'bz-sync-btn bz-sync-btn-primary')
    connect.disabled = this.busy
    makeButton(footer, t('resolver.cancel'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
  }

  private setStatus(text: string, kind: 'error' | 'ok' | 'muted' = 'muted'): void {
    if (!this.statusEl) return
    this.statusEl.setText(text)
    this.statusEl.toggleClass('bz-sync-error', kind === 'error')
    this.statusEl.toggleClass('bz-sync-ok', kind === 'ok')
  }

  private async connect(): Promise<void> {
    const t = this.host.t
    if (this.busy) return
    const rawAddress = this.address.trim()
    if (!rawAddress) {
      this.setStatus(t('pair.needAddress'), 'error')
      return
    }
    const address = normalizeAddress(rawAddress)
    if (!address) {
      this.setStatus(diagnosisText(t, 'address-invalid'), 'error')
      return
    }
    if (!/^\d{6}$/.test(this.code)) {
      this.setStatus(t('pair.needCode'), 'error')
      return
    }
    this.busy = true
    this.setStatus(t('pair.connecting'))
    try {
      const hello = await helloPeer({
        address,
        http: this.host.engine.deps.http,
        timeoutMs: 6000,
      })
      if (hello.deviceId === this.host.engine.deps.state.deviceId) {
        this.setStatus(t('pair.self'), 'error')
        return
      }
      if (this.host.settings.peers.some((peer) => peer.id === hello.deviceId)) {
        this.setStatus(t('pair.already'), 'error')
        return
      }
      let paired: { token: string; peerId: string; deviceId: string; deviceName: string; platform: 'desktop' | 'mobile' }
      let transport: 'ws' | 'http' = 'ws'
      try {
        paired = await pairWithPeerWs({
          address,
          code: this.code,
          deviceId: this.host.engine.deps.state.deviceId,
          deviceName: this.host.settings.deviceName,
          platform: this.host.isMobile ? 'mobile' : 'desktop',
          encryption: this.host.settings.encryption,
          expectedDeviceId: hello.deviceId,
        })
      } catch (error) {
        const code = error instanceof SyncHttpError ? error.code : ''
        if (!['network', 'timeout', 'ws-unavailable', 'closed'].includes(code)) throw error
        paired = await pairWithPeer({
          address,
          code: this.code,
          deviceId: this.host.engine.deps.state.deviceId,
          deviceName: this.host.settings.deviceName,
          platform: this.host.isMobile ? 'mobile' : 'desktop',
          encryption: this.host.settings.encryption,
          expectedDeviceId: hello.deviceId,
          http: this.host.engine.deps.http,
        })
        transport = 'http'
      }
      const peer: PeerConfig = {
        id: paired.peerId,
        name: paired.deviceName,
        address,
        token: paired.token,
        platform: paired.platform,
        hasServer: true,
        autoSync: true,
        transport,
      }
      await this.host.addPeer(peer)
      this.host.notify(t('pair.success', { name: paired.deviceName }))
      this.close()
      // 设置页入口传入 refresh，配对成功后立即重建设备区（弹层已先关闭，不影响居中/遮罩）
      try {
        this.onPaired?.()
      } catch {
        /* 刷新失败不影响已成功的配对 */
      }
    } catch (error) {
      this.setStatus(diagnosisText(t, classifyFailure(error)), 'error')
    } finally {
      this.busy = false
    }
  }
}

export class ConfirmModal extends Modal {
  private message: string
  private yes: string
  private no: string
  private onYes: () => void

  constructor(host: SyncHost, message: string, onYes: () => void, yes?: string, no?: string) {
    super(host.app)
    this.message = message
    this.onYes = onYes
    this.yes = yes ?? host.t('confirm.yes')
    this.no = no ?? host.t('confirm.no')
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.modalEl.addClass('bz-sync-confirm')
    this.contentEl.createEl('p', { text: this.message })
    const footer = this.contentEl.createDiv('bz-sync-footer')
    makeButton(footer, this.no, () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(footer, this.yes, () => {
      this.onYes()
      this.close()
    }, 'bz-sync-btn bz-sync-btn-primary')
  }

  override onClose(): void {
    this.contentEl.empty()
  }
}

/** 设备行「修改地址」弹层：合法 host:port 保存后立即只测新地址；失败行内显示分类提示，成功后刷新行。 */
export class PeerAddressModal extends Modal {
  private host: SyncHost
  private peerId: string
  private peerName: string
  private address: string
  private statusEl: HTMLElement | null = null
  private busy = false
  private changed = false
  private closed = false
  private closeTimer: number | null = null
  private onDone?: () => void

  constructor(host: SyncHost, peer: { id: string; name: string; address: string }, onDone?: () => void) {
    super(host.app)
    this.host = host
    this.peerId = peer.id
    this.peerName = peer.name
    this.address = peer.address
    this.onDone = onDone
  }

  override onOpen(): void {
    this.modalEl.addClass('bz-sync-modal')
    this.render()
  }

  override onClose(): void {
    this.closed = true
    if (this.closeTimer !== null) {
      window.clearTimeout(this.closeTimer)
      this.closeTimer = null
    }
    this.contentEl.empty()
    if (this.changed) {
      this.changed = false
      this.onDone?.()
    }
  }

  private render(): void {
    const t = this.host.t
    const el = this.contentEl
    el.empty()
    el.createEl('h2', { text: t('center.editAddressTitle'), cls: 'bz-sync-title' })
    el.createDiv({ text: this.peerName, cls: 'bz-sync-muted' })
    el.createDiv({ text: t('center.editAddressDesc'), cls: 'bz-sync-muted bz-sync-note' })

    new Setting(el)
      .setName(t('pair.address'))
      .addText((text) => {
        text.setPlaceholder('192.168.1.5:8747')
        text.setValue(this.address)
        text.inputEl.addClass('bz-sync-mono')
        text.inputEl.disabled = this.busy
        text.onChange((value) => {
          this.address = value
        })
        text.inputEl.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            void this.submit()
          }
        })
      })

    this.statusEl = el.createDiv({ cls: 'bz-sync-status' })
    const footer = el.createDiv('bz-sync-footer')
    const submit = makeButton(
      footer,
      this.busy ? t('center.testing') : t('center.saveAndTest'),
      () => void this.submit(),
      'bz-sync-btn bz-sync-btn-primary',
    )
    submit.disabled = this.busy
    makeButton(footer, t('resolver.cancel'), () => this.close(), 'bz-sync-btn bz-sync-btn-ghost')
  }

  private setStatus(text: string, kind: 'error' | 'ok' | 'muted' = 'muted'): void {
    if (!this.statusEl) return
    this.statusEl.setText(text)
    this.statusEl.toggleClass('bz-sync-error', kind === 'error')
    this.statusEl.toggleClass('bz-sync-ok', kind === 'ok')
  }

  private async submit(): Promise<void> {
    const t = this.host.t
    if (this.busy) return
    const raw = this.address.trim()
    if (!raw) {
      this.setStatus(t('pair.needAddress'), 'error')
      return
    }
    const address = normalizeAddress(raw)
    if (!address) {
      this.setStatus(diagnosisText(t, 'address-invalid'), 'error')
      return
    }
    this.address = address
    this.busy = true
    this.changed = true
    this.render()
    this.setStatus(t('center.testing'), 'muted')
    try {
      const result = await this.host.changePeerAddress(this.peerId, address)
      if (this.closed) return
      if (result.ok) {
        this.setStatus(
          t('center.testOk', {
            name: result.deviceName || this.peerName,
            platform: platformLabel(t, result.platform),
          }),
          'ok',
        )
        this.closeTimer = window.setTimeout(() => {
          this.closeTimer = null
          this.close()
        }, 900)
      } else {
        this.busy = false
        this.render()
        this.setStatus(t('center.testFailed', { e: diagnosisText(t, result.code) }), 'error')
      }
    } catch {
      if (this.closed) return
      this.busy = false
      this.render()
      this.setStatus(t('center.testFailed', { e: diagnosisText(t, 'unknown') }), 'error')
    }
  }
}
