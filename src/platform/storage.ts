/**
 * 插件自己的落盘：状态、基线内容（按哈希寻址）、冲突、撤销、台账。
 * 一律放在插件目录下，不进用户笔记区；手机与桌面同一套路径。
 */
import { randomHex } from '../core/crypto'
import { toBase64, fromBase64, utf8Decode, utf8Encode } from '../core/bytes'
import type { ConflictKind, ConflictRecord, DeletionBatch, LedgerEntry, VersionEntry } from '../core/types'
import { parentDir, type FilePort } from './file-port'

export class PluginStore {
  private port: FilePort
  private dir: string

  constructor(port: FilePort, dir: string) {
    this.port = port
    this.dir = dir.replace(/\/+$/, '')
  }

  /** 数据根迁移后重定根目录；只换指针，读写语义与既有调用方不变 */
  reRoot(dir: string): void {
    this.dir = dir.replace(/\/+$/, '')
  }

  /** 当前存储根目录（库根相对） */
  get rootDir(): string {
    return this.dir
  }

  pathOf(name: string): string {
    return `${this.dir}/${name}`
  }

  /** 区分「文件不存在」（null）与真实读失败（抛错）；不把 I/O 故障静默当空文件。 */
  async readText(name: string): Promise<string | null> {
    const path = this.pathOf(name)
    try {
      return utf8Decode(await this.port.read(path))
    } catch (error) {
      let exists = true
      try {
        exists = await this.port.exists(path)
      } catch {
        exists = true
      }
      if (!exists) return null
      throw error instanceof Error ? error : new Error('read failed')
    }
  }

  async writeText(name: string, text: string): Promise<void> {
    const path = this.pathOf(name)
    await this.port.mkdir(parentDir(path))
    await this.port.write(path, utf8Encode(text))
  }

  /** 区分「文件不存在」（null）与真实 IO 错误：缺文件静默返回 null；其它故障记告警后返回 null。 */
  async readBinary(name: string): Promise<Uint8Array | null> {
    const path = this.pathOf(name)
    try {
      return await this.port.read(path)
    } catch (error) {
      let exists = true
      try {
        exists = await this.port.exists(path)
      } catch {
        exists = true
      }
      if (!exists) return null
      const code = error instanceof Error ? error.name || error.message : 'unknown'
      console.warn(`read binary failed (${code})`)
      return null
    }
  }

  async writeBinary(name: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathOf(name)
    await this.port.mkdir(parentDir(path))
    await this.port.write(path, bytes)
  }

  async remove(name: string): Promise<void> {
    try {
      await this.port.remove(this.pathOf(name))
    } catch {
      /* 已经不在了：清理类调用不该因为缺文件失败 */
    }
  }

  async exists(name: string): Promise<boolean> {
    return this.port.exists(this.pathOf(name))
  }

  async list(prefix: string): Promise<string[]> {
    const base = this.pathOf(prefix).replace(/\/+$/, '')
    const entries = this.port.listDir
      ? await this.port.listDir(base)
      : (await this.port.list()).filter((entry) => entry.path === base || entry.path.startsWith(base + '/'))
    return entries
      .filter((entry) => entry.path === base || entry.path.startsWith(base + '/'))
      .map((entry) => entry.path.slice(this.dir.length + 1))
  }

  async readJson<T>(name: string, fallback: T): Promise<T> {
    const text = await this.readText(name)
    if (!text) return fallback
    try {
      return JSON.parse(text) as T
    } catch {
      return fallback
    }
  }

  async writeJson(name: string, value: unknown): Promise<void> {
    await this.writeText(name, JSON.stringify(value))
  }

  /** 先写临时文件再改名，避免进程中断留下半截 JSON。 */
  async writeJsonAtomic(name: string, value: unknown): Promise<void> {
    const target = this.pathOf(name)
    const temp = `${target}.tmp-${randomHex(4)}`
    await this.port.mkdir(parentDir(target))
    await this.port.write(temp, utf8Encode(JSON.stringify(value)))
    try {
      await this.port.rename(temp, target)
    } catch {
      try {
        await this.port.remove(temp)
      } catch {
        /* 临时文件可能已被 rename 掉 */
      }
      // 某些平台的 rename 不能覆盖已有文件，退回直写，至少不丢新数据
      await this.port.write(target, utf8Encode(JSON.stringify(value)))
    }
  }
}

/** 基线内容库：内容按 SHA-256 寻址，天然去重；只存文本/记录，不存大二进制 */
export class BlobStore {
  private store: PluginStore

  constructor(store: PluginStore) {
    this.store = store
  }

  async has(hash: string): Promise<boolean> {
    return this.store.exists(`blobs/${hash}`)
  }

  async put(hash: string, bytes: Uint8Array): Promise<void> {
    if (await this.has(hash)) return
    await this.store.writeBinary(`blobs/${hash}`, bytes)
  }

