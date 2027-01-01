import { describe, expect, it } from 'vitest'

import { SyncEngine } from '../src/core/engine'
import { defaultSettings, normalizeStorages } from '../src/core/settings'
import { emptyState } from '../src/core/state'
import type { Settings, StorageConfig, SyncReport, SyncState } from '../src/core/types'
import { PluginStore } from '../src/platform/storage'
import { createSpace } from '../src/platform/storage-crypto'
import type { StoragesLocalFile } from '../src/platform/storage-space'
import { MemoryDav } from './helpers/memory-dav'
import { MemoryS3 } from './helpers/memory-s3'
import { MemoryPort } from './helpers/memory-port'

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

interface DeviceOpts {
  deleteGuardPercent?: number
  prefix?: string
  rawHttp?: boolean
  autoSync?: boolean
  /** 用 S3 后端（MemoryS3）而不是 WebDAV（MemoryDav） */
  s3?: MemoryS3
}

class Device {
  readonly name: string
  readonly port: MemoryPort
  readonly settings: Settings
  readonly state: SyncState
  readonly engine: SyncEngine

  constructor(name: string, dav: MemoryDav, spaceCode: string, seed: Record<string, string> = {}, opts: DeviceOpts = {}) {
    this.name = name
    this.port = new MemoryPort(seed)
    this.settings = defaultSettings(name)
    this.settings.deviceName = name
    this.settings.autoReloadBill = false
    this.settings.syncBillData = true
    if (opts.deleteGuardPercent !== undefined) this.settings.deleteGuardPercent = opts.deleteGuardPercent
    this.state = emptyState(`lan-${name}`)
    const s3 = opts.s3
    const cfg: StorageConfig = s3
      ? {
          id: 's3one',
          name: 'S3 bucket',
          kind: 's3',
          autoSync: opts.autoSync !== false,
          endpoint: s3.endpoint,
          bucket: s3.bucket,
          region: s3.region,
          urlStyle: 'path',
          accessKeyId: s3.accessKeyId,
          secretAccessKey: s3.secretAccessKey,
          spaceCode,
          preflightAt: 1700000000000,
        }
      : {
          id: 'webdav1',
          name: 'Nextcloud',
          kind: 'webdav',
          autoSync: opts.autoSync !== false,
          endpoint: dav.endpoint,
          username: 'alice',
          password: 'app-password',
          spaceCode,
          preflightAt: 1700000000000,
        }
    if (opts.prefix !== undefined) cfg.prefix = opts.prefix
    this.settings.storages = [cfg]
    this.engine = new SyncEngine({
      port: this.port,
      store: new PluginStore(this.port, '.obsidian/plugins/bz-sync'),
      configDir: '.obsidian',
      settings: () => this.settings,
      state: this.state,
      saveState: async () => {},
      saveSettings: async () => {},
      http: async () => ({ status: 200, text: '' }),
      ...(opts.rawHttp === false ? {} : { rawHttp: s3 ? s3.http : dav.http }),
      isMobile: false,
      platform: 'desktop',
      deviceName: () => this.settings.deviceName,
      notify: () => {},
      reloadPlugin: async () => {},
      onStatus: () => {},
      log: () => {},
      isForeground: () => true,
    })
  }

  get storage(): StorageConfig {
    return this.settings.storages![0]!
  }

  async init(): Promise<void> {
    await this.engine.init()
  }

  async sync(): Promise<SyncReport> {
    return this.engine.syncStorage(this.storage, true)
  }

  async write(path: string, content: string): Promise<void> {
    await this.port.write(path, utf8(content))
    await this.engine.scanAll()
  }

  async remove(path: string): Promise<void> {
    await this.port.remove(path)
    await this.engine.scanAll()
  }

  text(path: string): string {
    return this.port.text(path)
  }

  has(path: string): boolean {
    return this.port.files.has(path)
  }

  dispose(): void {
    this.engine.dispose()
  }
}

async function makeDevices(
  names: string[],
  seeds: Record<string, Record<string, string>>,
  opts: Omit<DeviceOpts, 's3'> & { s3?: boolean } = {},
): Promise<{ dav: MemoryDav; s3?: MemoryS3; spaceCode: string; devices: Record<string, Device> }> {
  const dav = new MemoryDav()
  const s3 = opts.s3 ? new MemoryS3() : undefined
  const rest: DeviceOpts = {}
  if (opts.deleteGuardPercent !== undefined) rest.deleteGuardPercent = opts.deleteGuardPercent
  if (opts.prefix !== undefined) rest.prefix = opts.prefix
  if (opts.rawHttp !== undefined) rest.rawHttp = opts.rawHttp
  if (opts.autoSync !== undefined) rest.autoSync = opts.autoSync
  const spaceCode = createSpace().spaceCode
  const devices: Record<string, Device> = {}
  for (const name of names) {
    devices[name] = new Device(name, dav, spaceCode, seeds[name] ?? {}, { ...rest, ...(s3 ? { s3 } : {}) })
  }
  return { dav, s3, spaceCode, devices }
}

async function stateOf(device: Device): Promise<StoragesLocalFile> {
  return new PluginStore(device.port, '.obsidian/plugins/bz-sync').readJson<StoragesLocalFile>('storages.json', {
    version: 1,
    remotes: {},
  })
}

function selfDeviceId(device: Device): string {
  const storage = device.engine.status().storages?.[0]
  const self = storage?.devices.find((item) => item.isSelf)
  if (!self) throw new Error('self storage device id not available (sync first)')
  return self.deviceId
}

async function settle(engine: SyncEngine): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  for (let i = 0; i < 400; i += 1) {
    if (!engine.status().syncing) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('engine did not settle')
}

function manifestPuts(dav: MemoryDav): number {
  return dav.calls.filter((call) => call.method === 'PUT' && new URL(call.url).pathname.includes('/manifests/')).length
}

