/* ============================================================
 * bz sync · 宿主设置页门牌（极简入口）
 *
 * 新界面不塞进设置页：这里只放一行入口，点「打开 bz sync」经
 * afterHostSettingsClosed 收好宿主设置后打开自有壳。
 * 具体设置项由后续「设置」页面批次在壳内落地。
 * ============================================================ */

import { PluginSettingTab, Setting, type Plugin, type SettingDefinitionItem } from 'obsidian'

import { t } from '../i18n'
import { afterHostSettingsClosed } from './host-settings'
import type { SyncHost } from './host'

export class SyncSettingTab extends PluginSettingTab {
  private readonly host: SyncHost

  constructor(host: SyncHost, plugin: Plugin) {
    super(host.app, plugin)
    this.host = host
  }

  /** 预留：新设置项由后续页面批次补齐；本批次返回空。 */
  override getSettingDefinitions(): SettingDefinitionItem[] {
    return []
  }

  override display(): void {
    const el = this.containerEl
    el.replaceChildren()
    el.classList.add('bz-sync-entry')

    new Setting(el)
      .setName(t('entry.name'))
      .setDesc(t('entry.desc'))
      .addButton((button) => {
        button.setButtonText(t('entry.open'))
        button.onClick(() => afterHostSettingsClosed(this.host))
      })
  }
}