  async get(hash: string): Promise<Uint8Array | null> {
    if (!hash) return null
    return this.store.readBinary(`blobs/${hash}`)
  }

  async putText(hash: string, text: string): Promise<void> {
    await this.put(hash, utf8Encode(text))
  }

  async getText(hash: string): Promise<string | null> {
    const bytes = await this.get(hash)
    return bytes ? utf8Decode(bytes) : null
  }

  /** 清理不再被任何基线引用的内容（保守：只清没进 peers 的） */
  async gc(keep: Set<string>): Promise<number> {
    const names = await this.store.list('blobs')
    let removed = 0
    for (const name of names) {
      const hash = name.slice('blobs/'.length)
      if (!keep.has(hash)) {
        await this.store.remove(name)
        removed += 1
      }
    }
    return removed
  }
}

/**
 * 同源指纹：同根因冲突跨轮次/跨 peer 只看 kind/path/子路径/记录 id/两侧内容哈希，
 * 不看 peerId。指纹一致即视为同一冲突的副本，用于去重与关闭同源。
 */
export function conflictRootKey(
  record: Pick<
    ConflictRecord,
    'kind' | 'path' | 'recordId' | 'subPath' | 'localHash' | 'remoteHash' | 'baseHash' | 'fingerprint'
  >,
): string {
  if (record.fingerprint) return record.fingerprint
  return [
    record.kind,
    record.path,
    record.recordId ?? '',
    record.subPath ?? '',
    record.localHash ?? '',
    record.remoteHash ?? '',
    record.baseHash ?? '',
  ].join('|')
}

export class ConflictStore {
  private store: PluginStore
  private items: ConflictRecord[] = []
  private loaded = false

  constructor(store: PluginStore) {
    this.store = store
  }

