/**
 * H3 设备端 HubPeerTransport：把 Hub 的 head/commit + blob 上传下载包成现有 PeerTransport，
 * 让 SyncEngine.runPeerSync 以 hub 为 peer 复用同一套 plan/merge/conflict/基线逻辑。
 * - 不依赖 Obsidian；HTTP 由调用方注入（Node 测试传 fetchImpl / 自定义 HubBlobHttpFn；H6 用 requestUrl 适配）。
 * - 复用 H0 hub-crypto（sealHubBlob/openHubBlob/sealHubMeta/openHubMeta/sealHubVaultMeta/openHubVaultMeta/hubEntryKey）
 *   与 H2 hub-blob-client（上传/续传/下载/Range/hash 校验）；不重写密码学/分块逻辑。
 * - 不修改引擎基线：只有成功 commit 后引擎的 setPeerBase 才前进；stale/401/网络错误抛 SyncHttpError 且不更新基线。
 * - 错误 message 只含 code/固定文案，不含 token/VK/明文/路径/密文。
 */
import { randomHex } from '../core/crypto'
import { sha256 } from '../core/hash'
import { canonical, hashRecord } from '../core/record'
import { utf8Decode, utf8Encode } from '../core/bytes'
import {
  deriveHubKeys,
  hubEntryKey,
  openHubMeta,
  openHubVaultMeta,
  sealHubBlob,
  sealHubMeta,
  sealHubVaultMeta,
  type HubDerivedKeys,
} from '../core/hub-crypto'
import {
  HUB_FORMAT,
  HUB_VAULT_META_KEY,
  hubFileLogicalKey,
  hubRecordLogicalKey,
  hubVaultMetaEntryMeta,
  isHubBlobId,
  isHubEntryKey,
  isHubVaultId,
  isHubVaultMeta,
  type HubCommitOp,
  type HubEntry,
  type HubEntryMeta,
  type HubFileMeta,
  type HubRecordMeta,
  type HubVaultMeta,
} from '../core/hub-protocol'
import type { FileMeta, Manifest, PeerConfig, Platform } from '../core/types'
import { SyncHttpError, type CommitPayload, type PeerTransport } from './client'
import {
  HubBlobClientError,
  createFetchHubBlobHttp,
  createHubBlobClient,
  downloadHubBlob,
  fetchHubBlobEnvelope,
  uploadHubBlobEnvelope,
  type HubBlobClient,
  type HubBlobHttpFn,
  type HubBlobHttpResponse,
} from './hub-blob-client'

const EMPTY_HASH = sha256(new Uint8Array(0))
const HEAD_LIMIT = 500
const HEAD_MAX_PAGES = 2000

/** 稳定 hub peer id（同时是 Manifest.deviceId / state.peers 的 key）；H6 的 peer 配置必须使用同一个。 */
export function hubPeerId(vaultId: string): string {
  return `hub:${vaultId}`
}

/** H6 调用方构造传给 SyncEngine.syncHubPeer 的 PeerConfig（不写入 settings.peers；仅本轮使用）。 */
export function createHubPeerConfig(options: {
  vaultId: string
  hubUrl: string
  token: string
  name?: string
  platform?: Platform
}): PeerConfig {
  return {
    id: hubPeerId(options.vaultId),
    name: options.name ?? 'Hub',
    address: options.hubUrl,
    token: options.token,
    platform: options.platform ?? 'desktop',
    hasServer: false,
    autoSync: false,
  }
}

export interface HubPeerTransportOptions {
  /** Hub 根地址（如 https://hub.example/prefix；不含 /bz/v1），尾斜杠会去掉。 */
  hubUrl: string
  vaultId: string
  /** 设备 Bearer token（只放 Authorization header，不进日志/错误）。 */
  token: string
  /** 32 字节 VK（来自恢复码/邀请链接）。 */
  vk: Uint8Array
  /** 可选覆盖 peerId（默认 hub:<vaultId>；必须与传给 syncHubPeer 的 peer.id 一致）。 */
  peerId?: string
  deviceName?: string
  platform?: Platform
  /** 二进制 HTTP 注入；与 fetchImpl 二选一（测试/Node 传 fetchImpl；H6 传 requestUrl 适配）。 */
  http?: HubBlobHttpFn
  fetchImpl?: typeof fetch
  chunkSize?: number
  maxAttempts?: number
  maxRetries?: number
  /** 测试/大库调优：GET head 的 limit（1..500，默认 500）；speed 由服务端 rev 组边界决定。 */
  headLimit?: number
  now?: () => number
}