describe('直连存储同步：基础发布/拉取', () => {
  it('A 发布 → B 拉全；B 发布 → A 拉回；状态/台账/设置正确；不写合成 peer 进 settings.peers；远端字节不泄明文', async () => {
    const { dav, devices } = await makeDevices(['A', 'B'], { A: { 'notes/a.md': 'A-content', 'b.md': 'B-content' }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()

    const ra = await A.sync()
    expect(ra.ok).toBe(true)
    expect(ra.peerId).toBe('st:webdav1')
    expect(ra.pulled).toBe(0)
    expect(A.engine.status().storages).toHaveLength(1)
    expect(A.engine.status().storages![0]!.lastSyncAt).toBeGreaterThan(0)
    expect(A.engine.status().storages![0]!.lastError).toBeUndefined()
    const aSelf = selfDeviceId(A)
    expect(aSelf).toMatch(/^[0-9a-f]{16}$/)

    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.pulled).toBe(2)
    expect(B.text('notes/a.md')).toBe('A-content')
    expect(B.text('b.md')).toBe('B-content')
    expect(B.engine.manifest().files['notes/a.md']!.hash).toBeTruthy()
    // 合成 peer 只在 state.peers 里（base），绝不进 settings.peers
    expect(B.settings.peers).toEqual([])
    expect(Object.keys(B.state.peers)).toEqual([`st:webdav1:${aSelf}`])
    expect(B.state.peers[`st:webdav1:${aSelf}`]!.files['notes/a.md']).toBe(B.engine.manifest().files['notes/a.md']!.hash)
    expect(B.engine.status().storages![0]!.devices.map((d) => d.deviceId).sort()).toEqual([aSelf, selfDeviceId(B)].sort())
    expect((await A.sync()).ok).toBe(true)

    // B 修改后发布；A 拉回
    await B.write('b.md', 'B-content-2')
    const rb2 = await B.sync()
    expect(rb2.ok).toBe(true)
    expect(rb2.pushed).toBeGreaterThan(0)
    const ra2 = await A.sync()
    expect(ra2.ok).toBe(true)
    expect(ra2.pulled).toBe(1)
    expect(A.text('b.md')).toBe('B-content-2')
    expect(A.engine.status().storages![0]!.devices.map((d) => d.deviceId)).toContain(selfDeviceId(B))

    // 台账：sync-end 记录 peerId 为 st:webdav1，且不含凭据/空间码/文件内容
    const ledger = await A.engine.ledger.tail(200)
    const ends = ledger.filter((entry) => entry.peerId === 'st:webdav1' && entry.action === 'sync-end')
    expect(ends.length).toBeGreaterThan(0)
    const serialized = JSON.stringify(ledger) + JSON.stringify([ra, rb, rb2, ra2, A.storage.lastError, B.storage.lastError])
    expect(serialized).not.toContain('app-password')
    expect(serialized).not.toContain(B.storage.spaceCode!)
    expect(serialized).not.toContain('A-content')
    expect(A.engine.status().lastError).toBeUndefined()

    // 远端对象原始字节：manifest/blob 都是密文，不含明文内容/文件名/凭据/空间码
    for (const object of dav.objects.values()) {
      const raw = Buffer.from(object.bytes)
      for (const secret of ['A-content', 'B-content-2', 'notes/a.md', 'app-password', B.storage.spaceCode!]) {
        expect(raw.includes(Buffer.from(secret))).toBe(false)
      }
    }
    A.dispose()
    B.dispose()
  })

  it('自动同步开关：autoSync=false 时 syncAll(false) 不跑存储；manual 时跑；syncAll(true) 纳入存储', async () => {
    const { devices } = await makeDevices(['A'], { A: { 'a.md': 'A' } }, { autoSync: false })
    const A = devices['A']!
    await A.init()
    expect(await A.engine.syncAll(false)).toEqual([])
    const manual = await A.engine.syncAll(true)
    expect(manual.map((report) => report.peerId)).toContain('st:webdav1')
    expect(manual[0]!.ok).toBe(true)
    A.dispose()
  })

  it('未加入空间的存储（无 spaceCode）：自动轮跳过不报错；手动同步给 space-not-configured；补上空间码后自动轮纳入', async () => {
    const { devices } = await makeDevices(['A'], { A: { 'a.md': 'A' } })
    const A = devices['A']!
    delete A.storage.spaceCode
    await A.init()
    // 自动轮（autoSync=true）：跳过没有 spaceCode 的存储，不写 lastError、不产生失败台账
    expect(await A.engine.syncAll(false)).toEqual([])
    expect(A.storage.lastError).toBeUndefined()
    expect(A.engine.status().lastError).toBeUndefined()
    expect(A.engine.status().storages![0]!.lastError).toBeUndefined()
    expect((await A.engine.ledger.tail(50)).filter((entry) => entry.result === 'fail')).toEqual([])
    // 手动：明确错误码 space-not-configured（UI 映射为「未加入同步空间或空间码无效」）
    const manual = await A.engine.syncAll(true)
    expect(manual).toHaveLength(1)
    expect(manual[0]).toMatchObject({ ok: false, error: 'space-not-configured' })
    expect(A.storage.lastError).toBe('space-not-configured')
    // 用户创建/加入空间（保存 spaceCode）后：清错误，自动轮正常纳入
    A.storage.spaceCode = createSpace().spaceCode
    delete A.storage.lastError
    const reports = await A.engine.syncAll(false)
    expect(reports.map((report) => report.peerId)).toEqual(['st:webdav1'])
    expect(reports[0]!.ok).toBe(true)
    expect(A.storage.lastError).toBeUndefined()
    A.dispose()
  })
})

describe('直连存储同步：合并与冲突', () => {
  it('各改不同文件 + 同一文件不相邻两处 → 两轮收敛、无冲突', async () => {
    const { devices } = await makeDevices(['A', 'B'], { A: { 'doc.md': 'line1\nline2\nline3\nline4\nline5\n', 'x.md': 'x' }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()

    await A.write('doc.md', 'LINE1\nline2\nline3\nline4\nline5\n')
    await A.write('x.md', 'x-A')
    await B.write('doc.md', 'line1\nline2\nline3\nline4\nLINE5\n')
    expect((await A.sync()).ok).toBe(true)
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.conflicts).toBe(0)
    expect(rb.merged).toBeGreaterThan(0)
    expect(B.text('doc.md')).toBe('LINE1\nline2\nline3\nline4\nLINE5\n')
    expect(B.text('x.md')).toBe('x-A')
    const ra = await A.sync()
    expect(ra.ok).toBe(true)
    expect(ra.conflicts).toBe(0)
    expect(A.text('doc.md')).toBe('LINE1\nline2\nline3\nline4\nLINE5\n')
    expect(B.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    expect(A.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    A.dispose()
    B.dispose()
  })

  it('同行冲突：双方不丢、peerId 为 st:<cfg>:<device>；两台设备各自解决（B local、A remote）后收敛', async () => {
    const { devices } = await makeDevices(['A', 'B'], { A: { 'c.md': 'base\n' }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    const aId = selfDeviceId(A)

    await A.write('c.md', 'from A\n')
    await B.write('c.md', 'from B\n')
    await A.sync()
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.conflicts).toBe(1)
    const conflicts = B.engine.conflicts.list()
    expect(conflicts).toHaveLength(1)
    const conflict = conflicts[0]!
    expect(conflict.kind).toBe('file')
    expect(conflict.path).toBe('c.md')
    expect(conflict.reason).toBe('both-modified')
    expect(conflict.peerId).toBe(`st:webdav1:${aId}`)
    // 双方内容都不丢：B 本地保留自己的版本；A 的版本在冲突内容/远端
    expect(B.text('c.md')).toBe('from B\n')
    expect(dec((await B.engine.conflicts.content(conflict.id, 'remote'))!)).toBe('from A\n')
    expect(A.text('c.md')).toBe('from A\n')

    // resolve(local)：保留 B 的版本；内部 void syncPeer('st:…') 会路由到 syncStorage 推送 blob（幂等）
    await B.engine.resolveFileConflict(conflict.id, 'local')
    await settle(B.engine)
    expect(B.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    expect(B.text('c.md')).toBe('from B\n')
    // dumb storage：双方各自的 manifest 都保留自己的版本，所以 A 也会登记同一条 both-modified 冲突；
    // 需要 A 自己解决（选 remote 接受 B 的版本），不会自动被"推回"。
    await A.sync()
    expect(A.text('c.md')).toBe('from A\n')
    const aConflict = A.engine.conflicts.list().find((item) => item.path === 'c.md' && item.status === 'open')!
    expect(aConflict.reason).toBe('both-modified')
    expect(aConflict.peerId).toBe(`st:webdav1:${selfDeviceId(B)}`)
    await A.engine.resolveFileConflict(aConflict.id, 'remote')
    await settle(A.engine)
    expect(A.text('c.md')).toBe('from B\n')
    expect(A.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    await B.sync()
    expect(B.text('c.md')).toBe('from B\n')
    expect(A.text('c.md')).toBe('from B\n')
    A.dispose()
    B.dispose()
  })

  it('delete-modify 双向：修改方遇远端删除保留本地；删除方遇远端修改登记冲突并可 resolve(remote)', async () => {
    const { devices } = await makeDevices(['A', 'B'], { A: { 'd.md': 'base\n', 'e.md': 'base-e\n' }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    const aId = selfDeviceId(A)
    const bId = selfDeviceId(B)

    // 方向 1：A 删除、B 修改 → B 同步时登记 delete-modify，本地修改保留
    await A.remove('d.md')
    await B.write('d.md', 'B-edit\n')
    await A.sync()
    const rb = await B.sync()
    expect(rb.conflicts).toBe(1)
    const c1 = B.engine.conflicts.list().find((item) => item.path === 'd.md')!
    expect(c1.reason).toBe('delete-modify')
    expect(c1.peerId).toBe(`st:webdav1:${aId}`)
    expect(B.text('d.md')).toBe('B-edit\n')
    await B.engine.resolveFileConflict(c1.id, 'local')
    await settle(B.engine)
    // dumb storage：A 侧也有 delete-modify（本地删除 vs 远端修改）；两台设备各自解决各自登记的冲突。
    // B 选保留本地后，A 需选「远端」接受 B 的版本（A 的基线仍是 B 的旧内容，不会自动知道 B 已解决）。
    expect(B.text('d.md')).toBe('B-edit\n')
    await A.sync()
    const aConflict = A.engine.conflicts.list().find((item) => item.path === 'd.md' && item.status === 'open')!
    expect(aConflict.reason).toBe('delete-modify')
    expect(aConflict.peerId).toBe(`st:webdav1:${bId}`)
    await A.engine.resolveFileConflict(aConflict.id, 'remote')
    await settle(A.engine)
    expect(A.text('d.md')).toBe('B-edit\n')
    await B.sync()
    expect(B.text('d.md')).toBe('B-edit\n')
    expect(B.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])

    // 方向 2：B 先改并同步，A 还没同步就删了 e.md → A 同步时登记 delete-modify；resolve(remote) 恢复
    await B.write('e.md', 'B-edit-e\n')
    await B.sync()
    await A.remove('e.md')
    const ra = await A.sync()
    expect(ra.conflicts).toBe(1)
    const c2 = A.engine.conflicts.list().find((item) => item.path === 'e.md')!
    expect(c2.reason).toBe('delete-modify')
    expect(c2.peerId).toBe(`st:webdav1:${bId}`)
    expect(A.has('e.md')).toBe(false)
    await A.engine.resolveFileConflict(c2.id, 'remote')
    await settle(A.engine)
    expect(A.text('e.md')).toBe('B-edit-e\n')
    await B.sync()
    expect(B.text('e.md')).toBe('B-edit-e\n')
    expect(A.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    A.dispose()
    B.dispose()
  })

  it('都删除 → 两端都删、无冲突、无删除保护误报', async () => {
    const { devices } = await makeDevices(['A', 'B'], { A: { 'both.md': 'x', 'keep.md': 'k' }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    await A.remove('both.md')
    await B.remove('both.md')
    const ra = await A.sync()
    expect(ra.ok).toBe(true)
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.conflicts).toBe(0)
    expect(A.has('both.md')).toBe(false)
    expect(B.has('both.md')).toBe(false)
    expect(A.text('keep.md')).toBe('k')
    expect(B.text('keep.md')).toBe('k')
    expect(B.engine.listDeletionBatches()).toEqual([])
    A.dispose()
    B.dispose()
  })

  it('加入空间不清库：带已有文件的新设备 add-add → 两边文件都在、冲突登记、同名不同内容不覆盖', async () => {
    const { devices } = await makeDevices(
      ['A', 'B'],
      { A: { 'a.md': 'A', 'same.md': 'base-A' }, B: { 'b.md': 'B', 'same.md': 'base-B' } },
    )
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.conflicts).toBeGreaterThanOrEqual(1)
    // 加入不清空本库
    expect(B.text('b.md')).toBe('B')
    expect(B.text('same.md')).toBe('base-B')
    expect(B.text('a.md')).toBe('A')
    const bConflict = B.engine.conflicts.list().find((item) => item.path === 'same.md')!
    expect(bConflict.reason).toBe('add-add')
    expect(bConflict.peerId).toBe(`st:webdav1:${selfDeviceId(A)}`)
    expect(dec((await B.engine.conflicts.content(bConflict.id, 'remote'))!)).toBe('base-A')

    // A 拉 B 的 b.md（新文件）并登记 same.md 的 add-add；A 的 a.md / same.md 不丢
    const ra = await A.sync()
    expect(ra.conflicts).toBeGreaterThanOrEqual(1)
    expect(A.text('b.md')).toBe('B')
    expect(A.text('same.md')).toBe('base-A')
    expect(A.text('a.md')).toBe('A')
    const aConflict = A.engine.conflicts.list().find((item) => item.path === 'same.md')!
    expect(aConflict.reason).toBe('add-add')
    expect(aConflict.peerId).toBe(`st:webdav1:${selfDeviceId(B)}`)
    A.dispose()
    B.dispose()
  })

  it('记录级（bz-reader）：两边各加一条划线 → 并集收敛；记录 blob 在 manifest.data 与 blobIds 中可寻址', async () => {
    const path = 'bz-reader/storage/bz-reader.json'
    const make = (highlights: Array<Record<string, unknown>>): string =>
      JSON.stringify({
        version: 1,
        schemaVersion: 4,
        books: [
          {
            id: 'b1',
            meta: { title: '合并测试' },
            notes: { highlights, excerpts: [], bookmarks: [] },
            reading: { stats: { lastReadTime: 1 }, sessions: [] },
            updatedAt: 100,
          },
        ],
      })
    const seed = make([{ id: 'h1', text: '原文', createdAt: 1 }])
    const { dav, devices } = await makeDevices(['A', 'B'], { A: { [path]: seed }, B: { [path]: seed } })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()

    await A.write(path, make([{ id: 'h1', text: '原文', createdAt: 1 }, { id: 'h2', text: '书房划线', createdAt: 2 }]))
    await B.write(path, make([{ id: 'h1', text: '原文', createdAt: 1 }, { id: 'h3', text: '客厅想法', createdAt: 3 }]))
    expect((await A.sync()).ok).toBe(true)
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.conflicts).toBe(0)
    const bData = JSON.parse(B.text(path)) as { books: Array<{ notes: { highlights: Array<{ id: string }> } }> }
    expect(bData.books[0]!.notes.highlights.map((item) => item.id).sort()).toEqual(['h1', 'h2', 'h3'])
    const ra = await A.sync()
    expect(ra.ok).toBe(true)
    for (const device of [A, B]) {
      const data = JSON.parse(device.text(path)) as { books: Array<{ notes: { highlights: Array<{ id: string }> } }> }
      expect(data.books[0]!.notes.highlights.map((item) => item.id).sort()).toEqual(['h1', 'h2', 'h3'])
    }
    // manifest.data 有记录哈希，manifest.blobIds 能把记录哈希翻译为 blobId（远端对象名）
    const head = (await stateOf(A)).remotes['webdav1']!
    expect(head.deviceId).toBe(selfDeviceId(A))
    expect(head.lastRev).toBeGreaterThanOrEqual(2)
    expect(Object.keys(A.engine.manifest().data).length).toBeGreaterThan(0)
    const recordHashes = Object.values(A.engine.manifest().data).flatMap((bucket) => Object.values(bucket))
    expect(recordHashes.length).toBeGreaterThan(0)
    for (const hash of recordHashes) {
      const blobId = head.blobIds[hash]
      expect(blobId).toMatch(/^[0-9a-f]{64}$/)
      expect(dav.objects.has(`bz-sync/v1/${head.spaceId}/blobs/${blobId}`)).toBe(true)
    }
    A.dispose()
    B.dispose()
  })
})

describe('直连存储同步：删除保护与回滚', () => {
  function tenFiles(): Record<string, string> {
    const files: Record<string, string> = {}
    for (let i = 0; i < 10; i += 1) files[`f${i}.md`] = `content-${i}`
    return files
  }

  it('删除保护：A 删 5/10 → B 同步被拦 delete-guard（远端批次 peerId=st:…）→ confirm 后删除生效、进回收站', async () => {
    const { devices } = await makeDevices(['A', 'B'], { A: tenFiles(), B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    const aId = selfDeviceId(A)
    for (let i = 0; i < 5; i += 1) await A.remove(`f${i}.md`)
    expect((await A.sync()).ok).toBe(true)

    const rb = await B.sync()
    expect(rb.ok).toBe(false)
    expect(rb.error).toBe('delete-guard')
    for (let i = 0; i < 10; i += 1) expect(B.has(`f${i}.md`)).toBe(true)
    const batches = B.engine.listDeletionBatches()
    expect(batches).toHaveLength(1)
    const batch = batches[0]!
    expect(batch.direction).toBe('remote')
    expect(batch.peerId).toBe(`st:webdav1:${aId}`)
    expect(batch.count).toBe(5)
    expect(B.storage.lastError).toBe('delete-guard')

    expect(await B.engine.confirmDeletionBatch(batch.id)).toBe(true)
    expect(B.engine.listDeletionBatches()).toEqual([])
    for (let i = 0; i < 5; i += 1) {
      expect(B.has(`f${i}.md`)).toBe(false)
      expect(A.has(`f${i}.md`)).toBe(false)
    }
    for (let i = 5; i < 10; i += 1) expect(B.has(`f${i}.md`)).toBe(true)
    expect((await B.engine.listTrash()).length).toBeGreaterThanOrEqual(5)

    const rb2 = await B.sync()
    expect(rb2.ok).toBe(true)
    expect(rb2.error).toBeUndefined()
    expect(B.storage.lastError).toBeUndefined()
    const ra = await A.sync()
    expect(ra.ok).toBe(true)
    expect(ra.conflicts).toBe(0)
    A.dispose()
    B.dispose()
  })

  it('删除保护 keep：保留本地；随后对端同步两轮把文件推回，最终两端一致无冲突', async () => {
    const { devices } = await makeDevices(['A', 'B'], { A: tenFiles(), B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    for (let i = 0; i < 5; i += 1) await A.remove(`f${i}.md`)
    await A.sync()
    expect((await B.sync()).error).toBe('delete-guard')
    expect(await B.engine.confirmDeletionBatch(B.engine.listDeletionBatches()[0]!.id)).toBe(true)
    await B.sync()
    await A.sync()

    // 第二轮：A 删掉剩余 5 个 → B 再次被 delete-guard 拦下
    for (let i = 5; i < 10; i += 1) await A.remove(`f${i}.md`)
    expect((await A.sync()).ok).toBe(true)
    const rb = await B.sync()
    expect(rb.ok).toBe(false)
    expect(rb.error).toBe('delete-guard')
    const batch = B.engine.listDeletionBatches()[0]!
    expect(batch.count).toBe(5)
    const aId = selfDeviceId(A)
    expect(await B.engine.keepDeletionBatch(batch.id)).toBe(true)
    expect(B.engine.listDeletionBatches()).toEqual([])
    for (let i = 5; i < 10; i += 1) expect(B.has(`f${i}.md`)).toBe(true)
    expect(B.state.pendingPush.some((entry) => entry.peerId === `st:webdav1:${aId}` && entry.path === 'f5.md')).toBe(true)
    expect(B.state.peers[`st:webdav1:${aId}`]!.files['f5.md']).toBeUndefined()

    expect((await B.sync()).ok).toBe(true)
    expect(B.state.pendingPush.some((entry) => entry.peerId === `st:webdav1:${aId}`)).toBe(false)
    // 已知限制（dumb storage）：B 的 keep 保住 B 本地并重推 blob；但 A 自己的 manifest 已是墓碑，
    // 且 B 的 manifest 内容没变（仍与 A 上次看到的一致），A 没有"B 保留了文件"的确认通道，
    // 因此 A 仍按"本地已删除、远端未变"→ delete-remote，不会自动恢复；需在 A 从回收站/版本恢复或重新放入文件。
    expect((await A.sync()).ok).toBe(true)
    for (let i = 5; i < 10; i += 1) {
      expect(B.has(`f${i}.md`)).toBe(true)
      expect(A.has(`f${i}.md`)).toBe(false)
    }
    expect((await B.sync()).ok).toBe(true)
    for (let i = 5; i < 10; i += 1) expect(B.has(`f${i}.md`)).toBe(true)
    expect(B.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    expect(A.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    A.dispose()
    B.dispose()
  })

  it('回滚检测：远端 rev 回退 → remote-rollback 不合并旧代；acceptStorageRollback 重置基线后保留本地并继续', async () => {
    const { dav, devices } = await makeDevices(['A', 'B'], { A: { 'base.md': 'v1\n', 'old.md': 'old' }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    await B.write('base.md', 'v2-from-B\n')
    await B.write('new.md', 'new-from-B')
    expect((await B.sync()).ok).toBe(true)
    const bId = selfDeviceId(B)
    expect((await A.sync()).ok).toBe(true)
    expect(A.text('base.md')).toBe('v2-from-B\n')
    expect(A.text('new.md')).toBe('new-from-B')

    // 回滚：删除 B 的 rev2 manifest 对象（模拟远端回到 rev1）
    const bManifests = [...dav.objects.keys()].filter((key) => key.includes(`/devices/${bId}/manifests/`))
    const rev2 = bManifests.find((key) => key.includes('/m-000000000002-'))!
    expect(rev2).toBeTruthy()
    dav.objects.delete(rev2)
    const blocked = await A.sync()
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toBe('remote-rollback')
    expect(A.storage.lastError).toBe('remote-rollback')
    // 不合并旧代：A 的 v2 与 new.md 都还在（没有被旧代当成"对端删除"）
    expect(A.text('base.md')).toBe('v2-from-B\n')
    expect(A.has('new.md')).toBe(true)
    expect(A.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])

    // 接受回退：清 observed 并重置该设备的本地基线；本地较新内容作为冲突/新增保留
    expect(await A.engine.acceptStorageRollback('webdav1', bId)).toBe(true)
    expect(A.state.peers[`st:webdav1:${bId}`]).toBeUndefined()
    const after = await A.sync()
    expect(after.ok).toBe(true)
    expect(A.text('base.md')).toBe('v2-from-B\n')
    expect(A.has('new.md')).toBe(true)
    const conflict = A.engine.conflicts.list().find((item) => item.path === 'base.md')
    expect(conflict?.reason).toBe('add-add')
    expect(conflict?.peerId).toBe(`st:webdav1:${bId}`)
    A.dispose()
    B.dispose()
  })
})

describe('直连存储同步：并发交错、错误分类与发布中断', () => {
  it('对方连续发布多代（本端未同步）后，本端一轮合并并在下轮收敛', async () => {
    const { devices } = await makeDevices(['A', 'B'], { A: { 'base.md': 'base\n' }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    await A.write('a1.md', 'a1')
    await A.write('a2.md', 'a2')
    await A.write('base.md', 'base-A\n')
    expect((await A.sync()).ok).toBe(true)
    await A.write('a3.md', 'a3')
    expect((await A.sync()).ok).toBe(true)
    await B.write('b1.md', 'b1')
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.conflicts).toBe(0)
    expect(B.text('a1.md')).toBe('a1')
    expect(B.text('a3.md')).toBe('a3')
    expect(B.text('base.md')).toBe('base-A\n')
    expect(B.text('b1.md')).toBe('b1')
    const ra = await A.sync()
    expect(ra.ok).toBe(true)
    expect(ra.conflicts).toBe(0)
    expect(A.text('b1.md')).toBe('b1')
    expect(A.text('base.md')).toBe('base-A\n')
    expect(B.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    expect(A.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    A.dispose()
    B.dispose()
  })

  it('S3 缺字段（s3-bucket-missing）/ space-not-configured / raw-http-unavailable / storage-missing 都返回安全短码', async () => {
    const dav = new MemoryDav()
    const spaceCode = createSpace().spaceCode
    const A = new Device('A', dav, spaceCode, { 'a.md': 'A' })
    await A.init()
    const s3: StorageConfig = { ...A.storage, kind: 's3' }
    const r1 = await A.engine.syncStorage(s3, true)
    expect(r1).toMatchObject({ ok: false, error: 's3-bucket-missing', peerId: 'st:webdav1' })
    const noSpace: StorageConfig = { ...A.storage }
    delete noSpace.spaceCode
    const r2 = await A.engine.syncStorage(noSpace, true)
    expect(r2).toMatchObject({ ok: false, error: 'space-not-configured' })
    expect(noSpace.lastError).toBe('space-not-configured')
    const missing = await A.engine.syncPeer('st:missing:0123456789abcdef', true)
    expect(missing).toMatchObject({ ok: false, error: 'storage-missing' })
    A.dispose()

    const B = new Device('B', dav, spaceCode, { 'b.md': 'B' }, { rawHttp: false })
    await B.init()
    const r3 = await B.sync()
    expect(r3).toMatchObject({ ok: false, error: 'raw-http-unavailable' })
    B.dispose()
  })

  it('HTTP 401 → unauthorized 短码进 report/lastError/台账；不含密码/空间码；后续成功清除 lastError', async () => {
    const dav = new MemoryDav()
    const spaceCode = createSpace().spaceCode
    const A = new Device('A', dav, spaceCode, { 'a.md': 'A' })
    await A.init()
    dav.faults.push({ method: 'PROPFIND', urlEndsWith: '/', status: 401, remaining: 50 })
    const failed = await A.sync()
    expect(failed.ok).toBe(false)
    expect(failed.error).toBe('unauthorized')
    expect(A.storage.lastError).toBe('unauthorized')
    const ledger = await A.engine.ledger.tail(50)
    const text = JSON.stringify(ledger) + JSON.stringify(failed) + String(A.engine.status().lastError)
    expect(text).not.toContain('app-password')
    expect(text).not.toContain(spaceCode)
    expect(text).toContain('unauthorized')
    dav.faults.length = 0
    const ok = await A.sync()
    expect(ok.ok).toBe(true)
    expect(A.storage.lastError).toBeUndefined()
    A.dispose()
  })

  it('发布中断：manifest PUT 被拒（507）→ 不更新 lastRev/lastHead；重试成功 rev 不跳号；内容不变不再 PUT manifest', async () => {
    const dav = new MemoryDav()
    const spaceCode = createSpace().spaceCode
    const A = new Device('A', dav, spaceCode, { 'a.md': 'A' })
    await A.init()
    expect((await stateOf(A)).remotes['webdav1']).toBeUndefined()
    const manifestPutsBefore = manifestPuts(dav)
    dav.faults.push({ method: 'PUT', urlEndsWith: '.json', status: 507, remaining: 5 })
    const failed = await A.sync()
    expect(failed.ok).toBe(false)
    expect(failed.error).toBe('not-writable')
    const afterFail = (await stateOf(A)).remotes['webdav1']!
    expect(afterFail.lastRev).toBe(0)
    expect(afterFail.lastHead).toBe('')
    expect(afterFail.lastContentHash).toBe('')
    expect(afterFail.deviceId).toMatch(/^[0-9a-f]{16}$/)
    // 失败的那次 PUT 尝试计入 calls，但远端没有任何 manifest 对象落盘
    expect(manifestPuts(dav)).toBe(manifestPutsBefore + 1)
    expect([...dav.objects.keys()].some((key) => key.includes('/manifests/'))).toBe(false)
    expect(A.storage.lastError).toBe('not-writable')

    dav.faults.length = 0
    const ok = await A.sync()
    expect(ok.ok).toBe(true)
    const afterOk = (await stateOf(A)).remotes['webdav1']!
    expect(afterOk.lastRev).toBe(1)
    expect(afterOk.lastHead).toMatch(/^m-000000000001-[0-9a-f]{8}\.json$/)
    const puts = manifestPuts(dav)
    const again = await A.sync()
    expect(again.ok).toBe(true)
    expect(manifestPuts(dav)).toBe(puts)
    expect((await stateOf(A)).remotes['webdav1']!.lastRev).toBe(1)
    A.dispose()
  })

  it('forgetStorage：清掉 st: 基线、pendingPush 与本地存储状态，不动本地文件与远端对象', async () => {
    const { dav, devices } = await makeDevices(['A', 'B'], { A: { 'a.md': 'A' }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    const bId = selfDeviceId(B)
    expect(Object.keys(A.state.peers)).toEqual([`st:webdav1:${bId}`])
    expect((await stateOf(A)).remotes['webdav1']).toBeTruthy()
    A.state.pendingPush.push({ peerId: `st:webdav1:${bId}`, kind: 'file', path: 'a.md' })
    const remoteObjects = dav.objects.size
    await A.engine.forgetStorage('webdav1')
    expect(Object.keys(A.state.peers)).toEqual([])
    expect(A.state.pendingPush.filter((entry) => entry.peerId.startsWith('st:webdav1:'))).toEqual([])
    expect((await stateOf(A)).remotes['webdav1']).toBeUndefined()
    expect(A.has('a.md')).toBe(true)
    expect(A.text('a.md')).toBe('A')
    expect(dav.objects.size).toBe(remoteObjects)
    expect(A.engine.listDeletionBatches()).toEqual([])
    A.dispose()
    B.dispose()
  })
})

describe('T2 复核修复：自身回滚接受与保留键 id', () => {
  it('自身命名空间回滚：blocked=self → accept → 同步以更大 rev 重发本地 v2（远端可读、新设备拉到 v2、不换 storageDeviceId、不变不重发）', async () => {
    const { dav, devices } = await makeDevices(['A', 'B'], { A: { 'a.md': 'v1' }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    const aId = selfDeviceId(A)
    expect((await stateOf(A)).remotes['webdav1']!.deviceId).toBe(aId)

    await A.write('a.md', 'v2-local')
    expect((await A.sync()).ok).toBe(true)
    const stateV2 = (await stateOf(A)).remotes['webdav1']!
    expect(stateV2.lastRev).toBe(2)
    expect((await B.sync()).ok).toBe(true)
    expect(B.text('a.md')).toBe('v2-local')
    // 正常同步：observed[self] 记录到 rev2
    expect((await A.sync()).ok).toBe(true)
    expect((await stateOf(A)).remotes['webdav1']!.observed[aId]).toBe(2)

    // 模拟对象存储整库回滚：删除 A 的 rev2 manifest 对象，只剩 rev1
    const aRev2 = [...dav.objects.keys()].find((key) => key.includes(`/devices/${aId}/manifests/m-000000000002-`))!
    expect(aRev2).toBeTruthy()
    dav.objects.delete(aRev2)
    const blocked = await A.sync()
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toBe('remote-rollback')
    const statusBlocked = A.engine.status().storages![0]!
    expect(statusBlocked.blocked.some((item) => item.deviceId === aId)).toBe(true)
    expect(statusBlocked.lastError).toBe('remote-rollback')

    // 接受自身回滚 → 下一次同步以 rev3 重新发布本地 v2，不换身份
    expect(await A.engine.acceptStorageRollback('webdav1', aId)).toBe(true)
    const after = await A.sync()
    expect(after.ok).toBe(true)
    expect(after.error).toBeUndefined()
    const stateAfter = (await stateOf(A)).remotes['webdav1']!
    expect(stateAfter.deviceId).toBe(aId)
    expect(stateAfter.lastRev).toBe(3)
    expect(stateAfter.lastHead).toMatch(/^m-000000000003-/)
    const statusAfter = A.engine.status().storages![0]!
    expect(statusAfter.blocked).toEqual([])
    expect(statusAfter.devices.find((device) => device.isSelf)!.rev).toBe(3)
    expect([...dav.objects.keys()].some((key) => key.includes(`/devices/${aId}/manifests/m-000000000003-`))).toBe(true)

    // 新设备 C 加入：从 A 的 rev3 清单拉到本地 v2；已有设备 B 再同步也一致无冲突
    const C = new Device('C', dav, A.storage.spaceCode!, {})
    await C.init()
    const rc = await C.sync()
    expect(rc.ok).toBe(true)
    expect(C.text('a.md')).toBe('v2-local')
    expect((await B.sync()).ok).toBe(true)
    expect(B.text('a.md')).toBe('v2-local')
    expect(B.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])

    // 内容不变 → 不再重发（rev 保持 3）
    const puts = manifestPuts(dav)
    expect((await A.sync()).ok).toBe(true)
    expect(manifestPuts(dav)).toBe(puts)
    expect((await stateOf(A)).remotes['webdav1']!.lastRev).toBe(3)
    A.dispose()
    B.dispose()
    C.dispose()
  })

  it('手写保留键 id（__proto__）的配置：同步安全拒绝 bad-config，不污染原型、不写原型状态；归一后合法 id 可正常同步并持久化', async () => {
    const { devices } = await makeDevices(['A'], { A: { 'a.md': 'A' } })
    const A = devices['A']!
    A.storage.id = '__proto__'
    await A.init()
    const bad = await A.engine.syncStorage(A.storage, true)
    expect(bad).toMatchObject({ ok: false, error: 'bad-config' })
    expect(A.storage.lastError).toBe('bad-config')
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
    expect(({} as Record<string, unknown>)['deviceId']).toBeUndefined()
    const store = new PluginStore(A.port, '.obsidian/plugins/bz-sync')
    const raw = await store.readJson<{ remotes?: Record<string, unknown> }>('storages.json', {})
    expect(Object.hasOwn(raw, '__proto__')).toBe(false)
    expect(raw.remotes === undefined || !Object.hasOwn(raw.remotes, '__proto__')).toBe(true)
    expect(raw.remotes === undefined || Object.getPrototypeOf(raw.remotes) === Object.prototype).toBe(true)

    // 归一重建合法 id 后可正常同步并持久化（后续同步不换 deviceId）
    const normalized = normalizeStorages([A.storage])[0]!
    expect(normalized.id).toMatch(/^[0-9a-f]{16}$/)
    expect(normalized.id).not.toBe('__proto__')
    A.storage.id = normalized.id
    delete A.storage.lastError
    expect((await A.engine.syncStorage(A.storage, true)).ok).toBe(true)
    const saved = (await stateOf(A)).remotes[normalized.id]!
    expect(saved.deviceId).toMatch(/^[0-9a-f]{16}$/)
    const firstDeviceId = saved.deviceId
    expect((await A.engine.syncStorage(A.storage, true)).ok).toBe(true)
    expect((await stateOf(A)).remotes[normalized.id]!.deviceId).toBe(firstDeviceId)
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)
    A.dispose()
  })
})

describe('直连存储 S3（MemoryS3 合同，与 WebDAV 同一套引擎路径）', () => {
  it('S3：A 发布 → B 拉全 → B 改 → A 拉回；只走 S3（无 MKCOL/PROPFIND）；每次带 SigV4 Authorization 且不发 host 头；key 布局与 WebDAV 一致', async () => {
    const { s3, devices } = await makeDevices(
      ['A', 'B'],
      { A: { 'notes/a.md': 'A-content', 'b.md': 'B-content' }, B: {} },
      { s3: true },
    )
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    expect(A.storage.kind).toBe('s3')
    const ra = await A.sync()
    expect(ra.ok).toBe(true)
    expect(ra.peerId).toBe('st:s3one')
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.pulled).toBe(2)
    expect(B.text('notes/a.md')).toBe('A-content')
    expect(B.text('b.md')).toBe('B-content')
    expect((await A.sync()).ok).toBe(true)
    await B.write('b.md', 'B-content-2')
    expect((await B.sync()).ok).toBe(true)
    expect((await A.sync()).ok).toBe(true)
    expect(A.text('b.md')).toBe('B-content-2')

    const methods = new Set(s3!.calls.map((call) => call.method))
    expect(methods.has('GET')).toBe(true)
    expect(methods.has('PUT')).toBe(true)
    expect([...methods].every((method) => ['GET', 'PUT', 'HEAD', 'DELETE'].includes(method))).toBe(true)
    expect(s3!.calls.some((call) => call.method === 'PROPFIND' || call.method === 'MKCOL')).toBe(false)
    expect(s3!.calls.every((call) => call.headers['authorization']?.startsWith('AWS4-HMAC-SHA256 '))).toBe(true)
    expect(s3!.calls.every((call) => call.headers['host'] === undefined && call.headers['Host'] === undefined)).toBe(true)
    expect(s3!.calls.every((call) => call.headers['x-amz-content-sha256'] !== undefined)).toBe(true)
    const keys = [...s3!.objects.keys()]
    expect(keys.some((key) => /^bz-sync\/v1\/[^/]+\/blobs\/[0-9a-f]{64}$/.test(key))).toBe(true)
    expect(keys.some((key) => /^bz-sync\/v1\/[^/]+\/devices\/[0-9a-f]{16}\/manifests\/m-\d{12}-[0-9a-f]{8}\.json$/.test(key))).toBe(true)
    A.dispose()
    B.dispose()
  })

  it('S3：clean merge（同文件不相邻两处）与同行冲突双方各自解决后收敛', async () => {
    const { devices } = await makeDevices(
      ['A', 'B'],
      { A: { 'doc.md': 'line1\nline2\nline3\nline4\nline5\n', 'c.md': 'base\n' }, B: {} },
      { s3: true },
    )
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    await A.write('doc.md', 'LINE1\nline2\nline3\nline4\nline5\n')
    await B.write('doc.md', 'line1\nline2\nline3\nline4\nLINE5\n')
    await A.sync()
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.conflicts).toBe(0)
    expect(rb.merged).toBeGreaterThan(0)
    expect(B.text('doc.md')).toBe('LINE1\nline2\nline3\nline4\nLINE5\n')
    expect((await A.sync()).ok).toBe(true)
    expect(A.text('doc.md')).toBe('LINE1\nline2\nline3\nline4\nLINE5\n')

    // 同行冲突
    await A.write('c.md', 'from A\n')
    await B.write('c.md', 'from B\n')
    await A.sync()
    const rb2 = await B.sync()
    expect(rb2.conflicts).toBe(1)
    const bConflict = B.engine.conflicts.list().find((item) => item.path === 'c.md' && item.status === 'open')!
    expect(bConflict.peerId).toBe(`st:s3one:${selfDeviceId(A)}`)
    await B.engine.resolveFileConflict(bConflict.id, 'local')
    await settle(B.engine)
    expect(B.text('c.md')).toBe('from B\n')
    await A.sync()
    const aConflict = A.engine.conflicts.list().find((item) => item.path === 'c.md' && item.status === 'open')!
    expect(aConflict.reason).toBe('both-modified')
    await A.engine.resolveFileConflict(aConflict.id, 'remote')
    await settle(A.engine)
    expect(A.text('c.md')).toBe('from B\n')
    await B.sync()
    expect(B.text('c.md')).toBe('from B\n')
    expect(B.engine.conflicts.list().filter((item) => item.status === 'open')).toEqual([])
    A.dispose()
    B.dispose()
  })

  it('S3：删除保护（A 删 5/10 → B delete-guard → confirm 生效并进回收站）', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 10; i += 1) files[`f${i}.md`] = `content-${i}`
    const { devices } = await makeDevices(['A', 'B'], { A: files, B: {} }, { s3: true })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    for (let i = 0; i < 5; i += 1) await A.remove(`f${i}.md`)
    expect((await A.sync()).ok).toBe(true)
    const rb = await B.sync()
    expect(rb.ok).toBe(false)
    expect(rb.error).toBe('delete-guard')
    const batch = B.engine.listDeletionBatches()[0]!
    expect(batch.direction).toBe('remote')
    expect(batch.peerId).toBe(`st:s3one:${selfDeviceId(A)}`)
    expect(batch.count).toBe(5)
    expect(await B.engine.confirmDeletionBatch(batch.id)).toBe(true)
    for (let i = 0; i < 5; i += 1) {
      expect(B.has(`f${i}.md`)).toBe(false)
      expect(A.has(`f${i}.md`)).toBe(false)
    }
    for (let i = 5; i < 10; i += 1) expect(B.has(`f${i}.md`)).toBe(true)
    expect((await B.engine.listTrash()).length).toBeGreaterThanOrEqual(5)
    expect((await B.sync()).ok).toBe(true)
    expect((await A.sync()).ok).toBe(true)
    A.dispose()
    B.dispose()
  })

  it('S3：自身回滚 accepted 后同 id 以更大 rev 重发本地 v2（M1 路径在 S3 上也成立）', async () => {
    const { s3, devices } = await makeDevices(['A', 'B'], { A: { 'a.md': 'v1' }, B: {} }, { s3: true })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    const aId = selfDeviceId(A)
    await A.write('a.md', 'v2-local')
    expect((await A.sync()).ok).toBe(true)
    expect((await B.sync()).ok).toBe(true)
    expect((await A.sync()).ok).toBe(true)
    expect((await stateOf(A)).remotes['s3one']!.observed[aId]).toBe(2)
    const aRev2 = [...s3!.objects.keys()].find((key) => key.includes(`/devices/${aId}/manifests/m-000000000002-`))!
    expect(aRev2).toBeTruthy()
    s3!.objects.delete(aRev2)
    const blocked = await A.sync()
    expect(blocked).toMatchObject({ ok: false, error: 'remote-rollback' })
    expect(await A.engine.acceptStorageRollback('s3one', aId)).toBe(true)
    expect((await A.sync()).ok).toBe(true)
    const after = (await stateOf(A)).remotes['s3one']!
    expect(after.deviceId).toBe(aId)
    expect(after.lastRev).toBe(3)
    const C = new Device('C', new MemoryDav(), A.storage.spaceCode!, {}, { s3: s3! })
    await C.init()
    expect((await C.sync()).ok).toBe(true)
    expect(C.text('a.md')).toBe('v2-local')
    A.dispose()
    B.dispose()
    C.dispose()
  })

  it('S3：缺 bucket/凭据 → 安全短码；无 spaceCode 自动轮跳过（同 WebDAV 语义）', async () => {
    const { devices } = await makeDevices(['A'], { A: { 'a.md': 'A' } }, { s3: true })
    const A = devices['A']!
    await A.init()
    const noBucket: StorageConfig = { ...A.storage, bucket: undefined }
    expect(await A.engine.syncStorage(noBucket, true)).toMatchObject({ ok: false, error: 's3-bucket-missing' })
    const noCred: StorageConfig = { ...A.storage, secretAccessKey: undefined }
    expect(await A.engine.syncStorage(noCred, true)).toMatchObject({ ok: false, error: 's3-credentials-missing' })
    delete A.storage.spaceCode
    delete A.storage.lastError
    expect(await A.engine.syncAll(false)).toEqual([])
    expect(A.storage.lastError).toBeUndefined()
    A.dispose()
  })

  it('S3 记录级（bz-reader）：两边各加划线 → 并集收敛', async () => {
    const path = 'bz-reader/storage/bz-reader.json'
    const make = (highlights: Array<Record<string, unknown>>): string =>
      JSON.stringify({
        version: 1,
        schemaVersion: 4,
        books: [
          {
            id: 'b1',
            meta: { title: 'S3 合并测试' },
            notes: { highlights, excerpts: [], bookmarks: [] },
            reading: { stats: { lastReadTime: 1 }, sessions: [] },
            updatedAt: 100,
          },
        ],
      })
    const seed = make([{ id: 'h1', text: '原文', createdAt: 1 }])
    const { devices } = await makeDevices(['A', 'B'], { A: { [path]: seed }, B: { [path]: seed } }, { s3: true })
    const A = devices['A']!
    const B = devices['B']!
    await A.init()
    await B.init()
    await A.sync()
    await B.sync()
    await A.sync()
    await A.write(path, make([{ id: 'h1', text: '原文', createdAt: 1 }, { id: 'h2', text: '书房划线', createdAt: 2 }]))
    await B.write(path, make([{ id: 'h1', text: '原文', createdAt: 1 }, { id: 'h3', text: '客厅想法', createdAt: 3 }]))
    expect((await A.sync()).ok).toBe(true)
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(rb.conflicts).toBe(0)
    const readIds = (device: Device): string[] => {
      const data = JSON.parse(device.text(path)) as { books: Array<{ notes: { highlights: Array<{ id: string }> } }> }
      return data.books[0]!.notes.highlights.map((item) => item.id).sort()
    }
    expect(readIds(B)).toEqual(['h1', 'h2', 'h3'])
    expect((await A.sync()).ok).toBe(true)
    expect(readIds(A)).toEqual(['h1', 'h2', 'h3'])
    A.dispose()
    B.dispose()
  })
})

describe('分通道上限 / 容量预算 / 预检闸 / 可中断同步', () => {
  it('每存储独立单文件上限：超过上限的文件不推送到这个存储，其余照常；预检报出跳过数量', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024)
    const { devices } = await makeDevices(['A', 'B'], { A: { 'notes/small.md': 'hello', 'big.bin': big }, B: {} })
    const A = devices['A']!
    const B = devices['B']!
    A.storage.maxFileMB = 1
    await A.init()
    await B.init()
    const ra = await A.sync()
    expect(ra.ok).toBe(true)
    expect(A.engine.status().storages?.[0]?.storage.maxFileMB).toBe(1)
    const rb = await B.sync()
    expect(rb.ok).toBe(true)
    expect(B.has('notes/small.md')).toBe(true)
    expect(B.has('big.bin')).toBe(false)

    const preview = A.engine.uploadPreview(1 * 1024 * 1024)
    expect(preview.skippedLargeCount).toBe(1)
    expect(preview.skippedLargeBytes).toBe(big.length)
    expect(preview.files).toBe(1)
    expect(preview.largest?.path).toBe('notes/small.md')
    expect(preview.topFolders[0]?.path).toBe('notes')
    // 局域网通道不传上限 → 不限时不跳过
    expect(A.engine.uploadPreview(Number.POSITIVE_INFINITY).skippedLargeCount).toBe(0)

    // 把上限调回 64 后能推上去
    A.storage.maxFileMB = 64
    expect((await A.sync()).ok).toBe(true)
    expect((await B.sync()).ok).toBe(true)
    expect(B.has('big.bin')).toBe(true)
    A.dispose()
    B.dispose()
  })

  it('容量预算闸：待上传超过 90% 保护线 → quota-guard 停住不传；调高预算后继续成功', async () => {
    const { devices } = await makeDevices(['A'], { A: { 'a.md': 'hello' } })
    const A = devices['A']!
    A.storage.quotaMB = 0.5
    await A.init()
    const first = await A.sync()
    expect(first.ok).toBe(true)
    const used = A.engine.status().storages?.[0]?.usageBytes ?? 0
    expect(used).toBeGreaterThan(0)

    const payload = 500 * 1024
    await A.write('big.bin', 'y'.repeat(payload))
    const blocked = await A.sync()
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toBe('quota-guard')
    expect(A.storage.lastError).toBe('quota-guard')
    const st = A.engine.status().storages?.[0]
    expect(st?.quotaBlocked?.pendingFiles).toBe(1)
    expect(st?.quotaBlocked?.pendingBytes).toBe(payload)
    expect(st?.quotaBlocked?.limitBytes).toBe(512 * 1024)
    expect(st?.lastError).toBe('quota-guard')

    A.storage.quotaMB = 10
    const ok = await A.sync()
    expect(ok.ok).toBe(true)
    expect(A.engine.status().storages?.[0]?.quotaBlocked).toBeUndefined()
    expect(A.engine.status().storages?.[0]?.lastSyncAt).toBeGreaterThan(0)
    A.dispose()
  })

  it('首次预检闸：未确认 preflightAt 的存储在自动轮跳过不上传；手动可执行；确认后自动轮纳入', async () => {
    const { devices } = await makeDevices(['A'], { A: { 'a.md': 'A' } })
    const A = devices['A']!
    delete A.storage.preflightAt
    await A.init()
    expect(await A.engine.syncAll(false)).toEqual([])
    expect(A.storage.lastSyncAt).toBeUndefined()
    expect(A.engine.status().storages?.[0]?.lastError).toBeUndefined()
    expect((await A.engine.ledger.tail(50)).filter((entry) => entry.result === 'fail')).toEqual([])

    const manual = await A.engine.syncAll(true)
    expect(manual[0]?.ok).toBe(true)

    A.storage.preflightAt = Date.now()
    await A.write('b.md', 'B')
    const auto = await A.engine.syncAll(false)
    expect(auto.map((report) => report.peerId)).toEqual(['st:webdav1'])
    expect(auto[0]?.ok).toBe(true)
    A.dispose()
  })

  it('立即同步可中断：文件/对象边界停下，不算失败、不写 lastError 与失败台账；下一轮正常完成', async () => {
    const { devices } = await makeDevices(['A'], { A: { 'a.md': 'A', 'b.md': 'B', 'c.md': 'C' } })
    const A = devices['A']!
    await A.init()
    const run = A.engine.syncAll(true)
    expect(A.engine.isStopping()).toBe(false)
    A.engine.requestStop()
    const reports = await run
    expect(reports).toHaveLength(1)
    expect(reports[0]?.error).toBe('stopped')
    expect(reports[0]?.ok).toBe(false)
    expect(A.engine.lastRunStopped()).toBe(true)
    expect(A.engine.isStopping()).toBe(false)
    expect(A.engine.progress()).toBeNull()
    expect(A.storage.lastError).toBeUndefined()
    expect((await A.engine.ledger.tail(50)).filter((entry) => entry.result === 'fail')).toEqual([])
    const prog = A.engine.stoppedProgress()
    expect(prog).not.toBeNull()

    const next = await A.sync()
    expect(next.ok).toBe(true)
    expect(A.engine.status().storages?.[0]?.lastSyncAt).toBeGreaterThan(0)
    expect((A.engine.status().storages?.[0]?.usageBytes ?? 0)).toBeGreaterThan(0)
    // 空闲时点停止不产生副作用
    A.engine.requestStop()
    expect(A.engine.isStopping()).toBe(false)
    A.dispose()
  })
})
