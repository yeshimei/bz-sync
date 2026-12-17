/** 设置页：本机、服务、设备、范围、维护，一页看完。 */
import { PluginSettingTab, Setting, type Plugin } from 'obsidian'

import { hasWebCrypto } from '../core/crypto'
import { peerConnectionState } from '../core/diagnosis'
import { hostOfAddress, isPrivateLanIPv4 } from '../platform/lan-address'
import { addressReasonText, diagnosisText, formatBytes, formatLanAddress, formatRelative, makeButton, makeCard, peerStateText, platformLabel } from './common'
import { ConfirmModal, PairModal, PeerAddressModal } from './center'
import { LanPairModal } from './lan-pair'
import { TrashModal } from './trash'
import type { SyncHost } from './host'
import { StorageEditModal, StorageSpaceModal } from './storage-modals'
import { storageErrorText, storageHostLabel, storageKindLabel } from './storage-ui'

export class SyncSettingTab extends PluginSettingTab {
  private host: SyncHost
  private testing = new Set<string>()
  private nearbyTimer: number | null = null
  private nearbyBox: HTMLElement | null = null
  private peerUnsub: (() => void) | null = null

  constructor(host: SyncHost, plugin: Plugin) {
    super(host.app, plugin)
    this.host = host
  }

  override hide(): void {
    if (this.nearbyTimer !== null) {
      window.clearInterval(this.nearbyTimer)
      this.nearbyTimer = null
    }
    this.peerUnsub?.()
    this.peerUnsub = null
    this.nearbyBox = null
    super.hide()
  }

  private startNearbyTimer(): void {
    if (this.nearbyTimer !== null) return
    this.nearbyTimer = window.setInterval(() => {
      if (!this.nearbyBox?.isConnected) return
      this.renderNearby()
    }, 2_000)
    // 卸载时由插件统一清理（即使设置页未走 hide）
    this.host.registerWindowInterval?.(this.nearbyTimer)
  }

  private renderNearby(): void {
    const box = this.nearbyBox
    if (!box || this.host.isMobile) return
    const t = this.host.t
    box.empty()
    box.createDiv({ text: t('settings.discovered.heading'), cls: 'bz-sync-section-title' })
    box.createDiv({ text: t('settings.discovered.desc'), cls: 'bz-sync-muted bz-sync-note' })
    box.createDiv({ text: t('lanPair.securityHint'), cls: 'bz-sync-muted bz-sync-note' })
    const pairedIds = new Set(this.host.settings.peers.map((peer) => peer.id))
    const nearby = this.host
      .discoveredPeers()
      .filter((peer) => !pairedIds.has(peer.deviceId) && isPrivateLanIPv4(hostOfAddress(peer.address)))
    if (nearby.length === 0) {
      box.createDiv({ text: t('settings.discovered.empty'), cls: 'bz-sync-muted' })
      return
    }
    for (const found of nearby) {
      const row = makeCard(box, 'bz-sync-peer-setting')
      const main = row.createDiv('bz-sync-peer-main')
      main.createDiv({ text: found.deviceName, cls: 'bz-sync-peer-name' })
      main.createDiv({ text: `${found.address} · ${platformLabel(t, found.platform)}`, cls: 'bz-sync-mono bz-sync-muted' })
      makeButton(row, t('settings.discovered.pair'), () => {
        new LanPairModal(this.host, found, () => this.display()).open()
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
    }
  }

  override display(): void {
    if (!this.peerUnsub) {
      // 二维码/手输深链、对端接受请求等外部设备变更也刷新已打开的设置页；hide 时取消订阅
      this.peerUnsub = this.host.subscribePeersChanged?.(() => {
        if (this.peerUnsub) this.display()
      }) ?? null
    }
    const t = this.host.t
    const el = this.containerEl
    el.empty()
    el.addClass('bz-sync-settings')

    new Setting(el).setName(t('settings.local.heading')).setHeading()
    new Setting(el)
      .setName(t('settings.name.name'))
      .setDesc(t('settings.name.desc'))
      .addText((text) => {
        text.setValue(this.host.settings.deviceName)
        text.onChange((value) => {
          this.host.settings.deviceName = value.trim() || this.host.settings.deviceName
          void this.host.saveSettings()
        })
      })

    new Setting(el)
      .setName(t('settings.statusbar.name'))
      .setDesc(t('settings.statusbar.desc'))
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.showStatusBar)
        toggle.onChange((value) => {
          this.host.settings.showStatusBar = value
          void this.host.saveSettings()
        })
      })