  async load(): Promise<void> {
    if (this.loaded) return
    this.items = await this.store.readJson<ConflictRecord[]>('conflicts/index.json', [])
    // 旧版本可能在轮询里重复登记同一处冲突：同源只留最新的一条（跨 peer 也去重）
    const seen = new Set<string>()
    this.items = this.items.filter((item) => {
      if (item.status !== 'open') return true
      const key = conflictRootKey(item)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    this.loaded = true
  }

  list(): ConflictRecord[] {
    return [...this.items].sort((a, b) => b.createdAt - a.createdAt)
  }

  openCount(): number {
    return this.items.filter((item) => item.status === 'open').length
  }

  find(id: string): ConflictRecord | undefined {
    return this.items.find((item) => item.id === id)
  }

  /** 找一条同源的待处理冲突（跨 peer）；没有返回 undefined。 */
  findOpenByRoot(record: Pick<ConflictRecord, 'kind' | 'path' | 'recordId' | 'subPath' | 'localHash' | 'remoteHash' | 'baseHash' | 'fingerprint'>): ConflictRecord | undefined {
    const key = conflictRootKey(record)
    return this.items.find((item) => item.status === 'open' && conflictRootKey(item) === key)
  }

  private async save(): Promise<void> {
    await this.store.writeJsonAtomic('conflicts/index.json', this.items)
  }

  async add(
    record: Omit<ConflictRecord, 'id' | 'createdAt' | 'status'>,
    contents?: { base?: Uint8Array | null; local?: Uint8Array | null; remote?: Uint8Array | null },
  ): Promise<ConflictRecord> {
    await this.load()
    const fingerprint = conflictRootKey(record)
    // 同源已存在待处理副本：不重复生成，返回既有条目（跨轮次/跨 peer 去重）
    const existing = this.findOpenByRoot({ ...record, fingerprint })
    if (existing) return existing
    const id = `${Date.now().toString(36)}-${randomHex(4)}`
    const item: ConflictRecord = { ...record, fingerprint, id, createdAt: Date.now(), status: 'open' }
    this.items.push(item)
    if (contents?.base) await this.store.writeBinary(`conflicts/${id}/base`, contents.base)
    if (contents?.local) await this.store.writeBinary(`conflicts/${id}/local`, contents.local)
    if (contents?.remote) await this.store.writeBinary(`conflicts/${id}/remote`, contents.remote)
    await this.save()
    return item
  }

  async content(id: string, which: 'base' | 'local' | 'remote'): Promise<Uint8Array | null> {
    return this.store.readBinary(`conflicts/${id}/${which}`)
  }

  /**
   * 标记解决；cascade=true（默认）时同时关闭同一根因的所有同源副本。
   * 只动待处理条目，已解决/新产生的其它条目不受影响。
   * opts.choices 记下每块的选择（本地 / 远端），供「最近处理」查看与撤回说明使用。
   */
  async markResolved(
    id: string,
    resolution: ConflictRecord['resolution'],
    opts: { cascade?: boolean; choices?: Array<'local' | 'remote'> } = {},
  ): Promise<void> {
    const item = this.find(id)
    if (!item) return
    const cascade = opts.cascade !== false
    const key = conflictRootKey(item)
    const now = Date.now()
    for (const sibling of this.items) {
      if (sibling.status !== 'open') continue
      if (sibling.id !== id && !(cascade && conflictRootKey(sibling) === key)) continue
      sibling.status = 'resolved'
      sibling.resolution = resolution
      sibling.resolvedAt = now
      if (opts.choices !== undefined) sibling.choices = [...opts.choices]
      delete sibling.revertedAt
    }
    await this.save()
  }

  /**
   * 撤回：把一条已解决记录改回待处理（保留原来的三份内容，清掉解决结果与逐块选择）。
   * 已不是 resolved 的条目不动。
   */
  async reopen(id: string, revertedAt: number = Date.now()): Promise<void> {
    const item = this.find(id)
    if (!item || item.status !== 'resolved') return
    item.status = 'open'
    delete item.resolution
    delete item.resolvedAt
    delete item.choices
    item.revertedAt = revertedAt
    await this.save()
  }

  /** 移除冲突；cascade=true（默认）时一并移除同源副本。 */
  async remove(id: string, opts: { cascade?: boolean } = {}): Promise<void> {
    const item = this.find(id)
    if (!item) return
    const cascade = opts.cascade !== false
    const key = conflictRootKey(item)
    const doomed = this.items.filter(
      (sibling) => sibling.id === id || (cascade && conflictRootKey(sibling) === key),
    )
    for (const sibling of doomed) {
      await this.store.remove(`conflicts/${sibling.id}/base`)
      await this.store.remove(`conflicts/${sibling.id}/local`)
      await this.store.remove(`conflicts/${sibling.id}/remote`)
    }
    const doomedIds = new Set(doomed.map((sibling) => sibling.id))
    this.items = this.items.filter((sibling) => !doomedIds.has(sibling.id))
    await this.save()
  }

  async clearResolved(): Promise<void> {
    const resolved = this.items.filter((item) => item.status === 'resolved')
    for (const item of resolved) await this.remove(item.id, { cascade: false })
  }

  /**
   * 自动清理已解决冲突：只摘掉超过保留期（maxAgeMs）或超出保留条数（maxCount，保留最新的）
   * 的 resolved 条目，open 条目与新产生冲突一律不动。返回本次清理条数。
   */
  async pruneResolved(
    maxAgeMs: number,
    now: number = Date.now(),
    maxCount: number = Number.POSITIVE_INFINITY,
  ): Promise<number> {
    const cutoff = now - Math.max(0, Math.floor(maxAgeMs))
    const resolved = this.items.filter((item) => item.status === 'resolved')
    if (resolved.length === 0) return 0
    const fresh = resolved
      .filter((item) => (item.resolvedAt ?? item.createdAt) > cutoff)
      .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt))
    const kept = new Set(maxCount === Number.POSITIVE_INFINITY ? fresh : fresh.slice(0, Math.max(0, Math.floor(maxCount))))
    const doomed = resolved.filter((item) => !kept.has(item))
    if (doomed.length === 0) return 0
    // 先等全部内容删除落盘，再保存索引：避免索引先于删除写盘导致残留副本悬空。
    for (const sibling of doomed) {
      await this.store.remove(`conflicts/${sibling.id}/base`)
      await this.store.remove(`conflicts/${sibling.id}/local`)
      await this.store.remove(`conflicts/${sibling.id}/remote`)
    }
    const doomedIds = new Set(doomed.map((sibling) => sibling.id))
    this.items = this.items.filter((sibling) => !doomedIds.has(sibling.id))
    await this.save()
    return doomed.length
  }
}

/** 忽略记忆条目：按 kind/path/recordId/subPath 持久化，避免同一忽略冲突反复冒泡。 */
export interface IgnoredConflict {
  kind: ConflictKind
  path: string
  recordId?: string
  subPath?: string
  at: number
}

const IGNORE_STORE_KEY = 'conflicts/ignored.json'
const IGNORE_MAX_ENTRIES = 500

/**
 * 冲突忽略记忆：忽略过的冲突按位置/子路径签名持久生效；重载后同根因冲突不再冒泡。
 * 只存本机签名，不进笔记库、不同步。
 */
export class ConflictIgnoreStore {
  private store: PluginStore
  private items: IgnoredConflict[] = []
  private loaded = false

  constructor(store: PluginStore) {
    this.store = store
  }

  async load(): Promise<void> {
    if (this.loaded) return
    const raw = await this.store.readJson<IgnoredConflict[]>(IGNORE_STORE_KEY, [])
    this.items = Array.isArray(raw)
      ? raw.filter((entry) => entry && typeof entry.kind === 'string' && typeof entry.path === 'string')
      : []
    this.loaded = true
  }

  private signature(record: Pick<IgnoredConflict, 'kind' | 'path' | 'recordId' | 'subPath'>): string {
    return [record.kind, record.path, record.recordId ?? '', record.subPath ?? ''].join('|')
  }

