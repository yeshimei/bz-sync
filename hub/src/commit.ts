/**
 * Hub H3：commit 校验与原子应用（在 vault 锁内的草稿 VaultRecord 上运行）。
 * 设计目标：全量预检通过后才改 seq/entries/refs/commits；任何失败抛 HubCommitError，mutateVault 不保存草稿。
 * 校验错误只返回固定静态 message / code，不回显 token、metaC、路径或请求体。
 */
import { sha256Text } from '../../src/core/hash'
import type {
  HubErrorCode,
  HubStaleConflict,
} from '../../src/core/hub-protocol'
import {
  HUB_MAX_META_BYTES,
  HUB_VAULT_META_KEY,
  fromBase64Url,
  isHubBlobId,
  isHubEntryKey,
  toBase64Url,
} from '../../src/core/hub-protocol'
import { isReservedKey, isValidCommitId } from './auth'
import type {
  BlobRefs,
  CommitRecord,
  HeadEntry,
  VaultRecord,
} from './store'

export const MAX_COMMIT_OPS = 10_000
export const COMMIT_TTL_MS = 24 * 60 * 60 * 1000
export const COMMIT_MAX_RECORDS = 10_000

export class HubCommitError extends Error {
  constructor(
    readonly status: number,
    readonly code: HubErrorCode,
    message?: string,
    readonly conflicts?: HubStaleConflict[],
  ) {
    super(message ?? code)
    this.name = 'HubCommitError'
  }
}

