/**
 * 同步接口的共享处理层：HTTP 与 WebSocket 只负责搬运和鉴权，
 * 具体 op 的语义都在这里，避免两套传输各写一遍。
 */
import { fromBase64, toBase64 } from '../core/bytes'
import { sha256 } from '../core/hash'
import type { ApiRequest, CommitRequest } from '../core/protocol'
import type { Manifest } from '../core/types'

export interface PairInfo {
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
}

export interface PairResult {
  token: string
  peerId: string
}

/** 传输层与引擎之间的公共依赖；HTTP / WS 服务端都实现它。 */
export interface ApiDeps {
  deviceId: string
  deviceName(): string
  platform: 'desktop' | 'mobile'
  encryption: boolean
  getManifest(): Manifest
  readFile(path: string): Promise<Uint8Array>
  /** 可选：服务端缓存整文件与哈希，避免每个分块都重读/重算 */
  readFileCached?(path: string): Promise<{ bytes: Uint8Array; hash: string }>
  writeFile(path: string, bytes: Uint8Array, peerId?: string): Promise<void>
  deleteFile(path: string, peerId?: string): Promise<void>
  getData(collection: string, ids: string[]): Promise<Record<string, unknown>>
  putData(collection: string, entries: Array<{ id: string; record: unknown }>): Promise<void>
  commit(peerId: string, req: CommitRequest): Promise<void>
  getPairCode(): { code: string; expiresAt: number; secret?: string }
  pair(info: PairInfo): Promise<PairResult>
  /** S7 发现一键配对：判断请求设备是否已配对（已配对明确拒绝） */
  hasPeer?(deviceId: string): boolean
  findPeerByKey(key: string, encrypted: boolean): { id: string; token: string } | null
  /** 全局同步锁；不传时退回旧的 per-connection 锁表 */
  syncLock?: {
    acquire(peerId: string): boolean
    touch(peerId: string): void
    release(peerId: string): void
    current(): string | null
  }
  /** 请求 nonce/时间戳去重；不传时不检查（测试/独立使用） */
  checkReplay?(peerId: string, nonce: string, timestamp: number): boolean
  maxUploadBytes?(): number
  log?(message: string): void
}

export interface PendingUpload {
  parts: Uint8Array[]
  received: number
  total: number
  hash: string
  at: number
}

/** 一条连接自己的临时状态：半截上传和锁互不干扰。 */
export interface ApiContext {
  peerId: string
  pending: Map<string, PendingUpload>
  locks: Map<string, number>
}

export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024
export const PENDING_TTL_MS = 10 * 60_000
export const LOCK_TTL_MS = 2 * 60_000

const WRITE_OPS = new Set<ApiRequest['op']>(['file-put', 'file-del', 'data-put', 'commit'])

function isBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const value = error as { code?: unknown; message?: unknown }
  return value.code === 'busy' || value.message === 'busy'
}

/** 没有注入全局 SyncLock 时的兜底：ctx.locks 也保持“同一时刻只有一个 owner”。 */
function fallbackOwner(ctx: ApiContext, now: number): string | null {
  let owner: string | null = null
  for (const [peerId, at] of [...ctx.locks]) {
    if (now - at >= LOCK_TTL_MS) {
      ctx.locks.delete(peerId)
      continue
    }
    if (owner === null) owner = peerId
  }
  return owner
}

function touchLock(deps: ApiDeps, ctx: ApiContext): void {
  if (deps.syncLock) {
    deps.syncLock.touch(ctx.peerId)
    return
  }
  const now = Date.now()
  const at = ctx.locks.get(ctx.peerId)
  if (at !== undefined && now - at < LOCK_TTL_MS) ctx.locks.set(ctx.peerId, now)
}

function ownsWriteLock(deps: ApiDeps, ctx: ApiContext): boolean {
  if (deps.syncLock) return deps.syncLock.current() === ctx.peerId
  return fallbackOwner(ctx, Date.now()) === ctx.peerId
}

/**
 * 处理一条已鉴权的请求。返回的 payload 由传输层按需加密后发出。
 * 不处理 hello / pair：那是建立连接阶段的事，各传输自己管。
 */