  /** 记录一条忽略签名（去重；超上限按 FIFO 裁剪最旧条目）。 */
  async remember(record: Pick<IgnoredConflict, 'kind' | 'path' | 'recordId' | 'subPath'>): Promise<void> {
    await this.load()
    const key = this.signature(record)
    if (this.items.some((entry) => this.signature(entry) === key)) return
    this.items.push({ ...record, at: Date.now() })
    if (this.items.length > IGNORE_MAX_ENTRIES) this.items = this.items.slice(-IGNORE_MAX_ENTRIES)
    await this.store.writeJsonAtomic(IGNORE_STORE_KEY, this.items)
  }

  /** 是否存在匹配的忽略签名（不看 peerId）。 */
  isIgnored(record: Pick<IgnoredConflict, 'kind' | 'path' | 'recordId' | 'subPath'>): boolean {
    const key = this.signature(record)
    return this.items.some((entry) => this.signature(entry) === key)
  }

  /** 记录被重新解决/复活后可解除忽略（当前流程不调用，保留给后续扩展）。 */
  async forget(record: Pick<IgnoredConflict, 'kind' | 'path' | 'recordId' | 'subPath'>): Promise<void> {
    await this.load()
    const key = this.signature(record)
    const next = this.items.filter((entry) => this.signature(entry) !== key)
    if (next.length === this.items.length) return
    this.items = next
    await this.store.writeJsonAtomic(IGNORE_STORE_KEY, this.items)
  }
}

/** 待确认删除批次：持久化在插件 .store（deletion-batches/index.json），重载仍在。 */
export class DeletionBatchStore {
  private store: PluginStore
  private items: DeletionBatch[] = []
  private loaded = false
  private readonly log: (message: string) => void

  constructor(store: PluginStore, log: (message: string) => void = () => undefined) {
    this.store = store
    this.log = log
  }