type PutTarget =
  | { kind: 'put'; tag: 'f'; key: string; path: string; hash: string; size: number; mtime: number; blobId: string; ctSize: number }
  | { kind: 'put'; tag: 'd'; key: string; collection: string; id: string; hash: string; blobId: string; ctSize: number }
type DelTarget =
  | { kind: 'del'; tag: 'f'; key: string; path: string }
  | { kind: 'del'; tag: 'd'; key: string; collection: string; id: string }
type Staged = PutTarget | DelTarget

interface HeadSnapshot {
  seq: number
  tombstoneFloor: number
  entries: Map<string, { entry: HubEntry; meta: HubEntryMeta }>
  manifest: Manifest
}

interface RawHead {
  seq: number
  tombstoneFloor: number
  entries: HubEntry[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body))
  } catch {
    return undefined
  }
}

function toSyncError(error: unknown): SyncHttpError {
  if (error instanceof SyncHttpError) return error
  if (error instanceof HubBlobClientError) {
    return new SyncHttpError(error.code === 'network-error' ? 'network' : error.code, error.status ?? 0)
  }
  if (error instanceof Error && /^[a-z][a-z0-9-]*$/.test(error.message)) {
    return new SyncHttpError(error.message)
  }
  return new SyncHttpError('network')
}

function validateHeadEntry(value: unknown): HubEntry {
  if (!isRecord(value)) throw new SyncHttpError('bad-response')
  const key = value.key
  const rev = value.rev
  const v = value.v
  const deleted = value.deleted
  const blobId = value.blobId
  const ctSize = value.ctSize
  const metaC = value.metaC
  if (typeof key !== 'string' || !isHubEntryKey(key)) throw new SyncHttpError('bad-response')
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) throw new SyncHttpError('bad-response')
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new SyncHttpError('bad-response')
  if (typeof deleted !== 'boolean') throw new SyncHttpError('bad-response')
  if (typeof ctSize !== 'number' || !Number.isSafeInteger(ctSize) || ctSize < 0) throw new SyncHttpError('bad-response')
  if (typeof metaC !== 'string') throw new SyncHttpError('bad-response')
  if (deleted) {
    if (blobId !== null || ctSize !== 0) throw new SyncHttpError('bad-response')
  } else if (typeof blobId !== 'string' || !isHubBlobId(blobId) || ctSize < 1) {
    throw new SyncHttpError('bad-response')
  }
  return { key, rev, v, deleted, blobId, ctSize, metaC }
}

export class HubPeerTransport implements PeerTransport {
  readonly peerId: string
  readonly vaultId: string
  readonly hubUrl: string
  private readonly token: string
  private readonly vk: Uint8Array
  private readonly deviceName: string
  private readonly platform: Platform
  private readonly http: HubBlobHttpFn
  private readonly blob: HubBlobClient
  private readonly headLimit: number
  private readonly now: () => number
  private derivedPromise: Promise<HubDerivedKeys> | undefined
  private head: HeadSnapshot | undefined
  private staged = new Map<string, Staged>()
  private _vaultMeta: HubVaultMeta | undefined
  private _lastConfirmedSeq = 0

  constructor(options: HubPeerTransportOptions) {
    if (
      typeof options.hubUrl !== 'string' ||
      !/^https?:\/\//i.test(options.hubUrl) ||
      typeof options.vaultId !== 'string' ||
      !isHubVaultId(options.vaultId) ||
      typeof options.token !== 'string' ||
      options.token.length === 0 ||
      !(options.vk instanceof Uint8Array)
    ) {
      throw new SyncHttpError('bad-options')
    }
    const http =
      options.http ??
      (options.fetchImpl ? createFetchHubBlobHttp(options.fetchImpl) : undefined)
    if (!http) throw new SyncHttpError('bad-options')
    this.peerId = options.peerId ?? hubPeerId(options.vaultId)
    this.vaultId = options.vaultId
    this.hubUrl = options.hubUrl.replace(/\/+$/, '')
    this.token = options.token
    this.vk = options.vk
    this.deviceName = options.deviceName ?? 'Hub'
    this.platform = options.platform ?? 'desktop'
    this.http = http
    this.headLimit = options.headLimit ?? HEAD_LIMIT
    if (!Number.isSafeInteger(this.headLimit) || this.headLimit < 1 || this.headLimit > HEAD_LIMIT) {
      throw new SyncHttpError('bad-options')
    }
    this.now = options.now ?? (() => Date.now())
    this.blob = createHubBlobClient({
      baseUrl: this.hubUrl,
      vaultId: options.vaultId,
      deviceToken: options.token,
      http,
      chunkSize: options.chunkSize,
      maxAttempts: options.maxAttempts,
      maxRetries: options.maxRetries,
    })
  }