export async function handleApiRequest(
  deps: ApiDeps,
  ctx: ApiContext,
  body: ApiRequest,
): Promise<unknown> {
  touchLock(deps, ctx)
  // 写 op 必须先持有全局同步锁；只读 op 不受锁限制
  if (WRITE_OPS.has(body.op) && !ownsWriteLock(deps, ctx)) return { ok: false, error: 'busy' }
  const runWrite = async (work: () => Promise<void>): Promise<{ ok: true } | { ok: false; error: 'busy' }> => {
    try {
      await work()
      return { ok: true }
    } catch (error) {
      if (isBusyError(error)) return { ok: false, error: 'busy' }
      throw error
    }
  }
  switch (body.op) {
    case 'ping':
      return { ok: true, deviceId: deps.deviceId, at: Date.now() }

    case 'state':
      return { ok: true, manifest: deps.getManifest() }

    case 'file-get': {
      const cached = deps.readFileCached
        ? await deps.readFileCached(body.path)
        : null
      const all = cached?.bytes ?? (await deps.readFile(body.path))
      const hash = cached?.hash ?? sha256(all)
      const offset = Math.max(0, Number(body.offset) || 0)
      const length = Math.max(0, Number(body.length) || all.length)
      const slice = all.subarray(offset, Math.min(all.length, offset + length))
      return {
        ok: true,
        data: toBase64(slice),
        total: all.length,
        hash,
      }
    }

    case 'upload-status': {
      const uploadKey = `${ctx.peerId}:${body.path}`
      const upload = ctx.pending.get(uploadKey)
      if (!upload) return { ok: true, received: 0 }
      if (Date.now() - upload.at > PENDING_TTL_MS) {
        ctx.pending.delete(uploadKey)
        return { ok: true, received: 0 }
      }
      if (upload.hash !== String(body.hash || '') || upload.total !== Number(body.total)) {
        // total / 整文件 hash 已变：旧半截作废，下次从 0 重新开始
        ctx.pending.delete(uploadKey)
        return { ok: true, received: 0 }
      }
      return { ok: true, received: upload.received }
    }

    case 'file-put': {
      const rawTotal = Number(body.total)
      const maxBytes = deps.maxUploadBytes?.() ?? MAX_UPLOAD_BYTES
      if (!Number.isFinite(rawTotal) || !Number.isInteger(rawTotal) || rawTotal < 0) {
        return { ok: false, error: 'invalid-total' }
      }
      const total = rawTotal
      if (total > maxBytes) return { ok: false, error: 'file-too-large' }
      const uploadKey = `${ctx.peerId}:${body.path}`
      const hash = String(body.hash || '')
      const now = Date.now()
      let upload = ctx.pending.get(uploadKey)
      if (upload && now - upload.at > PENDING_TTL_MS) {
        ctx.pending.delete(uploadKey)
        upload = undefined
      }
      if (upload && (upload.total !== total || upload.hash !== hash)) {
        // 换了文件版本/大小：丢弃旧半截，从 0 重新收
        ctx.pending.delete(uploadKey)
        upload = undefined
      }
      const received = upload?.received ?? 0
      const offset = Number(body.offset)
      if (!Number.isInteger(offset) || offset < 0 || offset !== received) {
        // 重复块/跳块/错位：绝不追加，把服务端已收连续字节数带回去让客户端续或重来
        return { ok: false, error: 'offset-mismatch', received }
      }
      const chunk = fromBase64(String(body.data || ''))
      // 还有一个非空剩余却发空块：不得 push 空 parts/刷新 at/无限续会话（零字节文件 total===0 仍允许）
      if (chunk.length === 0 && received < total) return { ok: false, error: 'size-mismatch' }
      if (received + chunk.length > total) return { ok: false, error: 'size-mismatch' }
      if (!upload) {
        upload = { parts: [], received: 0, total, hash, at: now }
        ctx.pending.set(uploadKey, upload)
      }
      upload.parts.push(chunk)
      upload.received += chunk.length
      upload.at = now
      if (upload.received === total) {
        const all = new Uint8Array(upload.received)
        let off = 0
        for (const part of upload.parts) {
          all.set(part, off)
          off += part.length
        }
        // 收齐后无论成败都清半截会话；hash 不符不落目标、不调用 writeFile
        ctx.pending.delete(uploadKey)
        const actual = sha256(all)
        if (actual !== upload.hash) return { ok: false, error: 'hash-mismatch' }
        const wrote = await runWrite(() => deps.writeFile(body.path, all, ctx.peerId))
        if (!wrote.ok) return wrote
        return { ok: true, complete: true, hash: actual }
      }
      return { ok: true, complete: false, received: upload.received }
    }

    case 'file-del':
      return await runWrite(() => deps.deleteFile(body.path, ctx.peerId))

    case 'data-get':
      return { ok: true, records: await deps.getData(body.collection, body.ids) }

    case 'data-put':
      return await runWrite(() => deps.putData(body.collection, body.entries))

    case 'commit':
      return await runWrite(() => deps.commit(ctx.peerId, body))

    case 'lock': {
      if (deps.syncLock) return deps.syncLock.acquire(ctx.peerId) ? { ok: true } : { ok: false, error: 'busy' }
      const now = Date.now()
      const owner = fallbackOwner(ctx, now)
      if (owner && owner !== ctx.peerId) return { ok: false, error: 'busy' }
      ctx.locks.clear()
      ctx.locks.set(ctx.peerId, now)
      return { ok: true }
    }

    case 'unlock': {
      if (deps.syncLock) deps.syncLock.release(ctx.peerId)
      else {
        const owner = fallbackOwner(ctx, Date.now())
        if (owner === ctx.peerId) ctx.locks.delete(ctx.peerId)
      }
      return { ok: true }
    }

    default:
      return { ok: false, error: 'unknown-op' }
  }
}

/** 清理超时未完成的半截上传与过期锁。 */
export function sweepApiState(
  pending: Map<string, PendingUpload>,
  locks: Map<string, number>,
  now: number,
): void {
  for (const [key, upload] of pending) {
    if (now - upload.at > PENDING_TTL_MS) pending.delete(key)
  }
  for (const [key, at] of locks) {
    if (now - at > LOCK_TTL_MS) locks.delete(key)
  }
}
