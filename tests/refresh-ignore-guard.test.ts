import { describe, expect, it, vi } from 'vitest'

import { SyncEngine, type EngineDeps } from '../src/core/engine'
import { defaultSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import { PluginStore } from '../src/platform/storage'
import { MemoryPort } from './helpers/memory-port'

function makeEngine(port: MemoryPort, dataRoot: string): SyncEngine {
  const settings = defaultSettings('dev')
  const deps: EngineDeps = {
    port,
    store: new PluginStore(port, '.obsidian/plugins/bz-sync'),
    configDir: '.obsidian',
    dataRoot: () => dataRoot,
    settings: () => settings,
    state: emptyState('dev'),
    saveState: async () => {},
    saveSettings: async () => {},
    http: async () => ({ status: 500, text: '' }),
    isMobile: false,
    platform: 'desktop',
    deviceName: () => 'dev',
    notify: () => {},
    reloadPlugin: async () => {},
    onStatus: () => {},
    log: () => {},
  }
  return new SyncEngine(deps)
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('flushRefresh 忽略目录保护（防止同步 → 写 ledger → vault 事件 → 再同步 死循环）', () => {
  it('数据根里 ledger/state 的改动事件不会再调度同步', async () => {
    const port = new MemoryPort({ '笔记.md': '# 笔记\n' })
    const engine = makeEngine(port, 'bz-sync')
    const spy = vi.spyOn(engine as unknown as { scheduleSync: (delay?: number) => void }, 'scheduleSync')
    engine.noteChange('modify', 'bz-sync/ledger.jsonl')
    engine.noteChange('modify', '.obsidian/plugins/bz-sync/data.json')
    await wait(750)
    expect(spy).not.toHaveBeenCalled()
    engine.dispose()
  })

  it('普通笔记的改动事件仍然会调度同步', async () => {
    const port = new MemoryPort({ '笔记.md': '# 笔记\n' })
    const engine = makeEngine(port, 'bz-sync')
    const spy = vi.spyOn(engine as unknown as { scheduleSync: (delay?: number) => void }, 'scheduleSync')
    engine.noteChange('modify', '笔记.md')
    await wait(750)
    expect(spy).toHaveBeenCalledTimes(1)
    engine.dispose()
  })
})