interface NormPut {
  op: 'put'
  key: string
  expectRev: number
  v: number
  blobId: string
  ctSize: number
  metaC: string
}
interface NormDel {
  op: 'del'
  key: string
  expectRev: number
  v: number
  metaC: string
}
type NormOp = NormPut | NormDel

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bad(message: string): HubCommitError {
  return new HubCommitError(400, 'bad-request', message)
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** 合法 M1 metaC：base64url（规范无填充）+ 解码 ≥30B（M1 头 14B + GCM tag 16B）+ 魔数 `M1`；长度 ≤16 KiB。 */
function validateMetaC(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw bad('metaC must be a base64url string')
  if (value.length > HUB_MAX_META_BYTES) throw new HubCommitError(413, 'too-large', 'metaC is too large')
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw bad('invalid metaC')
  const raw = fromBase64Url(value)
  if (!raw || raw.length < 30 || raw[0] !== 0x4d || raw[1] !== 0x31) throw bad('invalid metaC')
  if (toBase64Url(raw) !== value) throw bad('invalid metaC')
  return value
}

function normalizeOps(rawOps: unknown): NormOp[] {
  if (!Array.isArray(rawOps)) throw bad('ops must be an array')
  if (rawOps.length > MAX_COMMIT_OPS) throw new HubCommitError(400, 'too-many-ops', 'too many ops')
  const ops: NormOp[] = []
  for (const raw of rawOps) {
    if (!isRecord(raw)) throw bad('invalid op')
    const op = raw.op
    if (op !== 'put' && op !== 'del') throw bad('invalid op')
    const key = raw.key
    if (
      typeof key !== 'string' ||
      !isHubEntryKey(key) ||
      isReservedKey(key) ||
      key === '.' ||
      key === '..'
    ) {
      throw bad('invalid key')
    }
    const expectRev = raw.expectRev
    const v = raw.v
    if (!isNonNegSafeInt(expectRev) || !isNonNegSafeInt(v)) throw bad('invalid expectRev/v')
    if (v !== expectRev + 1) throw bad('v must equal expectRev + 1')
    const metaC = validateMetaC(raw.metaC)
    if (op === 'put') {
      const blobId = raw.blobId
      const ctSize = raw.ctSize
      if (typeof blobId !== 'string' || !isHubBlobId(blobId)) throw bad('invalid blobId')
      if (!isNonNegSafeInt(ctSize)) throw bad('invalid ctSize')
      ops.push({ op: 'put', key, expectRev, v, blobId, ctSize, metaC })
    } else {
      // 删除不要求/不读取 blobId/ctSize（客户端可能忽略）；expectRev 必须 >0（del 不能针对不存在条目）。
      if (expectRev < 1) throw bad('del requires expectRev > 0')
      ops.push({ op: 'del', key, expectRev, v, metaC })
    }
  }
  return ops
}

function opsHashOf(ops: NormOp[]): string {
  const canonical = ops.map((op) =>
    op.op === 'put'
      ? ['put', op.key, op.expectRev, op.v, op.blobId, op.ctSize, op.metaC]
      : ['del', op.key, op.expectRev, op.v, op.metaC],
  )
  return sha256Text(JSON.stringify(canonical))
}

function toConflict(entry: HeadEntry): HubStaleConflict {
  return {
    key: entry.key,
    rev: entry.rev,
    v: entry.v,
    deleted: entry.deleted,
    blobId: entry.blobId,
    ctSize: entry.ctSize,
    metaC: entry.metaC,
  }
}

/** 24h 过期 + 10000 条容量上限（超出淘汰 at 最早的）。reserveForNew=true 时为即将追加的新记录预留 1 个位置。 */
function pruneCommits(vault: VaultRecord, now: number, reserveForNew = false): void {
  const commits = vault.commits
  if (!commits) return
  for (const [id, record] of Object.entries(commits)) {
    if (now - record.at >= COMMIT_TTL_MS) delete commits[id]
  }
  const ids = Object.keys(commits)
  const overflow = ids.length - (COMMIT_MAX_RECORDS - (reserveForNew ? 1 : 0))
  if (overflow > 0) {
    ids.sort((a, b) => commits[a]!.at - commits[b]!.at)
    for (const id of ids.slice(0, overflow)) delete commits[id]
  }
  if (Object.keys(commits).length === 0) delete vault.commits
}

export interface CommitApplyContext {
  now: number
  tokenHash: string
  statBlob(blobId: string): Promise<{ size: number } | null>
}

export interface CommitApplied {
  seq: number
  applied: number
}

/**
 * 全量预检 → 原子应用：
 * 序：commitId/ops 结构校验 → 设备鉴权/吊销 → prune/幂等重放（任何状态规则之前）
 *     → `_vaultmeta`/首条/重复 key → key 存在性与 rev（unknown-key / stale）
 *     → blob 存在/ctSize、quota → 应用 seq/entries/refs/commits/device cursor。
 * 空 ops：无操作；seq 不变、applied=0；记录幂等表（同 commitId 重放返回相同结果），不改 head/refs/cursor。
 */
export async function applyHubCommit(
  vault: VaultRecord,
  input: { commitId: unknown; ops: unknown },
  ctx: CommitApplyContext,
): Promise<CommitApplied> {
  const { commitId, ops: rawOps } = input
  if (typeof commitId !== 'string' || !isValidCommitId(commitId)) throw bad('invalid commitId')
  const ops = normalizeOps(rawOps)
  const opsHash = opsHashOf(ops)

  const device = Object.values(vault.devices).find((d) => d.tokenHash === ctx.tokenHash)
  if (!device) throw new HubCommitError(401, 'unauthorized')
  if (device.revokedAt !== undefined) throw new HubCommitError(401, 'device-revoked')

  // 幂等重放必须在任何状态相关校验（_vaultmeta/首条/重复 key/stale/blob）之前：
  // 首条创建 `_vaultmeta` 的 commit 成功后，seq 已是 1；原样重发必须返回首次结果，而不是被「_vaultmeta 只能首条创建」拒绝。
  pruneCommits(vault, ctx.now)
  const existing =
    vault.commits && Object.hasOwn(vault.commits, commitId) ? vault.commits[commitId] : undefined
  if (existing) {
    if (existing.opsHash !== opsHash) {
      throw new HubCommitError(409, 'commit-replay-mismatch', 'commitId was used with different ops')
    }
    return { seq: existing.seq, applied: existing.applied }
  }

  // _vaultmeta：仅允许「vault 还没有任何 commit（seq=0）」的首条 commit 以 expectRev=0/v=1 创建；
  // 之后不允许更新/删除（H3 v1 不做库名变更）。首条非空 commit 必须包含它，避免留下永远无法 bootstrap 的库。
  // 例外：已有 commit 且 `_vaultmeta` 已存在时，再来一条 expectRev=0/v=1 的合法创建尝试（并发 bootstrap 的
  // 后到者）不是 bad-request，而是普通乐观锁 stale（在下面语义预检产生 409 stale + conflicts），整批不应用。
  // 已有 commit 但缺失 `_vaultmeta`（仅旧/H1 兼容的异常状态）仍 400，因为此时创建出来的 rev 不会是 1，违反状态约束。
  const hasVaultMeta = ops.some((op) => op.key === HUB_VAULT_META_KEY)
  const hasExistingVaultMeta = Boolean(vault.entries && Object.hasOwn(vault.entries, HUB_VAULT_META_KEY))
  for (const op of ops) {
    if (op.key !== HUB_VAULT_META_KEY) continue
    if (op.op !== 'put' || op.expectRev !== 0 || op.v !== 1) {
      throw bad('_vaultmeta is only allowed as the first put with expectRev=0 and v=1')
    }
    if (vault.seq !== 0 && !hasExistingVaultMeta) {
      throw bad('_vaultmeta is only allowed as the first put with expectRev=0 and v=1')
    }
  }
  if (ops.length > 0 && vault.seq === 0 && !hasVaultMeta) {
    throw bad('the first commit must create _vaultmeta')
  }

  // 同一 commit 内 key 唯一。
  const seenKeys = new Set<string>()
  for (const op of ops) {
    if (seenKeys.has(op.key)) throw new HubCommitError(400, 'conflict-key', 'duplicate key in commit')
    seenKeys.add(op.key)
  }

  if (ops.length === 0) {
    pruneCommits(vault, ctx.now, true)
    const record: CommitRecord = {
      commitId,
      deviceId: device.deviceId,
      seq: vault.seq,
      applied: 0,
      opsHash,
      at: ctx.now,
    }
    vault.commits ??= {}
    vault.commits[commitId] = record
    return { seq: vault.seq, applied: 0 }
  }

  const entries = vault.entries ?? {}
  const conflicts: HubStaleConflict[] = []
  let staleMissing = false
  for (const op of ops) {
    const current = Object.hasOwn(entries, op.key) ? entries[op.key] : undefined
    if (op.op === 'del') {
      if (!current) throw new HubCommitError(400, 'unknown-key', 'cannot delete an unknown key')
      if (current.deleted || current.rev !== op.expectRev) conflicts.push(toConflict(current))
      continue
    }
    // put
    if (op.expectRev === 0) {
      if (current) conflicts.push(toConflict(current))
    } else if (!current) {
      staleMissing = true
    } else if (current.rev !== op.expectRev) {
      conflicts.push(toConflict(current))
    }
  }
  if (conflicts.length > 0 || staleMissing) {
    throw new HubCommitError(409, 'stale', 'head changed since it was read', conflicts)
  }

  // blob 校验：必须已经完整上传（H2 文件/metadata）；ctSize 必须与实际密文字节一致。
  const puts = ops.filter((op): op is NormPut => op.op === 'put')
  for (const op of puts) {
    const stat = await ctx.statBlob(op.blobId)
    if (!stat) throw new HubCommitError(400, 'blob-missing', 'referenced blob is not uploaded')
    if (stat.size !== op.ctSize) throw new HubCommitError(400, 'blob-mismatch', 'ctSize does not match the stored blob')
  }
  // 配额：blob 字节在 H2 上传时已计入 used；commit 不新增密文字节，只做防御性校验（删除不释放配额）。
  if (puts.length > 0) {
    const used = Object.values(vault.blobs ?? {}).reduce((sum, blob) => sum + blob.ctSize, 0)
    if (used > vault.quotaBytes) throw new HubCommitError(413, 'quota-exceeded', 'vault quota exceeded')
  }

  // ---- 应用（草稿；写盘失败由 mutateVault 丢弃） ----
  const seq = vault.seq + 1
  const nextEntries: Record<string, HeadEntry> = { ...entries }
  for (const op of ops) {
    nextEntries[op.key] =
      op.op === 'put'
        ? {
            key: op.key,
            rev: seq,
            v: op.v,
            deleted: false,
            blobId: op.blobId,
            ctSize: op.ctSize,
            metaC: op.metaC,
            updatedAt: ctx.now,
          }
        : {
            key: op.key,
            rev: seq,
            v: op.v,
            deleted: true,
            blobId: null,
            ctSize: 0,
            metaC: op.metaC,
            updatedAt: ctx.now,
          }
  }
  vault.seq = seq
  vault.entries = nextEntries

  // blobRefs：保留非 head refs（H7 历史等将来用），head:* 根据新 head 全量重建。
  const nextRefs: BlobRefs = {}
  for (const [blobId, refs] of Object.entries(vault.blobRefs ?? {})) {
    const keep = refs.filter((ref) => !ref.startsWith('head:'))
    if (keep.length > 0) nextRefs[blobId] = keep
  }
  for (const entry of Object.values(nextEntries)) {
    if (!entry.deleted && entry.blobId) {
      const refs = nextRefs[entry.blobId] ?? (nextRefs[entry.blobId] = [])
      refs.push(`head:${entry.key}`)
    }
  }
  if (Object.keys(nextRefs).length > 0) vault.blobRefs = nextRefs
  else delete vault.blobRefs

  pruneCommits(vault, ctx.now, true)
  vault.commits ??= {}
  vault.commits[commitId] = {
    commitId,
    deviceId: device.deviceId,
    seq,
    applied: ops.length,
    opsHash,
    at: ctx.now,
  }
  device.cursor = seq
  device.lastSeenAt = ctx.now
  return { seq, applied: ops.length }
}