    const cryptoOk = hasWebCrypto()
    new Setting(el)
      .setName(t('settings.encrypt.name'))
      .setDesc(t('settings.encrypt.desc') + (cryptoOk ? '' : ` · ${t('settings.encrypt.unsupported')}`))
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.encryption && cryptoOk)
        toggle.setDisabled(!cryptoOk)
        toggle.onChange((value) => {
          this.host.settings.encryption = value
          void this.host.saveSettings()
        })
      })

    new Setting(el).setName(t('settings.server.heading')).setHeading()
    if (this.host.isMobile) {
      el.createDiv({ text: t('settings.server.desktopOnly'), cls: 'bz-sync-muted bz-sync-note' })
    } else {
      new Setting(el)
        .setName(t('settings.server.enable'))
        .setDesc(t('settings.server.enableDesc'))
        .addToggle((toggle) => {
          toggle.setValue(this.host.settings.serverEnabled)
          toggle.onChange((value) => {
            this.host.settings.serverEnabled = value
            void this.host.saveSettings().then(() => this.host.restartServer()).then(() => this.display())
          })
        })

      if (this.host.settings.serverEnabled) {
        new Setting(el)
          .setName(t('settings.server.ws'))
          .setDesc(t('settings.server.wsDesc'))
          .addToggle((toggle) => {
            toggle.setValue(this.host.settings.wsEnabled)
            toggle.onChange((value) => {
              this.host.settings.wsEnabled = value
              void this.host.saveSettings().then(() => this.host.restartServer())
            })
          })

        new Setting(el)
          .setName(t('settings.server.discovery'))
          .setDesc(t('settings.server.discoveryDesc'))
          .addToggle((toggle) => {
            toggle.setValue(this.host.settings.discoveryEnabled)
            toggle.onChange((value) => {
              this.host.settings.discoveryEnabled = value
              void this.host.saveSettings().then(() => this.host.restartServer())
            })
          })

        new Setting(el)
          .setName(t('settings.server.port'))
          .addText((text) => {
            text.inputEl.type = 'number'
            text.setValue(String(this.host.settings.port))
            text.onChange((value) => {
              const port = Number.parseInt(value, 10)
              if (Number.isFinite(port) && port > 0 && port < 65536) {
                this.host.settings.port = port
                void this.host.saveSettings()
              }
            })
          })

        const info = makeCard(el, 'bz-sync-server-card')
        info.createDiv({ text: t('settings.server.addresses'), cls: 'bz-sync-section-title' })
        const port = this.host.server?.port ?? this.host.settings.port
        const views = this.host.addressViews()
        const usable = views.filter((view) => view.usable)
        if (usable.length === 0) {
          info.createDiv({ text: t('settings.server.noAddresses'), cls: 'bz-sync-muted bz-sync-addresses' })
        } else {
          for (const view of usable) {
            info.createDiv({ text: formatLanAddress(view, port), cls: 'bz-sync-mono bz-sync-addresses' })
          }
        }
        if (views.length > 0) {
          const details = info.createEl('details', { cls: 'bz-sync-all-addresses' })
          details.createEl('summary', { text: t('settings.server.allAddresses') })
          for (const view of views) {
            const line = details.createDiv({ cls: 'bz-sync-address-line' })
            line.createSpan({ text: `${view.name} · ${view.address}`, cls: 'bz-sync-mono' })
            if (!view.usable && view.reason) {
              line.createSpan({ text: ` · ${addressReasonText(t, view.reason)}`, cls: 'bz-sync-muted' })
            }
          }
        }
        const codeRow = info.createDiv('bz-sync-code-row')
        codeRow.createDiv({ text: this.host.ensurePairCode().code, cls: 'bz-sync-code' })
        makeButton(codeRow, t('settings.server.refresh'), () => {
          this.host.refreshPairCode()
          this.display()
        }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
        makeButton(codeRow, t('pair.qrButton'), () => this.host.showPairQr(), 'bz-sync-btn bz-sync-btn-primary bz-sync-btn-small')
        info.createDiv({ text: t('settings.server.codeDesc'), cls: 'bz-sync-muted' })
        if (this.host.serverError) {
          info.createDiv({ text: t('settings.server.failed', { e: this.host.serverError }), cls: 'bz-sync-error' })
        }
      }
    }

    new Setting(el).setName(t('settings.peers.heading')).setHeading()
    if (this.host.settings.peers.length === 0) {
      el.createDiv({ text: t('settings.peers.empty'), cls: 'bz-sync-muted bz-sync-note' })
    }
    if (!this.host.isMobile) {
      this.nearbyBox = el.createDiv('bz-sync-nearby')
      this.renderNearby()
      this.startNearbyTimer()
    } else {
      this.nearbyBox = null
    }
    const engineStatus = this.host.engine.status()
    for (const peer of this.host.settings.peers) {
      const row = makeCard(el, 'bz-sync-peer-setting')
      const main = row.createDiv('bz-sync-peer-main')
      const state = peerConnectionState(peer)
      const retry = engineStatus.peers.find((item) => item.peer.id === peer.id)?.retry
      const nameRow = main.createDiv({ cls: 'bz-sync-peer-name' })
      nameRow.createSpan({ text: peer.name })
      nameRow.createSpan({ text: peerStateText(t, state), cls: 'bz-sync-tag' })
      if (peer.address) {
        const transport = peer.transport === 'ws' ? 'WebSocket' : 'HTTP'
        main.createDiv({ text: `${peer.address} · ${transport}`, cls: 'bz-sync-mono bz-sync-muted' })
      }
      main.createDiv({
        text: peer.lastSuccessAt
          ? t('center.lastSuccess', { t: formatRelative(peer.lastSuccessAt, t) })
          : t('settings.peers.lastSync', { t: formatRelative(peer.lastSyncAt, t) }),
        cls: 'bz-sync-muted',
      })
      if (peer.lastFailure) {
        main.createDiv({
          text: t('center.lastFailure', {
            e: diagnosisText(t, peer.lastFailure.code),
            t: formatRelative(peer.lastFailure.at, t),
          }),
          cls: 'bz-sync-error',
        })
      }
      if (retry?.stopped) {
        main.createDiv({ text: t('center.retryStopped'), cls: 'bz-sync-error' })
      }
      const actions = row.createDiv('bz-sync-actions')
      if (peer.address) {
        const testing = this.testing.has(peer.id)
        const testBtn = makeButton(actions, testing ? t('center.testing') : t('center.testConnection'), () => {
          if (this.testing.has(peer.id)) return
          this.testing.add(peer.id)
          testBtn.setText(t('center.testing'))
          testBtn.disabled = true
          void this.host
            .testPeer(peer.id)
            .catch(() => {
              /* 宿主已提示失败，保留上次持久化结果 */
            })
            .finally(() => {
              this.testing.delete(peer.id)
              testBtn.setText(t('center.testConnection'))
              testBtn.disabled = false
              this.display()
            })
        }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
        testBtn.disabled = testing
      }
      makeButton(actions, t('center.editAddress'), () => {
        new PeerAddressModal(this.host, peer, () => this.display()).open()
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
      if (peer.hasServer) {
        makeButton(actions, t('settings.peers.sync'), () => void this.host.syncPeer(peer.id), 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
      } else {
        actions.createSpan({ text: t('settings.peers.waiting'), cls: 'bz-sync-muted' })
      }
      makeButton(actions, t('settings.peers.remove'), () => {
        new ConfirmModal(this.host, t('confirm.removePeer', { name: peer.name }), () => {
          void this.host.removePeer(peer.id).then(() => this.display())
        }).open()
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small bz-sync-danger')
    }
    const addRow = el.createDiv('bz-sync-footer')
    makeButton(addRow, t('settings.peers.add'), () => new PairModal(this.host, '', () => this.display()).open(), 'bz-sync-btn bz-sync-btn-primary')

    new Setting(el).setName(t('storage.heading')).setHeading()
    el.createDiv({ text: t('storage.desc'), cls: 'bz-sync-muted bz-sync-note' })
    const storages = this.host.settings.storages ?? []
    if (storages.length === 0) el.createDiv({ text: t('storage.empty'), cls: 'bz-sync-muted bz-sync-note' })
    for (const cfg of storages) {
      const row = makeCard(el, 'bz-sync-peer-setting')
      const main = row.createDiv('bz-sync-peer-main')
      const status = engineStatus.storages?.find((item) => item.storage.id === cfg.id)
      const nameRow = main.createDiv({ cls: 'bz-sync-peer-name' })
      nameRow.createSpan({ text: cfg.name })
      nameRow.createSpan({ text: storageKindLabel(t, cfg.kind), cls: 'bz-sync-tag' })
      main.createDiv({ text: storageHostLabel(cfg.endpoint), cls: 'bz-sync-mono bz-sync-muted' })
      main.createDiv({
        text: cfg.lastSyncAt ? t('storage.lastSuccess', { t: formatRelative(cfg.lastSyncAt, t) }) : t('storage.neverSynced'),
        cls: 'bz-sync-muted',
      })
      main.createDiv({ text: t('storage.devices', { n: status?.devices.length ?? 0 }), cls: 'bz-sync-muted' })
      if (cfg.lastError) {
        main.createDiv({ text: t('storage.lastError', { e: storageErrorText(t, cfg.lastError) }), cls: 'bz-sync-error' })
      }
      const actions = row.createDiv('bz-sync-actions')
      const syncing = status?.syncing ?? false
      const syncBtn = makeButton(
        actions,
        syncing ? t('storage.syncing') : t('storage.sync'),
        () => void this.host.syncStorage?.(cfg.id),
        'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small',
      )
      syncBtn.disabled = syncing
      const testKey = `st:${cfg.id}`
      const testing = this.testing.has(testKey)
      const testBtn = makeButton(actions, testing ? t('storage.testing') : t('storage.test'), () => {
        if (this.testing.has(testKey)) return
        this.testing.add(testKey)
        testBtn.setText(t('storage.testing'))
        testBtn.disabled = true
        void (async () => {
          let res: { ok: boolean; code?: string } = { ok: false, code: 'raw-http-unavailable' }
          try {
            res = (await this.host.testStorage?.(cfg.id)) ?? res
          } catch {
            res = { ok: false, code: 'storage-error' }
          }
          this.testing.delete(testKey)
          this.host.notify(
            res.ok ? t('storage.testOk') : t('storage.testFailed', { e: storageErrorText(t, res.code) }),
            res.ok ? 4000 : 7000,
          )
          this.display()
        })()
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
      testBtn.disabled = testing
      makeButton(actions, t('storage.space'), () => new StorageSpaceModal(this.host, cfg.id, () => this.display()).open(), 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
      makeButton(actions, t('storage.edit'), () => new StorageEditModal(this.host, cfg, () => this.display()).open(), 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small')
      makeButton(actions, t('storage.remove'), () => {
        new ConfirmModal(this.host, t('confirm.removeStorage', { name: cfg.name }), () => {
          void this.host.removeStorage?.(cfg.id).then(() => this.display())
        }).open()
      }, 'bz-sync-btn bz-sync-btn-ghost bz-sync-btn-small bz-sync-danger')
    }
    const storageAdd = el.createDiv('bz-sync-footer')
    makeButton(storageAdd, t('storage.add'), () => new StorageEditModal(this.host, null, () => this.display()).open(), 'bz-sync-btn bz-sync-btn-primary')

    new Setting(el).setName(t('settings.scope.heading')).setHeading()
    new Setting(el)
      .setName(t('settings.scope.auto'))
      .setDesc(t('settings.scope.autoDesc'))
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.autoSync)
        toggle.onChange((value) => {
          this.host.settings.autoSync = value
          void this.host.saveSettings()
        })
      })

    new Setting(el)
      .setName(t('settings.scope.notify'))
      .setDesc(t('settings.scope.notifyDesc'))
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.notifyOnConflict)
        toggle.onChange((value) => {
          this.host.settings.notifyOnConflict = value
          void this.host.saveSettings()
        })
      })

    new Setting(el)
      .setName(t('settings.scope.deleteGuard'))
      .setDesc(t('settings.scope.deleteGuardDesc'))
      .addText((text) => {
        text.inputEl.type = 'number'
        text.setValue(String(this.host.settings.deleteGuardPercent))
        text.onChange((value) => {
          const percent = Number.parseInt(value, 10)
          if (Number.isFinite(percent) && percent >= 0 && percent <= 100) {
            this.host.settings.deleteGuardPercent = percent
            void this.host.saveSettings()
          }
        })
      })

    new Setting(el)
      .setName(t('settings.scope.deleteGuardMin'))
      .setDesc(t('settings.scope.deleteGuardMinDesc'))
      .addText((text) => {
        text.inputEl.type = 'number'
        text.setValue(String(this.host.settings.deleteGuardMin))
        text.onChange((value) => {
          const min = Number.parseInt(value, 10)
          if (Number.isFinite(min) && min >= 1 && min <= 1000) {
            this.host.settings.deleteGuardMin = min
            void this.host.saveSettings()
          }
        })
      })

    new Setting(el)
      .setName(t('settings.scope.interval'))
      .addText((text) => {
        text.inputEl.type = 'number'
        text.setValue(String(this.host.settings.syncIntervalSec))
        text.onChange((value) => {
          const seconds = Number.parseInt(value, 10)
          if (Number.isFinite(seconds) && seconds >= 10 && seconds <= 3600) {
            this.host.settings.syncIntervalSec = seconds
            void this.host.saveSettings()
            this.host.engine.restartInterval()
          }
        })
      })

    new Setting(el)
      .setName(t('settings.scope.exclude'))
      .setDesc(t('settings.scope.excludeDesc'))
      .addTextArea((area) => {
        area.setValue(this.host.settings.excludeFolders.join('\n'))
        area.inputEl.rows = 4
        area.onChange((value) => {
          this.host.settings.excludeFolders = value
            .split('\n')
            .map((line) => line.trim().replace(/^\/+|\/+$/g, ''))
            .filter(Boolean)
          void this.host.saveSettings()
        })
      })

    new Setting(el)
      .setName(t('settings.scope.data'))
      .setDesc(t('settings.scope.dataDesc'))
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.syncBillData)
        toggle.onChange((value) => {
          this.host.settings.syncBillData = value
          void this.host.saveSettings()
        })
      })

    new Setting(el)
      .setName(t('settings.scope.reload'))
      .setDesc(t('settings.scope.reloadDesc'))
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.autoReloadBill)
        toggle.onChange((value) => {
          this.host.settings.autoReloadBill = value
          void this.host.saveSettings()
        })
      })

    if (this.host.settings.syncBillData) {
      const collections = this.host.engine.dataCollections()
      if (collections.length > 0) {
        const box = makeCard(el, 'bz-sync-collections')
        box.createDiv({ text: t('settings.scope.collections'), cls: 'bz-sync-section-title' })
        for (const collection of collections) {
          const row = box.createDiv('bz-sync-collection-row')
          row.createSpan({ text: `${collection.label} · ${collection.count}` })
          row.createSpan({ text: collection.path, cls: 'bz-sync-muted bz-sync-mono' })
        }
      }
    }

    new Setting(el)
      .setName(t('settings.retention.name'))
      .setDesc(t('settings.retention.desc'))
      .addText((text) => {
        text.inputEl.type = 'number'
        text.inputEl.min = '0'
        text.setValue(String(this.host.settings.versionRetentionDays))
        text.onChange((value) => {
          if (!value.trim()) return
          const days = Number(value)
          if (!Number.isFinite(days) || days < 0) return
          this.host.settings.versionRetentionDays = Math.min(36500, Math.floor(days))
          void this.host.saveSettings()
        })
      })

    new Setting(el).setName(t('settings.maint.heading')).setHeading()
    const versionUsage = this.host.versionUsage()
    el.createDiv({
      text: t('settings.versions.usage', { count: versionUsage.count, bytes: formatBytes(versionUsage.bytes) }),
      cls: 'bz-sync-muted bz-sync-note',
    })
    const maint = el.createDiv('bz-sync-footer')
    makeButton(maint, t('settings.maint.restoreCenter'), () => this.host.openRestoreCenter(), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(maint, t('settings.maint.rescan'), () => void this.host.rescan(), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(maint, t('settings.maint.conflicts'), () => this.host.openConflicts(), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(maint, t('settings.maint.logs'), () => this.host.openLogs(), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(maint, t('settings.maint.exportDiagnostics'), () => void this.host.exportDiagnostics(), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(maint, t('settings.maint.cleanConflicts'), () => void this.host.cleanResolved(), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(maint, t('settings.maint.trash'), () => new TrashModal(this.host).open(), 'bz-sync-btn bz-sync-btn-ghost')
    makeButton(maint, t('settings.maint.gc'), () => void this.host.gc(), 'bz-sync-btn bz-sync-btn-ghost')

    el.createEl('p', { text: t('settings.about', { v: this.host.version }), cls: 'bz-sync-about' })
  }
}