  private sanitize(raw: unknown): { items: DeletionBatch[]; hadInvalid: boolean } {
    if (!Array.isArray(raw)) {
      this.log('deletion batch index ignored: root is not an array')
      return { items: [], hadInvalid: true }
    }
    const out: DeletionBatch[] = []
    let hadInvalid = false
    const list = raw as unknown[]
    for (let index = 0; index < list.length; index += 1) {
      const item: unknown = list[index]
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        hadInvalid = true
        this.log(`deletion batch ignored: entry ${index} is not an object`)
        continue
      }
      const value = item as Record<string, unknown>
      const id = typeof value.id === 'string' ? value.id.trim() : ''
      if (!id) {
        hadInvalid = true
        this.log(`deletion batch ignored: entry ${index} has invalid id`)
        continue
      }
      if (value.direction !== 'remote' && value.direction !== 'local') {
        hadInvalid = true
        this.log(`deletion batch ignored: ${id} has invalid direction`)
        continue
      }
      const direction = value.direction
      const peerId = value.peerId === undefined ? '' : typeof value.peerId === 'string' ? value.peerId : null
      if (peerId === null || (direction === 'remote' && !peerId)) {
        hadInvalid = true
        this.log(`deletion batch ignored: ${id} has invalid peerId`)
        continue
      }
      const peerName = value.peerName === undefined ? '' : typeof value.peerName === 'string' ? value.peerName : null
      if (peerName === null) {
        hadInvalid = true
        this.log(`deletion batch ignored: ${id} has invalid peerName`)
        continue
      }
      const createdAt =
        value.createdAt === undefined
          ? 0
          : typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) && value.createdAt >= 0
            ? value.createdAt
            : null
      if (createdAt === null) {
        hadInvalid = true
        this.log(`deletion batch ignored: ${id} has invalid createdAt`)
        continue
      }
      if (!Array.isArray(value.files)) {
        hadInvalid = true
        this.log(`deletion batch ignored: ${id} has invalid files`)
        continue
      }
      const files: DeletionBatch['files'] = []
      let droppedFiles = false
      const rawFiles = value.files as unknown[]
      for (let fileIndex = 0; fileIndex < rawFiles.length; fileIndex += 1) {
        const rawFile: unknown = rawFiles[fileIndex]
        if (!rawFile || typeof rawFile !== 'object' || Array.isArray(rawFile)) {
          droppedFiles = true
          hadInvalid = true
          this.log(`deletion batch ${id}: dropped invalid file ${fileIndex}`)
          continue
        }
        const file = rawFile as Record<string, unknown>
        const path = typeof file.path === 'string' ? file.path.trim() : ''
        if (!path || typeof file.hash !== 'string') {
          droppedFiles = true
          hadInvalid = true
          this.log(`deletion batch ${id}: dropped invalid file ${fileIndex}`)
          continue
        }
        files.push({ path, hash: file.hash })
      }
      if (files.length === 0) {
        hadInvalid = true
        this.log(`deletion batch ignored: ${id} has no valid files`)
        continue
      }
      const count =
        value.count === undefined
          ? files.length
          : typeof value.count === 'number' && Number.isFinite(value.count) && value.count >= 0
            ? Math.floor(value.count)
            : null
      if (count === null) {
        hadInvalid = true
        this.log(`deletion batch ignored: ${id} has invalid count`)
        continue
      }
      const total =
        value.total === undefined
          ? files.length
          : typeof value.total === 'number' && Number.isFinite(value.total) && value.total >= 0
            ? Math.floor(value.total)
            : null
      if (total === null) {
        hadInvalid = true
        this.log(`deletion batch ignored: ${id} has invalid total`)
        continue
      }
      const percent =
        value.percent === undefined
          ? 0
          : typeof value.percent === 'number' && Number.isFinite(value.percent) && value.percent >= 0 && value.percent <= 100
            ? value.percent
            : null
      if (percent === null) {
        hadInvalid = true
        this.log(`deletion batch ignored: ${id} has invalid percent`)
        continue
      }
      if (droppedFiles) {
        // 仅部分 file 非法：保留合法批但按有效文件重算 count/percent；total 是库内未删除总数，至少为有效文件数
        const nextTotal = Math.max(files.length, total)
        out.push({
          id,
          direction,
          peerId,
          peerName,
          createdAt,
          files,
          count: files.length,
          total: nextTotal,
          percent: nextTotal > 0 ? Math.round((files.length / nextTotal) * 100) : 0,
        })
        continue
      }
      out.push({ id, direction, peerId, peerName, createdAt, files, count, total, percent })
    }
    return { items: out, hadInvalid }
  }

  async load(): Promise<void> {
    if (this.loaded) return
    let text: string | null
    try {
      text = await this.store.readText('deletion-batches/index.json')
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error'
      this.log(`deletion batch index read failed; keeping original index (${message})`)
      return
    }
    if (text === null || !text.trim()) {
      this.items = []
      this.loaded = true
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      // 损坏 JSON 不静默抹掉：保留原文件并另存一份备份，后续 save 才会写新索引
      const backup = `deletion-batches/index.corrupt-${Date.now()}.json`
      try {
        await this.store.writeText(backup, text)
      } catch {
        /* 备份失败也至少记日志，不静默 */
      }
      this.log(`deletion batch index corrupt; preserved backup ${backup}`)
      this.items = []
      this.loaded = true
      return
    }
    const sanitized = this.sanitize(raw)
    const clean = sanitized.items
    const hadInvalid = sanitized.hadInvalid
    this.items = clean
    this.loaded = true
    if (hadInvalid) {
      try {
        await this.store.writeText(`deletion-batches/index.invalid-${Date.now()}.json`, text)
      } catch {
        /* 维护备份失败不阻断已清洗内存索引 */
      }
      await this.save()
      this.log('deletion batch index sanitized: invalid entries dropped')
    }
  }

  list(): DeletionBatch[] {
    return [...this.items].sort((a, b) => b.createdAt - a.createdAt)
  }

  find(id: string): DeletionBatch | undefined {
    return this.items.find((item) => item.id === id)
  }

  /** 读失败时 load 保留未加载状态；写操作不得用空/旧内存覆盖磁盘原索引。 */
  private async loadForWrite(): Promise<boolean> {
    await this.load()
    if (this.loaded) return true
    this.log('deletion batch index unavailable; write skipped to preserve original index')
    return false
  }

  async add(batch: DeletionBatch): Promise<void> {
    if (!(await this.loadForWrite())) return
    this.items = [...this.items.filter((item) => item.id !== batch.id), batch]
    await this.save()
  }

  async update(batch: DeletionBatch): Promise<void> {
    if (!(await this.loadForWrite())) return
    const idx = this.items.findIndex((item) => item.id === batch.id)
    if (idx === -1) this.items.push(batch)
    else this.items[idx] = batch
    await this.save()
  }

  async remove(id: string): Promise<void> {
    if (!(await this.loadForWrite())) return
    const before = this.items.length
    this.items = this.items.filter((item) => item.id !== id)
    if (this.items.length !== before) await this.save()
  }

  /** 移除设备时清掉该 peer 的远端待确认批次，返回移除数量。 */
  async removeRemoteForPeer(peerId: string): Promise<number> {
    if (!(await this.loadForWrite())) return 0
    const next = this.items.filter((item) => !(item.direction === 'remote' && item.peerId === peerId))
    const removed = this.items.length - next.length
    if (removed > 0) {
      this.items = next
      await this.save()
    }
    return removed
  }

  private async save(): Promise<void> {
    await this.store.writeJsonAtomic('deletion-batches/index.json', this.items)
  }
}
export interface UndoEntry {
  id: string
  at: number
  path: string
  label: string
  before: string
  after?: string
  /** false=操作前该路径不存在（撤销应删除/墓碑传播删除，而非写空文件）；旧条目缺省视为 true */
  beforeExisted?: boolean
  /** 同一次批量恢复共享 groupId；旧条目无该字段时各自独立 */
  groupId?: string
}