  /** 最近一次 state() 解出的库信息（只含库名/创建时间等；H6 显示用）。 */
  get vaultMeta(): HubVaultMeta | undefined {
    return this._vaultMeta
  }

  /** 内存中已确认（commit 成功或 /cursor 成功）的最大 seq；H4 不持久（H6 才接 settings.cursor）。 */
  get lastConfirmedSeq(): number {
    return this._lastConfirmedSeq
  }

  private async keys(): Promise<HubDerivedKeys> {
    if (!this.derivedPromise) this.derivedPromise = deriveHubKeys(this.vk)
    return this.derivedPromise
  }

  private async fileKey(path: string): Promise<string> {
    return hubEntryKey(this.vk, hubFileLogicalKey(path), await this.keys())
  }

  private async recordKey(collection: string, id: string): Promise<string> {
    return hubEntryKey(this.vk, hubRecordLogicalKey(collection, id), await this.keys())
  }

  /** JSON 请求（head/commit/healthz）；HTTP 层抛错 → SyncHttpError('network')；非 2xx → 服务端 code/status（stale 带 conflicts）。 */
  private async requestJson(
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    let res: HubBlobHttpResponse
    try {
      res = await this.http({
        method,
        url: `${this.hubUrl}/bz/v1${pathname}`,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? utf8Encode(JSON.stringify(body)) : undefined,
      })
    } catch {
      throw new SyncHttpError('network')
    }
    const text = parseJson(res.body)
    if (res.status < 200 || res.status >= 300) {
      if (isRecord(text) && isRecord(text.error)) {
        const serverError = text.error
        const code = typeof serverError.code === 'string' ? serverError.code : `http-${res.status}`
        const data: Record<string, unknown> = { ...serverError }
        if (Array.isArray(text.conflicts)) data.conflicts = text.conflicts
        throw new SyncHttpError(code, res.status, data)
      }
      throw new SyncHttpError(`http-${res.status}`, res.status)
    }
    if (!isRecord(text)) throw new SyncHttpError('bad-response', res.status)
    return text
  }

  /** 只有 lock() 标记新一轮同步：清空上一轮残留的 staged/head（runPeerSync 每轮先 lock 再 state）。 */
  async lock(): Promise<boolean> {
    this.staged.clear()
    this.head = undefined
    return true
  }

  async unlock(): Promise<void> {
    // Hub 无锁协议：乐观并发由 commit expectRev 保证。
  }

  close(): void {
    // 无持久资源。
  }

  async ping(): Promise<void> {
    try {
      const res = await this.requestJson('GET', '/healthz')
      if (res.ok !== true) throw new SyncHttpError('bad-response')
    } catch (error) {
      throw toSyncError(error)
    }
  }

