import { describe, expect, it } from 'vitest'
import { SyncEngine } from '../src/core/engine'
import { defaultPluginDataSync, defaultSettings, isPluginDataSyncEnabled, normalizeSettings } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import type { Settings } from '../src/core/types'
import { MemoryPort } from './helpers/memory-port'
import { PluginStore } from '../src/platform/storage'
import { mergeJsonDoc, resolveJsonDoc } from '../src/core/adapters/json-doc'
import { createBzAdapter, createHomeAdapter, createReviewAdapter, resolveBzStorageDir } from '../src/core/adapters/plugins'
import { shouldIgnore } from '../src/core/path'
import { utf8Decode, utf8Encode } from '../src/core/bytes'

const CONFIG = '.obsidian'
const pluginDir = (id: string): string => `${CONFIG}/plugins/${id}`

function makeEngine(port: MemoryPort, settings: Settings): SyncEngine {
  return new SyncEngine({
    port,
    store: new PluginStore(port, '.obsidian/plugins/bz-sync'),
    configDir: CONFIG,
    settings: () => settings,
    state: emptyState('dev-a'),
    saveState: async () => {},
    saveSettings: async () => {},
    http: async () => ({ status: 500, text: '' }),
    isMobile: false,
    platform: 'desktop',
    deviceName: () => settings.deviceName,
    notify: () => {},
    reloadPlugin: async () => {},
    onStatus: () => {},
    log: () => {},
    pluginDir,
  })
}