function compareUndoEntries(a: UndoEntry, b: UndoEntry): number {
  return (
    b.at - a.at ||
    a.path.localeCompare(b.path) ||
    a.before.localeCompare(b.before) ||
    (a.after ?? '').localeCompare(b.after ?? '') ||
    String(a.beforeExisted ?? true).localeCompare(String(b.beforeExisted ?? true)) ||
    a.label.localeCompare(b.label) ||
    (a.groupId ?? '').localeCompare(b.groupId ?? '') ||
    a.id.localeCompare(b.id)
  )
}

export class UndoStore {
  private store: PluginStore

  constructor(store: PluginStore) {
    this.store = store
  }

  async push(entry: {
    path: string
    label: string
    before: Uint8Array
    after?: Uint8Array
    beforeExisted?: boolean
    groupId?: string
    at?: number
  }): Promise<string> {
    const stamp = entry.at ?? Date.now()
    const id = `${stamp.toString(36)}-${randomHex(3)}`
    const item: UndoEntry = {
      id,
      at: stamp,
      path: entry.path,
      label: entry.label,
      before: toBase64(entry.before),
      after: entry.after ? toBase64(entry.after) : undefined,
      ...(entry.beforeExisted === undefined ? {} : { beforeExisted: entry.beforeExisted }),
      ...(entry.groupId ? { groupId: entry.groupId } : {}),
    }
    await this.store.writeJson(`undo/${id}.json`, item)
    const entries: UndoEntry[] = []
    for (const name of await this.store.list('undo')) {
      const existing = await this.store.readJson<UndoEntry | null>(name, null)
      if (existing) entries.push(existing)
    }
    entries.sort(compareUndoEntries)
    while (entries.length > 20) {
      const oldest = entries.pop()
      if (oldest) await this.store.remove(`undo/${oldest.id}.json`)
    }
    return id
  }

  async list(): Promise<UndoEntry[]> {
    const names = await this.store.list('undo')
    const out: UndoEntry[] = []
    for (const name of names) {
      const item = await this.store.readJson<UndoEntry | null>(name, null)
      if (item) out.push(item)
    }
    // 确定性排序（M4）：最新 at 优先；同毫秒按路径/内容/label 明确 tie-break，不依赖随机文件名后缀
    return out.sort(compareUndoEntries)
  }

  async get(id: string): Promise<UndoEntry | null> {
    return this.store.readJson<UndoEntry | null>(`undo/${id}.json`, null)
  }

  beforeBytes(entry: UndoEntry): Uint8Array {
    return fromBase64(entry.before)
  }
}

const VERSION_SOURCES = new Set<VersionEntry['source']>(['pull', 'push', 'merge', 'snapshot', 'delete'])
const VERSION_DAY_MS = 24 * 60 * 60 * 1000

function cleanVersionText(value: unknown, maxLength = 256): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text.slice(0, maxLength) : undefined
}

function sanitizeVersionEntry(raw: unknown, keyPath: string, fallbackAt: number): VersionEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const hash = cleanVersionText(value.hash, 512)
  if (!hash) return null
  const path = cleanVersionText(value.path, 2048) ?? keyPath
  if (!path) return null
  const size =
    typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0 ? Math.floor(value.size) : 0
  const mtime = typeof value.mtime === 'number' && Number.isFinite(value.mtime) ? value.mtime : 0
  const at = typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : fallbackAt
  const source =
    typeof value.source === 'string' && VERSION_SOURCES.has(value.source as VersionEntry['source'])
      ? (value.source as VersionEntry['source'])
      : 'snapshot'
  const entry: VersionEntry = { path, hash, size, mtime, at, source }
  const peerId = cleanVersionText(value.peerId)
  const peerName = cleanVersionText(value.peerName)
  const batchId = cleanVersionText(value.batchId)
  if (peerId) entry.peerId = peerId
  if (peerName) entry.peerName = peerName
  if (batchId) entry.batchId = batchId
  if (value.role === 'before' || value.role === 'after') entry.role = value.role
  return entry
}

/** 文件历史索引：每路径最近 20 条、全局 100MB、默认 30 天（0=不限），内容由 BlobStore 按 hash 存。 */
export class VersionStore {
  private store: PluginStore
  private index: Record<string, VersionEntry[]> = {}
  private loaded = false
  private readonly perPath: number
  private readonly maxBytes: number
  private readonly retentionDays: number | (() => number)
  private readonly nowFn: () => number
  private readonly log: (message: string) => void
  /** 所有 versions/index.json 写入共用串行尾；每个任务轮到执行时才取当前索引快照。 */
  private writeTail: Promise<void> = Promise.resolve()
  private dirty = false
  private revision = 0
  private backgroundScheduled = false