  private async fetchHeadRaw(): Promise<RawHead> {
    for (let restart = 0; restart < 3; restart += 1) {
      let since = 0
      let seq: number | undefined
      let floor: number | undefined
      let pages = 0
      let consistent = true
      const byKey = new Map<string, HubEntry>()
      while (true) {
        pages += 1
        if (pages > HEAD_MAX_PAGES) throw new SyncHttpError('bad-response')
        const res = await this.requestJson('GET', `/head?since=${since}&limit=${this.headLimit}`)
        if (res.ok !== true) throw new SyncHttpError('bad-response')
        if (typeof res.seq !== 'number' || !Number.isSafeInteger(res.seq) || res.seq < 0) {
          throw new SyncHttpError('bad-response')
        }
        if (typeof res.tombstoneFloor !== 'number' || !Number.isSafeInteger(res.tombstoneFloor)) {
          throw new SyncHttpError('bad-response')
        }
        if (!Array.isArray(res.entries) || typeof res.hasMore !== 'boolean') {
          throw new SyncHttpError('bad-response')
        }
        if (seq === undefined) {
          seq = res.seq
          floor = res.tombstoneFloor
        } else if (res.seq !== seq || res.tombstoneFloor !== floor) {
          // head 在分页期间变了：重新从 since=0 拉，避免拼出混合快照。
          consistent = false
          break
        }
        for (const raw of res.entries) {
          const entry = validateHeadEntry(raw)
          const prev = byKey.get(entry.key)
          if (!prev || entry.rev > prev.rev) byKey.set(entry.key, entry)
        }
        if (!res.hasMore) break
        const next = res.nextSince
        if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= since) {
          throw new SyncHttpError('bad-response')
        }
        since = next
      }
      if (consistent && seq !== undefined && floor !== undefined) {
        return { seq, tombstoneFloor: floor, entries: [...byKey.values()] }
      }
    }
    throw new SyncHttpError('bad-response')
  }

  private async buildHead(): Promise<HeadSnapshot> {
    const raw = await this.fetchHeadRaw()
    const derived = await this.keys()
    const states = new Map<string, { entry: HubEntry; meta: HubEntryMeta }>()
    const files: Record<string, FileMeta> = {}
    const data: Record<string, Record<string, string>> = {}
    const dataDeleted: Record<string, Record<string, number>> = {}
    let vaultMeta: HubVaultMeta | undefined

    // 先逐条解密 meta（AAD 绑定 vaultId/key/v；坏密文/错 VK 立即失败，不返回部分状态）。
    for (const entry of raw.entries) {
      let meta: HubEntryMeta
      try {
        meta = await openHubMeta(
          this.vk,
          { vaultId: this.vaultId, key: entry.key, v: entry.v, metaC: entry.metaC },
          derived,
        )
      } catch {
        throw new SyncHttpError('decrypt-failed')
      }
      if (entry.key === HUB_VAULT_META_KEY) {
        if (meta.k !== 'v' || entry.deleted || !entry.blobId) {
          throw new SyncHttpError('bad-meta')
        }
      } else if (meta.k === 'v') {
        // k:'v' 只允许用于 _vaultmeta（H0 双向绑定）。
        throw new SyncHttpError('bad-meta')
      }
      states.set(entry.key, { entry, meta })
    }

    // _vaultmeta：下载其库信息 blob → openHubVaultMeta → 用 hubVaultMetaEntryMeta 重新计算 h/s 校验。
    const vmState = states.get(HUB_VAULT_META_KEY)
    if (raw.seq > 0 || raw.entries.length > 0) {
      if (!vmState || vmState.entry.deleted || vmState.entry.blobId === null || vmState.meta.k !== 'v') {
        throw new SyncHttpError('vaultmeta-missing')
      }
      try {
        const envelope = await fetchHubBlobEnvelope(this.blob, vmState.entry.blobId)
        const opened = await openHubVaultMeta(this.vk, this.vaultId, envelope, derived)
        if (!isHubVaultMeta(opened)) throw new Error('bad-vault-meta')
        const recomputed = hubVaultMetaEntryMeta(opened, vmState.meta.m)
        if (recomputed.h !== vmState.meta.h || recomputed.s !== vmState.meta.s) {
          throw new SyncHttpError('vault-meta-mismatch')
        }
        vaultMeta = opened
      } catch (error) {
        if (error instanceof SyncHttpError) throw error
        throw toSyncError(error)
      }
    }
    this._vaultMeta = vaultMeta

    for (const entry of raw.entries) {
      if (entry.key === HUB_VAULT_META_KEY) continue
      const state = states.get(entry.key)!
      const meta = state.meta
      if (meta.k === 'f') {
        const p = meta.p
        if (entry.deleted) {
          files[p] = { hash: '', size: 0, mtime: meta.m, deleted: true }
        } else {
          files[p] = { hash: meta.h, size: meta.s, mtime: meta.m }
        }
      } else if (meta.k === 'd') {
        if (entry.deleted) {
          dataDeleted[meta.c] ??= {}
          dataDeleted[meta.c]![meta.i] = meta.t ?? 0
        } else {
          data[meta.c] ??= {}
          data[meta.c]![meta.i] = meta.h
        }
      }
    }

    const manifest: Manifest = {
      protocol: 1,
      deviceId: this.peerId,
      deviceName: this.deviceName,
      platform: this.platform,
      hasServer: false,
      rev: raw.seq,
      files,
      data,
      dataDeleted,
    }
    return { seq: raw.seq, tombstoneFloor: raw.tombstoneFloor, entries: states, manifest }
  }

  async state(): Promise<Manifest> {
    const snapshot = await this.buildHead()
    this.head = snapshot
    return snapshot.manifest
  }

  private async ensureHead(): Promise<HeadSnapshot> {
    if (!this.head) await this.state()
    if (!this.head) throw new SyncHttpError('bad-response')
    return this.head
  }

  private async uploadSealed(bytes: Uint8Array): Promise<{ blobId: string; ctSize: number }> {
    const sealed = await sealHubBlob(this.vk, this.vaultId, bytes, await this.keys())
    const uploaded = await uploadHubBlobEnvelope(this.blob, sealed.bytes)
    return { blobId: uploaded.blobId, ctSize: sealed.bytes.length }
  }

  async putFile(path: string, bytes: Uint8Array): Promise<void> {
    try {
      await this.ensureHead()
      const key = await this.fileKey(path)
      const hash = sha256(bytes)
      const uploaded = await this.uploadSealed(bytes)
      this.staged.set(key, {
        kind: 'put',
        tag: 'f',
        key,
        path,
        hash,
        size: bytes.length,
        mtime: this.now(),
        blobId: uploaded.blobId,
        ctSize: uploaded.ctSize,
      })
    } catch (error) {
      throw toSyncError(error)
    }
  }

  async deleteFile(path: string): Promise<void> {
    try {
      await this.ensureHead()
      const key = await this.fileKey(path)
      this.staged.set(key, { kind: 'del', tag: 'f', key, path })
    } catch (error) {
      throw toSyncError(error)
    }
  }

  async putData(collection: string, entries: Array<{ id: string; record: unknown }>): Promise<void> {
    try {
      await this.ensureHead()
      for (const item of entries) {
        const key = await this.recordKey(collection, item.id)
        if (item.record === null || item.record === undefined) {
          this.staged.set(key, { kind: 'del', tag: 'd', key, collection, id: item.id })
          continue
        }
        const bytes = utf8Encode(canonical(item.record))
        const hash = sha256(bytes)
        const uploaded = await this.uploadSealed(bytes)
        this.staged.set(key, {
          kind: 'put',
          tag: 'd',
          key,
          collection,
          id: item.id,
          hash,
          blobId: uploaded.blobId,
          ctSize: uploaded.ctSize,
        })
      }
    } catch (error) {
      throw toSyncError(error)
    }
  }

  async download(path: string, expectedHash?: string): Promise<Uint8Array> {
    try {
      const head = await this.ensureHead()
      let found: { entry: HubEntry; meta: HubFileMeta } | undefined
      for (const state of head.entries.values()) {
        if (state.meta.k === 'f' && state.meta.p === path) {
          found = { entry: state.entry, meta: state.meta }
          break
        }
      }
      if (!found || found.entry.deleted || found.entry.blobId === null) {
        throw new SyncHttpError('not-found', 404)
      }
      if (expectedHash && expectedHash !== found.meta.h) {
        throw new SyncHttpError('blob-mismatch')
      }
      const plain = await downloadHubBlob(this.blob, this.vk, found.entry.blobId, {
        derived: await this.keys(),
      })
      if (plain.length !== found.meta.s || sha256(plain) !== found.meta.h) {
        throw new SyncHttpError('blob-mismatch')
      }
      return plain
    } catch (error) {
      throw toSyncError(error)
    }
  }

  async getFile(
    path: string,
    offset: number,
    length: number,
  ): Promise<{ data: Uint8Array; total: number; hash: string }> {
    const bytes = await this.download(path)
    const start = Math.max(0, Math.floor(offset))
    const end = Math.min(bytes.length, start + Math.max(0, Math.floor(length)))
    return { data: bytes.subarray(start, end), total: bytes.length, hash: sha256(bytes) }
  }

  async getData(collection: string, ids: string[]): Promise<Record<string, unknown>> {
    try {
      const head = await this.ensureHead()
      const out: Record<string, unknown> = {}
      for (const id of ids) {
        const key = await this.recordKey(collection, id)
        const state = head.entries.get(key)
        if (!state || state.entry.deleted || state.meta.k !== 'd' || state.entry.blobId === null) continue
        const meta = state.meta
        const plain = await downloadHubBlob(this.blob, this.vk, state.entry.blobId, {
          derived: await this.keys(),
        })
        if (sha256(plain) !== meta.h) throw new SyncHttpError('blob-mismatch')
        let parsed: unknown
        try {
          parsed = JSON.parse(utf8Decode(plain))
        } catch {
          throw new SyncHttpError('blob-mismatch')
        }
        if (!isRecord(parsed) || hashRecord(parsed) !== meta.h) {
          throw new SyncHttpError('blob-mismatch')
        }
        out[id] = parsed
      }
      return out
    } catch (error) {
      throw toSyncError(error)
    }
  }

  /** 规范化候选（去掉与 head 相同的 put / 已删或不存在的 del）并封 metaC 生成 ops；commit 与 commitPending 共用。 */
  private async buildCommitOps(
    candidates: Map<string, Staged>,
    head: HeadSnapshot,
  ): Promise<HubCommitOp[]> {
    const derived = await this.keys()
    for (const [key, candidate] of [...candidates.entries()]) {
      const current = head.entries.get(key)
      if (candidate.kind === 'put') {
        const currentHash =
          current && !current.entry.deleted && current.meta.k !== 'v' ? current.meta.h : ''
        if (currentHash !== '' && currentHash === candidate.hash) candidates.delete(key)
      } else if (!current || current.entry.deleted) {
        candidates.delete(key)
      }
    }
    const ops: HubCommitOp[] = []
    for (const [key, candidate] of candidates) {
      const current = head.entries.get(key)
      // put 可覆盖 tombstone（恢复/重建）：expectRev 必须是当前 tombstone 的 rev；del 的候选已在上面去掉 tombstone/不存在。
      const expectRev = current ? current.entry.rev : 0
      const v = expectRev + 1
      if (candidate.kind === 'del') {
        if (!current || current.entry.deleted) continue
        if (candidate.tag === 'f') {
          const meta: HubFileMeta = {
            k: 'f',
            p: candidate.path,
            h: EMPTY_HASH,
            s: 0,
            m: this.now(),
            t: this.now(),
          }
          ops.push({
            op: 'del',
            key,
            expectRev,
            v,
            metaC: await sealHubMeta(this.vk, { vaultId: this.vaultId, key, v, meta }, derived),
          })
        } else {
          const meta: HubRecordMeta = {
            k: 'd',
            c: candidate.collection,
            i: candidate.id,
            h: EMPTY_HASH,
            t: this.now(),
          }
          ops.push({
            op: 'del',
            key,
            expectRev,
            v,
            metaC: await sealHubMeta(this.vk, { vaultId: this.vaultId, key, v, meta }, derived),
          })
        }
        continue
      }
      const meta: HubEntryMeta =
        candidate.tag === 'f'
          ? { k: 'f', p: candidate.path, h: candidate.hash, s: candidate.size, m: candidate.mtime }
          : { k: 'd', c: candidate.collection, i: candidate.id, h: candidate.hash }
      ops.push({
        op: 'put',
        key,
        expectRev,
        v,
        blobId: candidate.blobId,
        ctSize: candidate.ctSize,
        metaC: await sealHubMeta(this.vk, { vaultId: this.vaultId, key, v, meta }, derived),
      })
    }
    return ops
  }

  /** 一次 POST /commit（新 commitId、不自动重试/重放）；成功后丢弃 head 缓存。 */
  private async postCommitOps(ops: HubCommitOp[]): Promise<void> {
    // 新 commitId 每次调用随机；不跨同步复用；不做自动重试/重放（stale 由引擎下一轮重新 state/规划）。
    const res = await this.requestJson('POST', '/commit', { commitId: randomHex(16), ops })
    if (res.ok !== true || typeof res.seq !== 'number') throw new SyncHttpError('bad-response')
    // commit 已由服务端把本设备 cursor 设为 seq'；记录到内存，后续 confirmCursor(旧 observedSeq) 可跳过。
    this._lastConfirmedSeq = Math.max(this._lastConfirmedSeq, res.seq)
    this.head = undefined
  }

  /**
   * 仅提交本次 engine payload 明确陈述的 files/data/dataDeleted → 一次 POST /commit（不重试、不自动重放）。
   * staged 只是被 payload 列出的 key 的 blob/内容来源；未被 payload 引用的 staged（例如 flushPending 为冲突路径
   * 预先 put/delete 的内容）一律不进入 ops，避免静默覆盖远端或删除远端修改。无论成功失败，结束后清空本轮 staged。
   * 空 ops 不发送请求（服务端也接受空 commit 为 no-op，但正常路径不发）。
   * 409 stale / 401 / 429 / 5xx / 网络 → SyncHttpError；成功后清 staged 并丢弃 head 缓存（下次 state 重取）。
   */
  async commit(payload: CommitPayload): Promise<void> {
    try {
      const head = await this.ensureHead()
      // payload 是唯一权威：candidates 只能由 files/data/dataDeleted 显式列出的 key 填充。
      // 不能以 this.staged 为起点，否则 pendingPush 经 flushPending 留下的 staged put/del 会绕过 agreed 语义被提交。
      const candidates = new Map<string, Staged>()

      for (const [path, newHash] of Object.entries(payload.files ?? {})) {
        const key = await this.fileKey(path)
        const current = head.entries.get(key)
        const currentHash = current && !current.entry.deleted && current.meta.k === 'f' ? current.meta.h : ''
        if (newHash === currentHash) {
          candidates.delete(key)
          continue
        }
        if (newHash === '') {
          if (current && !current.entry.deleted) {
            candidates.set(key, { kind: 'del', tag: 'f', key, path })
          } else {
            candidates.delete(key)
          }
          continue
        }
        const staged = this.staged.get(key)
        if (!staged || staged.kind !== 'put' || staged.tag !== 'f' || staged.path !== path || staged.hash !== newHash) {
          throw new SyncHttpError('not-staged')
        }
        candidates.set(key, staged)
      }

      for (const [collection, bucket] of Object.entries(payload.data ?? {})) {
        for (const [id, newHash] of Object.entries(bucket ?? {})) {
          const key = await this.recordKey(collection, id)
          const current = head.entries.get(key)
          const currentHash = current && !current.entry.deleted && current.meta.k === 'd' ? current.meta.h : ''
          if (newHash === currentHash) {
            candidates.delete(key)
            continue
          }
          const staged = this.staged.get(key)
          if (!staged || staged.kind !== 'put' || staged.tag !== 'd' || staged.collection !== collection || staged.id !== id || staged.hash !== newHash) {
            throw new SyncHttpError('not-staged')
          }
          candidates.set(key, staged)
        }
      }

      for (const [collection, bucket] of Object.entries(payload.dataDeleted ?? {})) {
        for (const [id] of Object.entries(bucket ?? {})) {
          const key = await this.recordKey(collection, id)
          const current = head.entries.get(key)
          if (!current || current.entry.deleted) {
            candidates.delete(key)
            continue
          }
          candidates.set(key, { kind: 'del', tag: 'd', key, collection, id })
        }
      }

      const ops = await this.buildCommitOps(candidates, head)
      if (ops.length === 0) return
      await this.postCommitOps(ops)
    } catch (error) {
      throw toSyncError(error)
    } finally {
      // 本轮结束（成功/失败/stale/not-staged/0 op）都清空 staged；未 agreed 的绝不跨轮传播，下一轮 lock 也会清。
      this.staged.clear()
    }
  }

  /**
   * H3 复核修复（resolve 收敛）：仅在 runPeerSync 的 flushPending 之后、再次 state() 之前被调用。
   * 此时 staged 中的条目全部来自 flushPending（本轮 lock 已清空更早 staged；普通 putFile 都只在 flushPending 中发生）：
   * 冲突解决/离线 pending 的 file put/del、record put/del 由这里显式提交，然后引擎重新 state/规划。
   * - 与 head 相同的 put、已 tombstone/不存在的 del 跳过；全空不发请求（resolve 'remote' 不涨 seq）。
   * - 仍用 headMap 当前 rev 做 expectRev（并发冲突 → 409 stale 抛出，本轮失败、基线不更新）。
   * - 不自动重试/重放；成功/失败 finally 清空本轮 staged。pendingPush 已由 flushPending 移除，失败后本地内容保留，
   *   下一轮按 state 重新规划（可能再次进冲突），不会偷偷提交失败 pending。
   * - 普通 commit(payload) 不走这里，仍只提交 agreed payload 中明确列出的 key。
   */
  async commitPending(): Promise<void> {
    try {
      const head = await this.ensureHead()
      const candidates = new Map<string, Staged>(this.staged)
      const ops = await this.buildCommitOps(candidates, head)
      if (ops.length === 0) return
      await this.postCommitOps(ops)
    } catch (error) {
      throw toSyncError(error)
    } finally {
      this.staged.clear()
    }
  }

  /**
   * H4：显式确认设备游标（POST /cursor {seq}）。只读成功(0-op commit)时由 runPeerSync 调；
   * 单调：seq <= lastConfirmedSeq 时本地短路不发请求；成功用响应 cursor 更新内存 lastConfirmedSeq。
   * 不修改 head/staged；失败抛 SyncHttpError（engine 外层 best-effort 吞掉，不影响本轮）。
   */
  async confirmCursor(seq: number): Promise<void> {
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      throw new SyncHttpError('bad-request')
    }
    if (seq <= this._lastConfirmedSeq) return
    try {
      const res = await this.requestJson('POST', '/cursor', { seq })
      if (res.ok !== true || typeof res.cursor !== 'number' || !Number.isSafeInteger(res.cursor)) {
        throw new SyncHttpError('bad-response')
      }
      this._lastConfirmedSeq = Math.max(this._lastConfirmedSeq, res.cursor)
    } catch (error) {
      throw toSyncError(error)
    }
  }

  /**
   * H3 VK/vaultmeta 引导：空库首条 commit 创建 `_vaultmeta`（v=1, expectRev=0）。
   * 若已存在则用 state() 完整解密校验（错 VK 会抛错）；已存在且可解 → {created:false}。
   * 非空但缺 `_vaultmeta` → SyncHttpError('vaultmeta-missing')（按设计不可能由本服务端产生）。
   */
  async bootstrapVaultMeta(input: {
    name: string
    createdAt?: number
    minClient?: string
  }): Promise<{ created: boolean; meta?: HubVaultMeta }> {
    if (typeof input.name !== 'string' || input.name.length === 0) throw new SyncHttpError('bad-request')
    try {
      const raw = await this.fetchHeadRaw()
      const existing = raw.entries.find((e) => e.key === HUB_VAULT_META_KEY)
      if (existing) {
        await this.state()
        return { created: false, meta: this._vaultMeta }
      }
      if (raw.seq !== 0 || raw.entries.length > 0) throw new SyncHttpError('vaultmeta-missing')
      const now = this.now()
      const meta: HubVaultMeta = {
        name: input.name,
        createdAt: input.createdAt ?? now,
        format: HUB_FORMAT,
        minClient: input.minClient ?? '0.1.0',
      }
      if (!isHubVaultMeta(meta)) throw new SyncHttpError('bad-request')
      const derived = await this.keys()
      const sealed = await sealHubVaultMeta(this.vk, this.vaultId, meta, derived)
      await uploadHubBlobEnvelope(this.blob, sealed.bytes)
      const metaC = await sealHubMeta(
        this.vk,
        {
          vaultId: this.vaultId,
          key: HUB_VAULT_META_KEY,
          v: 1,
          meta: hubVaultMetaEntryMeta(meta, now),
        },
        derived,
      )
      try {
        const res = await this.requestJson('POST', '/commit', {
          commitId: randomHex(16),
          ops: [
            {
              op: 'put',
              key: HUB_VAULT_META_KEY,
              expectRev: 0,
              v: 1,
              blobId: sealed.blobId,
              ctSize: sealed.bytes.length,
              metaC,
            },
          ],
        })
        if (res.ok !== true) throw new SyncHttpError('bad-response')
        // 创建成功路径也要立即可读：此前只在 state()/buildHead 里赋值，create-only 后 getter 为 undefined。
        this._vaultMeta = meta
        this.head = undefined
        return { created: true, meta }
      } catch (error) {
        const syncError = toSyncError(error)
        if (syncError.code === 'stale') {
          // 另一台设备抢先创建了 _vaultmeta：按 state() 完整校验后幂等返回。
          await this.state()
          return { created: false, meta: this._vaultMeta }
        }
        throw syncError
      }
    } catch (error) {
      throw toSyncError(error)
    }
  }
}

/** 方便调用方：新建 transport 并创建 _vaultmeta（要求库为空；若已存在则校验并返回 created:false）。 */
export async function bootstrapHubVaultMeta(
  options: HubPeerTransportOptions,
  input: { name: string; createdAt?: number; minClient?: string },
): Promise<{ transport: HubPeerTransport; created: boolean; meta?: HubVaultMeta }> {
  const transport = new HubPeerTransport(options)
  const result = await transport.bootstrapVaultMeta(input)
  return { transport, ...result }
}