describe('JSON 文档三方合并（插件数据自动合并）', () => {
  it('两边改不同字段 / 不同条目自动合并，不报冲突', () => {
    const base = { memos: [{ id: 'a', text: '旧' }, { id: 'b', text: 'b' }], theme: 'light' }
    const local = { memos: [{ id: 'a', text: '旧' }, { id: 'b', text: 'b' }, { id: 'c', text: '本机新加' }], theme: 'dark' }
    const remote = { memos: [{ id: 'a', text: '旧' }, { id: 'b', text: '对面改过' }, { id: 'd', text: '对面新加' }], theme: 'light' }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual([])
    const rec = res.record as { memos: Array<{ id: string; text: string }>; theme: string }
    expect(rec.theme).toBe('dark')
    expect(rec.memos.map((m) => m.id).sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(rec.memos.find((m) => m.id === 'b')?.text).toBe('对面改过')
  })

  it('同一条目两边都改且带 updatedAt 时取较新的一份', () => {
    const base = { items: [{ id: 'x', title: '旧', updatedAt: '2027-01-01T10:00:00Z' }] }
    const local = { items: [{ id: 'x', title: '本机', updatedAt: '2027-01-01T11:00:00Z' }] }
    const remote = { items: [{ id: 'x', title: '对面', updatedAt: '2027-01-01T12:00:00Z' }] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual([])
    expect((res.record.items as Array<{ title: string }>)[0]!.title).toBe('对面')
  })

  it('一边删除、另一边没改：跟着删；另一边改过则报冲突', () => {
    const base = { items: [{ id: 'a', text: 'a' }, { id: 'b', text: 'b' }] }
    const local = { items: [{ id: 'b', text: 'b' }] }
    const remote = { items: [{ id: 'a', text: 'a' }, { id: 'b', text: 'b' }] }
    const clean = mergeJsonDoc(base, local, remote)
    expect(clean.conflicts).toEqual([])
    expect((clean.record.items as Array<{ id: string }>).map((i) => i.id)).toEqual(['b'])

    const remoteEdited = { items: [{ id: 'a', text: 'a+' }, { id: 'b', text: 'b' }] }
    const conflicted = mergeJsonDoc(base, local, remoteEdited)
    expect(conflicted.conflicts).toEqual(['items[id:id:a]'])
  })

  it('无法自动决定的同字段标量冲突冒泡为顶层字段，可按用户选择覆盖', () => {
    const base = { title: 'v0', note: 'n0' }
    const local = { title: 'v-local', note: 'n0' }
    const remote = { title: 'v-remote', note: 'n0' }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual(['title'])
    expect(resolveJsonDoc(base, local, remote, { title: 'remote' }).title).toBe('v-remote')
    expect(resolveJsonDoc(base, local, remote, { title: 'local' }).title).toBe('v-local')
  })

  it('深层部分冲突时：非冲突部分仍自动合并，选项只覆盖冲突子路径', () => {
    const base = { cfg: { a: 1, b: 1 } }
    const local = { cfg: { a: 2, b: 1 }, extra: 'L' }
    const remote = { cfg: { a: 3, b: 1 }, extra: 'R' }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual(['cfg.a', 'extra'])
    expect(resolveJsonDoc(base, local, remote, { extra: 'remote' })).toEqual({ cfg: { a: 2, b: 1 }, extra: 'R' })
  })
})

describe('设置：分插件开关与保险库开关', () => {
  it('默认全开、保险库默认关闭', () => {
    const s = defaultSettings('x')
    expect(s.pluginDataSync).toEqual(defaultPluginDataSync())
    expect(Object.values(s.pluginDataSync ?? {}).every(Boolean)).toBe(true)
    expect(s.syncSafeVault).toBe(false)
  })

  it('旧配置（无 pluginDataSync）按 syncBillData 状态迁移；新配置逐项归一', () => {
    const legacyOff = normalizeSettings({ syncBillData: false })
    expect(isPluginDataSyncEnabled(legacyOff, 'bz')).toBe(false)
    expect(isPluginDataSyncEnabled(legacyOff, 'bz-bill')).toBe(false)
    const legacyOn = normalizeSettings({ syncBillData: true })
    expect(isPluginDataSyncEnabled(legacyOn, 'bz-review')).toBe(true)
    const custom = normalizeSettings({ pluginDataSync: { bz: false, 'bz-review': false }, syncSafeVault: true })
    expect(isPluginDataSyncEnabled(custom, 'bz')).toBe(false)
    expect(isPluginDataSyncEnabled(custom, 'bz-review')).toBe(false)
    expect(isPluginDataSyncEnabled(custom, 'bz-home')).toBe(true)
    expect(custom.syncSafeVault).toBe(true)
  })
})

describe('插件数据目录自动解析与适配器', () => {
  it('bz 从插件 data.json 的 storagePath 取数据目录，缺省为 <插件目录>/storage', async () => {
    const port = new MemoryPort({
      [`${pluginDir('bz')}/data.json`]: JSON.stringify({ storagePath: 'my-bz-store' }),
    })
    expect(await resolveBzStorageDir(port, pluginDir('bz'))).toBe('my-bz-store')
    const portDefault = new MemoryPort({ [`${pluginDir('bz')}/data.json`]: JSON.stringify({}) })
    expect(await resolveBzStorageDir(portDefault, pluginDir('bz'))).toBe(`${pluginDir('bz')}/storage`)
    // 绝对路径 / 上跳一律回退缺省
    const portBad = new MemoryPort({ [`${pluginDir('bz')}/data.json`]: JSON.stringify({ storagePath: '../escape' }) })
    expect(await resolveBzStorageDir(portBad, pluginDir('bz'))).toBe(`${pluginDir('bz')}/storage`)
  })

  it('bz 适配器同步数据目下所有 JSON（不含保险库密文与隐藏文件）', async () => {
    const dir = `${pluginDir('bz')}/storage`
    const port = new MemoryPort({
      [`${dir}/memo.json`]: JSON.stringify([{ id: 'm1', text: '记一下' }]),
      [`${dir}/favorites.json`]: JSON.stringify([{ id: 'f1', title: '收藏' }]),
      [`${dir}/.ENCRYPT/.safe.enc`]: 'cipher',
      [`${dir}/.hidden.json`]: '{}',
      [`${dir}/notes.md`]: '# not json',
    })
    const sets = await createBzAdapter(pluginDir).detect(port, CONFIG)
    expect(sets.map((s) => s.key).sort()).toEqual(['bz:favorites.json', 'bz:memo.json'])
    const memo = sets.find((s) => s.key === 'bz:memo.json')!
    expect(memo.path).toBe(`${dir}/memo.json`)
    expect(memo.records.get('memo.json')).toEqual({ $items: [{ id: 'm1', text: '记一下' }] })
  })

  it('bz Review / Home 适配器按插件目录解析并读写', async () => {
    const reviewDir = 'bz-review/storage'
    const port = new MemoryPort({
      [`${pluginDir('bz-review')}/data.json`]: JSON.stringify({ storagePath: reviewDir }),
      [`${reviewDir}/review.json`]: JSON.stringify([{ key: 'note1', title: '卡', updatedAt: '2027-01-01T00:00:00Z' }]),
      [`${pluginDir('bz-home')}/data.json`]: JSON.stringify({ copies: [{ id: 'c1', name: '默认' }] }),
    })
    const reviewSets = await createReviewAdapter(pluginDir).detect(port, CONFIG)
    expect(reviewSets.map((s) => s.key)).toEqual(['bz-review:review.json'])
    const homeSets = await createHomeAdapter(pluginDir).detect(port, CONFIG)
    expect(homeSets.map((s) => s.key)).toEqual(['bz-home:data.json'])
    // 写回保持数组 / 对象原貌
    const adapter = createHomeAdapter(pluginDir)
    await adapter.write(port, homeSets[0]!, new Map([['data.json', { copies: [{ id: 'c1', name: '改名' }] }]]), ['data.json'])
    expect(JSON.parse(utf8Decode(await port.read(`${pluginDir('bz-home')}/data.json`)))).toEqual({ copies: [{ id: 'c1', name: '改名' }] })
    const reviewAdapter = createReviewAdapter(pluginDir)
    await reviewAdapter.write(port, reviewSets[0]!, new Map([['review.json', { $items: [{ key: 'note1', title: '改过' }] }]]), ['review.json'])
    expect(JSON.parse(utf8Decode(await port.read(`${reviewDir}/review.json`)))).toEqual([{ key: 'note1', title: '改过' }])
  })
})

describe('引擎：分插件开关门控与保险库放行', () => {
  it('关掉某插件后该插件数据不进同步清单；重新打开恢复；其它插件不受影响', async () => {
    const bzDir = `${pluginDir('bz')}/storage`
    const port = new MemoryPort({
      [`${bzDir}/memo.json`]: JSON.stringify([{ id: 'm1', text: 'memo' }]),
      [`${pluginDir('bz-home')}/data.json`]: JSON.stringify({ copies: [] }),
    })
    const settings = defaultSettings('dev-a')
    settings.syncBillData = true
    settings.pluginDataSync = { ...defaultPluginDataSync(), bz: false }
    const engine = makeEngine(port, settings)
    await engine.scanAll()
    let data = engine.manifest().data
    expect(data['bz:memo.json']).toBeUndefined()
    expect(data['bz-home:data.json']).toBeDefined()

    settings.pluginDataSync = defaultPluginDataSync()
    await engine.scanAll()
    data = engine.manifest().data
    expect(data['bz:memo.json']).toBeDefined()
  })

  it('保险库默认关闭不进清单；打开后 .ENCRYPT 密文以文件形式参与同步，关回去不产生删除', async () => {
    const bzDir = `${pluginDir('bz')}/storage`
    const safePath = `${bzDir}/.ENCRYPT/.abc.enc`
    const port = new MemoryPort({
      [`${bzDir}/memo.json`]: JSON.stringify([{ id: 'm1' }]),
      [safePath]: 'cipher-bytes',
      [`${bzDir}/.ENCRYPT/.safe.enc`]: '{"v":1}',
    })
    const settings = defaultSettings('dev-a')
    settings.syncBillData = true
    const engine = makeEngine(port, settings)
    await engine.scanAll()
    expect(engine.manifest().files[safePath]).toBeUndefined()
    expect(engine.manifest().files[`${bzDir}/memo.json`]).toBeUndefined() // 是数据集合，不是普通文件

    settings.syncSafeVault = true
    await engine.scanAll()
    expect(engine.manifest().files[safePath]?.deleted).toBeFalsy()
    expect(engine.manifest().files[`${bzDir}/.ENCRYPT/.safe.enc`]?.hash).toBeTruthy()

    // 关回去：暂停语义——基线保留在清单里，不向对端传播删除
    settings.syncSafeVault = false
    await engine.scanAll()
    const meta = engine.manifest().files[safePath]
    expect(meta).toBeDefined()
    expect(meta?.deleted).toBeFalsy()
  })
})

describe('路径放行规则', () => {
  it('allowPaths 只豁免配置目录与点前缀，仍拦截临时物 / 数据根', () => {
    const opts = { configDir: CONFIG, dataRoot: 'bz-sync', allowPaths: [`${CONFIG}/plugins/bz/storage/.ENCRYPT`] }
    expect(shouldIgnore(`${CONFIG}/plugins/bz/storage/.ENCRYPT/.abc.enc`, opts)).toBe(false)
    expect(shouldIgnore(`${CONFIG}/plugins/bz/storage/memo.json`, opts)).toBe(true)
    expect(shouldIgnore(`${CONFIG}/plugins/bz/storage/.ENCRYPT/.abc.enc.tmp`, opts)).toBe(true)
    expect(shouldIgnore(`${CONFIG}/plugins/bz/storage/.ENCRYPT/.abc.enc`, { configDir: CONFIG })).toBe(true)
  })
})

describe('JsonDocAdapter 写入与 utf8 工具', () => {
  it('utf8 编解码自检', () => {
    expect(utf8Decode(utf8Encode('保险库'))).toBe('保险库')
  })
})