  constructor(
    store: PluginStore,
    perPath = 20,
    maxBytes = 100 * 1024 * 1024,
    retentionDays: number | (() => number) = 30,
    nowFn: () => number = () => Date.now(),
    log: (message: string) => void = () => undefined,
  ) {
    this.store = store
    this.perPath = perPath
    this.maxBytes = maxBytes
    this.retentionDays = retentionDays
    this.nowFn = nowFn
    this.log = log
  }

  private retentionMs(): number {
    const raw = typeof this.retentionDays === 'function' ? this.retentionDays() : this.retentionDays
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return 30 * VERSION_DAY_MS
    return Math.min(36500, Math.floor(raw)) * VERSION_DAY_MS
  }

  private pruneExpired(now: number): boolean {
    const retentionMs = this.retentionMs()
    if (retentionMs <= 0) return false
    // 比保留窗口更老的才淘汰；恰好 = 保留天数边界仍保留
    const cutoff = now - retentionMs
    let changed = false
    for (const [path, items] of Object.entries(this.index)) {
      const kept = items.filter((item) => item.at >= cutoff)
      if (kept.length !== items.length) {
        changed = true
        if (kept.length > 0) this.index[path] = kept
        else delete this.index[path]
      }
    }
    return changed
  }

  private markDirty(): void {
    this.revision += 1
    this.dirty = true
  }

  private persistErrorCode(error: unknown): string {
    if (error && typeof error === 'object') {
      const code = (error as { code?: unknown }).code
      if (typeof code === 'string' && code) return code
      if (error instanceof Error && error.name) return error.name
    }
    return 'unknown'
  }

  /**
   * 入队一次索引写入：轮到该任务执行时才序列化当前索引（深拷贝），写失败保留 dirty 并记录错误摘要，向上抛错。
   * 串行队列保证旧裁剪快照绝不会晚到覆盖 record/removePath 的新索引。
   */
  private enqueuePersist(): Promise<void> {
    const run = this.writeTail.then(async () => {
      if (!this.dirty) return
      const targetRevision = this.revision
      const snapshot = JSON.parse(JSON.stringify(this.index)) as Record<string, VersionEntry[]>
      try {
        await this.store.writeJsonAtomic('versions/index.json', snapshot)
      } catch (error) {
        this.dirty = true
        this.log(`version index persist failed (${this.persistErrorCode(error)})`)
        throw error
      }
      if (this.revision === targetRevision) this.dirty = false
    })
    // 队列本身永远不保持 rejected，避免后续写入被一次失败卡死；调用方仍收到本次 run 的拒绝。
    this.writeTail = run.then(() => undefined, () => undefined)
    return run
  }

  async load(): Promise<void> {
    if (this.loaded) return
    const raw = await this.store.readJson<unknown>('versions/index.json', {})
    const sanitized: Record<string, VersionEntry[]> = {}
    let changed = false
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [keyPath, list] of Object.entries(raw as Record<string, unknown>)) {
        if (!keyPath || !Array.isArray(list)) {
          changed = true
          continue
        }
        const items: VersionEntry[] = []
        for (const item of list) {
          const clean = sanitizeVersionEntry(item, keyPath, 0)
          if (!clean) {
            changed = true
            continue
          }
          if (clean.path !== keyPath) {
            clean.path = keyPath
            changed = true
          }
          const original = item as Record<string, unknown>
          if (
            optionalFieldDiffers(original.peerId, clean.peerId) ||
            optionalFieldDiffers(original.peerName, clean.peerName) ||
            optionalFieldDiffers(original.batchId, clean.batchId) ||
            optionalFieldDiffers(original.role, clean.role) ||
            typeof original.size !== 'number' ||
            typeof original.at !== 'number' ||
            typeof original.mtime !== 'number' ||
            (typeof original.source === 'string' && !VERSION_SOURCES.has(original.source as VersionEntry['source']))
          ) {
            changed = true
          }
          items.push(clean)
        }
        if (items.length > 0) sanitized[keyPath] = items
        else changed = true
      }
    } else if (raw !== null && raw !== undefined) {
      changed = true
    }
    this.index = sanitized
    this.loaded = true
    const pruned = this.pruneExpired(this.nowFn())
    if (changed || pruned) {
      this.markDirty()
      await this.enqueuePersist()
    }
  }

  /** 读路径裁剪后异步入队落盘；失败保留 dirty 并记摘要，flush() 重试。 */
  private schedulePersist(): void {
    if (!this.dirty || this.backgroundScheduled) return
    this.backgroundScheduled = true
    const run = this.enqueuePersist()
    void run.then(
      () => {
        this.backgroundScheduled = false
      },
      () => {
        this.backgroundScheduled = false
      },
    )
  }

  /** 显式裁剪并按需落盘；若有 dirty（含后台写失败）必须重试，仍失败则向上抛错。GC 删除 blob 前必须 await。 */
  async flush(): Promise<void> {
    await this.load()
    if (this.pruneExpired(this.nowFn())) this.markDirty()
    if (!this.dirty) {
      await this.writeTail
      if (!this.dirty) return
    }
    while (this.dirty) await this.enqueuePersist()
  }

  list(path?: string): VersionEntry[] {
    if (this.pruneExpired(this.nowFn())) {
      this.markDirty()
      this.schedulePersist()
    }
    if (path) return [...(this.index[path] ?? [])].sort((a, b) => b.at - a.at)
    return Object.values(this.index)
      .flat()
      .sort((a, b) => b.at - a.at)
  }

  async record(entry: VersionEntry): Promise<void> {
    await this.load()
    const now = this.nowFn()
    if (this.pruneExpired(now)) this.markDirty()
    const clean = sanitizeVersionEntry(entry, entry.path, now)
    if (!clean) {
      if (this.dirty) await this.enqueuePersist()
      return
    }
    const keyPath = clean.path
    const items = this.index[keyPath] ?? []
    if (items.length > 0 && items[items.length - 1]!.hash === clean.hash && clean.source !== 'delete') {
      if (this.dirty) await this.enqueuePersist()
      return
    }
    items.push(clean)
    while (items.length > this.perPath) items.shift()
    this.index[keyPath] = items
    this.pruneExpired(now)
    this.enforceQuota()
    this.markDirty()
    await this.enqueuePersist()
  }

  private enforceQuota(): void {
    let total = 0
    let count = 0
    for (const items of Object.values(this.index)) {
      for (const item of items) {
        total += item.size
        count += 1
      }
    }
    while (total > this.maxBytes && count > 0) {
      let oldestPath = ''
      let oldestIndex = -1
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [path, items] of Object.entries(this.index)) {
        for (let index = 0; index < items.length; index += 1) {
          const item = items[index]!
          if (item.at < oldestAt) {
            oldestAt = item.at
            oldestPath = path
            oldestIndex = index
          }
        }
      }
      const items = this.index[oldestPath]
      if (!items || oldestIndex < 0) break
      // M1：只有「全局只剩这一条且它自身超配额」才保护；若还有别的条目，淘汰这个超配额旧条目继续循环
      if (count <= 1 && (items[oldestIndex]?.size ?? 0) > this.maxBytes) break
      const removed = items.splice(oldestIndex, 1)[0]
      total -= removed?.size ?? 0
      count -= 1
      if (!items.length) delete this.index[oldestPath]
    }
  }

  async removePath(path: string): Promise<void> {
    await this.load()
    if (!this.index[path]) return
    delete this.index[path]
    this.markDirty()
    await this.enqueuePersist()
  }

  /** 版本占用概览（数量 + 字节；按当前保留策略统计）。 */
  usage(): { count: number; bytes: number } {
    if (this.pruneExpired(this.nowFn())) {
      this.markDirty()
      this.schedulePersist()
    }
    let count = 0
    let bytes = 0
    for (const items of Object.values(this.index)) {
      for (const item of items) {
        count += 1
        bytes += item.size
      }
    }
    return { count, bytes }
  }

  /** 版本内容也要进 blob gc 的保留集，否则重启后被清掉。 */
  hashes(): string[] {
    if (this.pruneExpired(this.nowFn())) {
      this.markDirty()
      this.schedulePersist()
    }
    const out: string[] = []
    for (const items of Object.values(this.index)) {
      for (const item of items) out.push(item.hash)
    }
    return out
  }
}

function optionalFieldDiffers(raw: unknown, clean: string | undefined): boolean {
  if (clean === undefined) return raw !== undefined
  return typeof raw !== 'string' || raw.trim() !== clean
}
export class LedgerStore {
  private store: PluginStore

  constructor(store: PluginStore) {
    this.store = store
  }

  async append(entry: LedgerEntry): Promise<void> {
    const existing = (await this.store.readText('ledger.jsonl')) ?? ''
    const lines = existing ? existing.split('\n').filter(Boolean) : []
    lines.push(JSON.stringify(entry))
    const kept = lines.slice(-2000)
    await this.store.writeText('ledger.jsonl', kept.join('\n') + '\n')
  }

  async tail(limit = 100): Promise<LedgerEntry[]> {
    const text = (await this.store.readText('ledger.jsonl')) ?? ''
    const lines = text.split('\n').filter(Boolean)
    const out: LedgerEntry[] = []
    for (const line of lines.slice(-limit)) {
      try {
        out.push(JSON.parse(line) as LedgerEntry)
      } catch {
        /* 跳过坏行 */
      }
    }
    return out.reverse()
  }

  async clear(): Promise<void> {
    await this.store.writeText('ledger.jsonl', '')
  }
}
