/**
 * Hub H1 文件系统存储（单进程）：
 *   <dataDir>/hub.json                         实例配置 + adminTokenHash（只存 sha256）
 *   <dataDir>/vaults/<vaultId>/vault.json      vault + devices + invites（原子写）
 *   <dataDir>/tmp/                             预留（H2 上传/临时）
 *
 * 约定：JSON 全部「同目录临时文件 + fsync(best-effort) + rename」原子写；文件 0600 / 目录 0700
 * （Windows 上 chmod 失败不报错）。读到的 JSON 形状不对 / schemaVersion 不支持 → 抛 HubStoreError
 * fail-closed，启动时由 CLI 报错退出，绝不当成空库覆盖。
 *
 * H1 只实现 hub.json / vault.json；entries/blobs/uploads 目录与类型留给 H2+（不要在此提前落盘）。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

import {
  HUB_MAX_ENVELOPE_BYTES,
  HUB_MAX_META_BYTES,
  HUB_VAULT_META_KEY,
  isHubBlobId,
  isHubEntryKey,
  isHubInviteId,
  isHubInviteSecret,
  isHubVaultId,
} from '../../src/core/hub-protocol'
import type { Platform } from '../../src/core/types'
import {
  hashToken,
  isPlatform,
  isReservedKey,
  isValidAdminToken,
  isValidCommitId,
  isValidDeviceId,
  timingSafeHexEqual,
} from './auth'

export const HUB_SCHEMA_VERSION = 1
/** 5 GiB */
export const DEFAULT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024
export const DEFAULT_INVITE_TTL_SEC = 600
export const MAX_INVITE_TTL_SEC = 3600
export const INVITE_MAX_USES = 1
/** 过期/已用邀请的 secret 原值清理周期（服务内定时器 + 每次操作/启动时） */
export const INVITE_SWEEP_INTERVAL_MS = 60_000

/** H2：上传分块大小（1 MiB）与固定分块上限 */
export const HUB_CHUNK_BYTES = 1024 * 1024
/** 上传会话空闲 1h 清理、总 TTL 24h（从 createdAt 起） */
export const UPLOAD_IDLE_MS = 60 * 60 * 1000
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000
/** 未被引用/未被上传会话引用的最终 blob 至少保留 24h 宽限期后才可被 GC 删除 */
export const BLOB_GC_GRACE_MS = 24 * 60 * 60 * 1000

export interface HubInstanceConfig {
  defaultQuotaBytes: number
}

export interface HubInstanceFile {
  schemaVersion: typeof HUB_SCHEMA_VERSION
  adminTokenHash: string
  createdAt: number
  config: HubInstanceConfig
}

export interface DeviceRecord {
  deviceId: string
  tokenHash: string
  platform: Platform
  createdAt: number
  lastSeenAt: number
  cursor: number
  revokedAt?: number
}

export interface InviteRecord {
  inviteId: string
  /** 仅在有效期内的未用邀请上出现；兑换成功/过期即删除（lead 修订：验证 HMAC proof 需要原值）。 */
  secret?: string
  /** 仅审计/去重用，不参与验证（sha256(utf8(secret))）。 */
  secretHash: string
  createdBy: string
  createdAt: number
  expiresAt: number
  maxUses: 1
  usedAt?: number
  usedBy?: string
}

/** H2：已完成 blob 的元数据（在 vault.json 的 blobs 里；H1 的旧 vault 文件没有该字段 = 空）。 */
export interface BlobMeta {
  blobId: string
  ctSize: number
  /** 完成落盘时间（毫秒；GC 宽限期从这里起算；测试用注入时钟） */
  createdAt: number
}

/** H2：上传会话元数据（uploads/<uploadId>.json；received 不存这里，以 `.part` 实际长度为准）。 */
export interface UploadSession {
  uploadId: string
  vaultId: string
  blobId: string
  deviceId: string
  /** 最终 envelope 的声明总字节数 */
  size: number
  chunkSize: number
  createdAt: number
  updatedAt: number
}

/** H2：blobRefs 是持久化的 GC 引用保护表（blobId → 不透明 ref 列表，如 `head:<key>` / `history:<key>:<rev>`）。
 * H3 的 commit 维护它；H2 的 GC 只要 ref 列表非空就绝不删除对应 blob。 */
export type BlobRefs = Record<string, string[]>

/** H3：vault head 当前条目（`_vaultmeta` 或 22 字符伪名 → 记录）。rev = 该次 commit 的 vault seq；v = 条目版本。 */
export interface HeadEntry {
  key: string
  rev: number
  v: number
  deleted: boolean
  blobId: string | null
  ctSize: number
  metaC: string
  updatedAt: number
}

/** H3：commit 幂等表记录（commitId → 首次结果 + 规范 ops 哈希）；与 entries/seq 同在 vault.json 一次原子写。 */
export interface CommitRecord {
  commitId: string
  deviceId: string
  seq: number
  applied: number
  opsHash: string
  at: number
}

export interface VaultRecord {
  vaultId: string
  createdAt: number
  /** 整库提交序号；H1 没有 commit，固定 0。 */
  seq: number
  tombstoneFloor: number
  quotaBytes: number
  status: 'active'
  devices: Record<string, DeviceRecord>
  invites: Record<string, InviteRecord>
  /** H2 省略时视为 {}（保持 H1 旧数据/测试对象兼容） */
  blobs?: Record<string, BlobMeta>
  /** H2 省略时视为 {}（持久化引用保护，H3 commit 维护） */
  blobRefs?: BlobRefs
  /** H3 head（全部当前条目，含 tombstone；与 seq 同文件原子提交）；旧 H1/H2 vault 无此字段 = 空 head/seq 0 */
  entries?: Record<string, HeadEntry>
  /** H3 幂等表；旧数据可缺省。24h 过期 + 10000 条上限。 */
  commits?: Record<string, CommitRecord>
}

export type HubStoreErrorCode =
  | 'corrupt-hub'
  | 'corrupt-vault'
  | 'unsupported-schema'
  | 'vault-exists'
  | 'vault-not-found'
  | 'bad-vault-id'
  | 'bad-quota'
  | 'invalid-admin-token'
  | 'bad-upload'
  | 'blob-missing'

export class HubStoreError extends Error {
  constructor(
    readonly code: HubStoreErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'HubStoreError'
  }
}

export interface HubStoreOptions {
  dataDir: string
  /** BZ_HUB_ADMIN_TOKEN / CLI 注入；给出时校验（>=32 字符）并以其 hash 为准。 */
  adminToken?: string
  /** BZ_HUB_DEFAULT_QUOTA / CLI 注入；给出时作为新建库的默认配额并写回 hub.json config。 */
  defaultQuotaBytes?: number
  now?: () => number
}

export function vaultDirPath(dataDir: string, vaultId: string): string {
  return path.join(dataDir, 'vaults', vaultId)
}

export function vaultFilePath(dataDir: string, vaultId: string): string {
  return path.join(dataDir, 'vaults', vaultId, 'vault.json')
}

/** uploadId：服务端生成的 16 随机字节 base64url（22 字符）；只允许该字符集/长度的路径段。 */
export function isHubUploadId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value)
}

export function blobsDirPath(dataDir: string, vaultId: string): string {
  return path.join(dataDir, 'vaults', vaultId, 'blobs')
}

/** 最终 blob 文件按 blobId 前 2 字符分目录：`blobs/<ab>/<blobId>`。 */
export function blobFilePath(dataDir: string, vaultId: string, blobId: string): string {
  return path.join(blobsDirPath(dataDir, vaultId), blobId.slice(0, 2), blobId)
}

export function uploadsDirPath(dataDir: string, vaultId: string): string {
  return path.join(dataDir, 'vaults', vaultId, 'uploads')
}

export function uploadMetaPath(dataDir: string, vaultId: string, uploadId: string): string {
  return path.join(uploadsDirPath(dataDir, vaultId), `${uploadId}.json`)
}

export function uploadPartPath(dataDir: string, vaultId: string, uploadId: string): string {
  return path.join(uploadsDirPath(dataDir, vaultId), `${uploadId}.part`)
}

/** 删除已用/过期邀请的 secret 原值（返回是否有变化）。只删 `secret`，记录保留以便返回 invite-used/expired。 */
export function purgeInviteSecrets(vault: VaultRecord, now: number): boolean {
  let changed = false
  for (const invite of Object.values(vault.invites)) {
    if (invite.secret !== undefined && (invite.usedAt !== undefined || invite.expiresAt <= now)) {
      delete invite.secret
      changed = true
    }
  }
  return changed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isHexHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function parseHubFile(raw: unknown): HubInstanceFile {
  if (!isRecord(raw)) throw new HubStoreError('corrupt-hub', 'hub.json is not an object')
  if (raw.schemaVersion !== HUB_SCHEMA_VERSION) {
    if (typeof raw.schemaVersion === 'number') {
      throw new HubStoreError('unsupported-schema', 'hub.json schemaVersion is not supported')
    }
    throw new HubStoreError('corrupt-hub', 'hub.json schemaVersion is missing')
  }
  if (!isHexHash(raw.adminTokenHash)) {
    throw new HubStoreError('corrupt-hub', 'hub.json adminTokenHash is invalid')
  }
  if (!isFiniteNumber(raw.createdAt) || raw.createdAt <= 0) {
    throw new HubStoreError('corrupt-hub', 'hub.json createdAt is invalid')
  }
  const config = raw.config
  if (!isRecord(config) || !isNonNegInt(config.defaultQuotaBytes) || config.defaultQuotaBytes < 1) {
    throw new HubStoreError('corrupt-hub', 'hub.json config.defaultQuotaBytes is invalid')
  }
  return {
    schemaVersion: HUB_SCHEMA_VERSION,
    adminTokenHash: raw.adminTokenHash,
    createdAt: raw.createdAt,
    config: { defaultQuotaBytes: config.defaultQuotaBytes },
  }
}

function parseVaultRecord(raw: unknown, expectedVaultId: string): VaultRecord {
  const short = expectedVaultId.slice(0, 8)
  const bad = (why: string): never => {
    throw new HubStoreError('corrupt-vault', `vault ${short}: ${why}`)
  }
  if (!isRecord(raw)) return bad('vault.json is not an object')
  if (raw.vaultId !== expectedVaultId) return bad('vaultId does not match its directory')
  if (!isFiniteNumber(raw.createdAt) || raw.createdAt <= 0) return bad('bad createdAt')
  if (!isNonNegInt(raw.seq)) return bad('bad seq')
  if (!isNonNegInt(raw.tombstoneFloor)) return bad('bad tombstoneFloor')
  if (!isNonNegInt(raw.quotaBytes) || raw.quotaBytes < 1) return bad('bad quotaBytes')
  if (raw.status !== 'active') return bad('bad status')
  if (!isRecord(raw.devices)) return bad('bad devices')
  for (const [deviceId, value] of Object.entries(raw.devices)) {
    if (!isValidDeviceId(deviceId)) return bad('bad device key')
    if (!isRecord(value)) return bad('bad device record')
    if (value.deviceId !== deviceId) return bad('deviceId mismatch')
    if (!isHexHash(value.tokenHash)) return bad('bad device tokenHash')
    if (!isPlatform(value.platform)) return bad('bad device platform')
    if (!isFiniteNumber(value.createdAt) || value.createdAt <= 0) return bad('bad device createdAt')
    if (!isNonNegInt(value.lastSeenAt)) return bad('bad device lastSeenAt')
    if (!isNonNegInt(value.cursor)) return bad('bad device cursor')
    if (value.revokedAt !== undefined && !isNonNegInt(value.revokedAt)) return bad('bad device revokedAt')
  }
  if (!isRecord(raw.invites)) return bad('bad invites')
  for (const [inviteId, value] of Object.entries(raw.invites)) {
    if (!isHubInviteId(inviteId) || isReservedKey(inviteId)) return bad('bad invite key')
    if (!isRecord(value)) return bad('bad invite record')
    if (value.inviteId !== inviteId) return bad('inviteId mismatch')
    if (value.secret !== undefined) {
      if (typeof value.secret !== 'string' || !isHubInviteSecret(value.secret)) return bad('bad invite secret')
    }
    if (!isHexHash(value.secretHash)) return bad('bad invite secretHash')
    if (typeof value.createdBy !== 'string' || !isValidDeviceId(value.createdBy)) {
      return bad('bad invite createdBy')
    }
    if (!isFiniteNumber(value.createdAt) || value.createdAt <= 0) return bad('bad invite createdAt')
    if (!isFiniteNumber(value.expiresAt) || value.expiresAt <= 0) return bad('bad invite expiresAt')
    if (value.maxUses !== INVITE_MAX_USES) return bad('bad invite maxUses')
    if (value.usedAt !== undefined && !isNonNegInt(value.usedAt)) return bad('bad invite usedAt')
    if (value.usedBy !== undefined && !isValidDeviceId(value.usedBy)) return bad('bad invite usedBy')
  }
  if (raw.blobs !== undefined) {
    if (!isRecord(raw.blobs)) return bad('bad blobs')
    for (const [blobId, value] of Object.entries(raw.blobs)) {
      if (!isHubBlobId(blobId) || !isRecord(value)) return bad('bad blob record')
      if (value.blobId !== blobId) return bad('blobId mismatch')
      if (!isNonNegInt(value.ctSize)) return bad('bad blob ctSize')
      if (!isFiniteNumber(value.createdAt) || value.createdAt < 0) return bad('bad blob createdAt')
    }
  }
  if (raw.blobRefs !== undefined) {
    if (!isRecord(raw.blobRefs)) return bad('bad blobRefs')
    for (const [blobId, value] of Object.entries(raw.blobRefs)) {
      if (!isHubBlobId(blobId)) return bad('bad blobRef key')
      if (!Array.isArray(value) || value.some((ref) => typeof ref !== 'string' || ref.length === 0)) {
        return bad('bad blobRefs values')
      }
    }
  }
  if (raw.entries !== undefined) {
    if (!isRecord(raw.entries)) return bad('bad entries')
    for (const [key, value] of Object.entries(raw.entries)) {
      if (!isHubEntryKey(key) || isReservedKey(key)) return bad('bad entry key')
      if (!isRecord(value)) return bad('bad entry record')
      if (value.key !== key) return bad('entry key mismatch')
      if (!isNonNegInt(value.rev) || value.rev < 1) return bad('bad entry rev')
      if (!isNonNegInt(value.v) || value.v < 1) return bad('bad entry v')
      if (typeof value.deleted !== 'boolean') return bad('bad entry deleted')
      if (value.deleted) {
        if (value.blobId !== null || value.ctSize !== 0) return bad('bad tombstone fields')
      } else {
        if (typeof value.blobId !== 'string' || !isHubBlobId(value.blobId)) return bad('bad entry blobId')
        if (!isNonNegInt(value.ctSize) || value.ctSize < 1) return bad('bad entry ctSize')
      }
      if (
        typeof value.metaC !== 'string' ||
        value.metaC.length === 0 ||
        value.metaC.length > HUB_MAX_META_BYTES ||
        !/^[A-Za-z0-9_-]+$/.test(value.metaC)
      ) {
        return bad('bad entry metaC')
      }
      if (value.updatedAt !== undefined && !isNonNegInt(value.updatedAt)) return bad('bad entry updatedAt')
      if (key === HUB_VAULT_META_KEY) {
        if (value.deleted || value.rev !== 1 || value.v !== 1) return bad('bad _vaultmeta entry')
      }
      if (value.rev > raw.seq) return bad('entry rev exceeds seq')
    }
  }
  if (raw.commits !== undefined) {
    if (!isRecord(raw.commits)) return bad('bad commits')
    for (const [id, value] of Object.entries(raw.commits)) {
      if (!isValidCommitId(id)) return bad('bad commit key')
      if (!isRecord(value)) return bad('bad commit record')
      if (value.commitId !== id) return bad('commitId mismatch')
      if (typeof value.deviceId !== 'string' || !isValidDeviceId(value.deviceId)) return bad('bad commit deviceId')
      if (!isNonNegInt(value.seq) || value.seq > raw.seq) return bad('bad commit seq')
      if (!isNonNegInt(value.applied)) return bad('bad commit applied')
      if (typeof value.opsHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.opsHash)) return bad('bad commit opsHash')
      if (!isFiniteNumber(value.at) || value.at < 0) return bad('bad commit at')
    }
  }
  // 注：H1 的通用 store 测试会直接 mutateVault 把 seq 改非 0 而不写 entries；这里不强制 seq>0 ⇒ _vaultmeta。
  // H3 的 commit 路径自己保证首条非空 commit 必建 _vaultmeta（commit.ts），transport 对非空无 vaultmeta 的 head fail-closed。
  return raw as unknown as VaultRecord
}

/** 校验并规范化（H1 只用到 assert 场景；返回同一对象便于链式）。 */
export function assertVaultRecord(vault: VaultRecord): void {
  parseVaultRecord(vault as unknown, vault.vaultId)
}

async function chmodBestEffort(target: string, mode: number): Promise<void> {
  try {
    await fsp.chmod(target, mode)
  } catch {
    // Windows 或文件系统不支持时忽略；权限尽力而为。
  }
}

async function ensureDir(dir: string, mode = 0o700): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode })
  await chmodBestEffort(dir, mode)
}

/**
 * 原子写 JSON：同目录临时文件（0600）→ writeFile → fsync → rename → 目录 fsync（POSIX best-effort）。
 * 中途失败会清理临时文件，旧目标文件保持不变。
 */
export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await ensureDir(dir, 0o700)
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  const text = `${JSON.stringify(value, null, 2)}\n`
  let handle: fsp.FileHandle | undefined
  try {
    handle = await fsp.open(tmp, 'wx', 0o600)
    await handle.writeFile(text, 'utf8')
    try {
      await handle.sync()
    } catch {
      // 某些文件系统不支持 fsync：best-effort
    }
    await handle.close()
    handle = undefined
    await chmodBestEffort(tmp, 0o600)
    await fsp.rename(tmp, filePath)
    await chmodBestEffort(filePath, 0o600)
  } catch (err) {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // ignore
      }
    }
    try {
      await fsp.unlink(tmp)
    } catch {
      // ignore
    }
    throw err
  }
  if (process.platform !== 'win32') {
    try {
      const dh = await fsp.open(dir, 'r')
      try {
        await dh.sync()
      } finally {
        await dh.close()
      }
    } catch {
      // best-effort
    }
  }
}

export class HubStore {
  readonly dataDir: string
  readonly now: () => number
  adminTokenHash = ''
  defaultQuotaBytes = DEFAULT_QUOTA_BYTES
  /** 仅首启自动生成时非空：CLI 打印一次，不落盘明文、不再打印。 */
  generatedAdminToken: string | undefined

  private readonly vaults = new Map<string, VaultRecord>()
  private readonly locks = new Map<string, Promise<void>>()
  /** H2：vaultId → uploadId → 活跃上传会话（内存索引；磁盘 uploads/<uploadId>.json 为准） */
  private readonly uploads = new Map<string, Map<string, UploadSession>>()

  private constructor(options: HubStoreOptions) {
    this.dataDir = path.resolve(options.dataDir)
    this.now = options.now ?? (() => Date.now())
  }

  static async open(options: HubStoreOptions): Promise<HubStore> {
    const store = new HubStore(options)
    await store.init(options)
    return store
  }

  private async init(options: HubStoreOptions): Promise<void> {
    if (options.adminToken !== undefined && !isValidAdminToken(options.adminToken)) {
      throw new HubStoreError(
        'invalid-admin-token',
        'admin token must be 32-4096 visible non-whitespace ASCII characters (Bearer-compatible)',
      )
    }
    if (
      options.defaultQuotaBytes !== undefined &&
      (!Number.isSafeInteger(options.defaultQuotaBytes) || options.defaultQuotaBytes < 1)
    ) {
      throw new HubStoreError('bad-quota', 'default quota must be a positive integer')
    }
    await ensureDir(this.dataDir, 0o700)
    await ensureDir(path.join(this.dataDir, 'vaults'), 0o700)
    await ensureDir(path.join(this.dataDir, 'tmp'), 0o700)

    const hubPath = path.join(this.dataDir, 'hub.json')
    let hubFile: HubInstanceFile | undefined
    if (existsSync(hubPath)) {
      let text: string
      try {
        text = await fsp.readFile(hubPath, 'utf8')
      } catch {
        throw new HubStoreError('corrupt-hub', 'hub.json is not readable')
      }
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        throw new HubStoreError('corrupt-hub', 'hub.json is not valid JSON')
      }
      hubFile = parseHubFile(raw)
    }

    let changed = false
    if (!hubFile) {
      const generated = options.adminToken === undefined ? randomBytes(32).toString('base64url') : undefined
      const adminToken = options.adminToken ?? generated!
      const quota = options.defaultQuotaBytes ?? DEFAULT_QUOTA_BYTES
      hubFile = {
        schemaVersion: HUB_SCHEMA_VERSION,
        adminTokenHash: hashToken(adminToken),
        createdAt: this.now(),
        config: { defaultQuotaBytes: quota },
      }
      changed = true
      this.generatedAdminToken = generated
    } else {
      if (options.adminToken !== undefined) {
        const nextHash = hashToken(options.adminToken)
        if (nextHash !== hubFile.adminTokenHash) {
          hubFile.adminTokenHash = nextHash
          changed = true
        }
      }
      if (
        options.defaultQuotaBytes !== undefined &&
        options.defaultQuotaBytes !== hubFile.config.defaultQuotaBytes
      ) {
        hubFile.config.defaultQuotaBytes = options.defaultQuotaBytes
        changed = true
      }
    }
    this.adminTokenHash = hubFile.adminTokenHash
    this.defaultQuotaBytes = hubFile.config.defaultQuotaBytes

    const vaultsDir = path.join(this.dataDir, 'vaults')
    const entries = await fsp.readdir(vaultsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || !isHubVaultId(entry.name)) continue
      const vaultId = entry.name
      const file = vaultFilePath(this.dataDir, vaultId)
      let text: string
      try {
        text = await fsp.readFile(file, 'utf8')
      } catch {
        throw new HubStoreError('corrupt-vault', `vault ${vaultId.slice(0, 8)}: vault.json is not readable`)
      }
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        throw new HubStoreError('corrupt-vault', `vault ${vaultId.slice(0, 8)}: vault.json is not valid JSON`)
      }
      const vault = parseVaultRecord(raw, vaultId)
      if (purgeInviteSecrets(vault, this.now())) await writeJsonAtomic(file, vault)
      this.vaults.set(vaultId, vault)
    }

    // H2：为每个已加载 vault 恢复 blob 元数据/上传会话，并清理过期会话；损坏的会话按安全策略丢弃（不当成空会话复用）。
    for (const vaultId of this.vaults.keys()) {
      await this.reconcileVaultBlobs(vaultId)
      await this.loadUploads(vaultId)
      await this.cleanupExpiredUploads(vaultId, this.now())
    }

    // M-4：所有 vault 校验/加载都成功后才落盘 hub.json（含首次自动生成 admin token hash）。
    // 若 vault 损坏导致 init 失败，hub.json 不保留自动生成 hash；修好 vault 重启会重新生成并打印可用 token。
    if (changed) await writeJsonAtomic(hubPath, hubFile)
  }

  verifyAdminToken(token: string): boolean {
    if (typeof token !== 'string' || !this.adminTokenHash) return false
    return timingSafeHexEqual(hashToken(token), this.adminTokenHash)
  }

  listVaultIds(): string[] {
    return [...this.vaults.keys()]
  }

  /** 返回克隆快照（外部修改不影响库内状态）。 */
  getVault(vaultId: string): VaultRecord | undefined {
    const vault = this.vaults.get(vaultId)
    return vault ? structuredClone(vault) : undefined
  }

  findVaultIdByTokenHash(tokenHash: string): string | undefined {
    for (const [vaultId, vault] of this.vaults) {
      for (const device of Object.values(vault.devices)) {
        if (device.tokenHash === tokenHash) return vaultId
      }
    }
    return undefined
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => gate)
    this.locks.set(key, tail)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
    }
  }

  /** 假定已持有 `vault:<id>` 锁：草稿变化才校验 + 原子写 + 替换内存快照。 */
  private async vaultTransaction<T>(
    vaultId: string,
    fn: (draft: VaultRecord) => T | Promise<T>,
  ): Promise<T> {
    const current = this.vaults.get(vaultId)
    if (!current) throw new HubStoreError('vault-not-found', 'vault not found')
    const draft = structuredClone(current)
    const before = JSON.stringify(draft)
    const result = await fn(draft)
    if (JSON.stringify(draft) !== before) {
      assertVaultRecord(draft)
      await writeJsonAtomic(vaultFilePath(this.dataDir, vaultId), draft)
      this.vaults.set(vaultId, structuredClone(draft))
    }
    return result
  }

  /** 串行化同一 vault 的写入：拿到锁内草稿，fn 可以改它；有变化才校验 + 原子写 + 替换内存快照。 */
  async mutateVault<T>(vaultId: string, fn: (draft: VaultRecord) => T | Promise<T>): Promise<T> {
    if (!isHubVaultId(vaultId)) throw new HubStoreError('bad-vault-id', 'invalid vaultId')
    return this.withLock(`vault:${vaultId}`, () => this.vaultTransaction(vaultId, fn))
  }

  async createVault(vault: VaultRecord): Promise<void> {
    if (!isHubVaultId(vault.vaultId)) throw new HubStoreError('bad-vault-id', 'invalid vaultId')
    assertVaultRecord(vault)
    await this.withLock(`vault:${vault.vaultId}`, async () => {
      if (this.vaults.has(vault.vaultId)) {
        throw new HubStoreError('vault-exists', 'vault already exists')
      }
      const dir = vaultDirPath(this.dataDir, vault.vaultId)
      await ensureDir(dir, 0o700)
      try {
        await writeJsonAtomic(vaultFilePath(this.dataDir, vault.vaultId), vault)
      } catch (err) {
        try {
          await fsp.rmdir(dir)
        } catch {
          // ignore
        }
        throw err
      }
      this.vaults.set(vault.vaultId, structuredClone(vault))
      this.uploads.set(vault.vaultId, new Map())
    })
  }

  /** 清理所有 vault 的已用/过期邀请 secret 原值；返回发生变化的 vault 数。 */
  async sweepExpiredSecrets(): Promise<number> {
    let changed = 0
    for (const vaultId of [...this.vaults.keys()]) {
      await this.mutateVault(vaultId, (draft) => {
        if (purgeInviteSecrets(draft, this.now())) changed += 1
      })
    }
    return changed
  }

  // -------------------------------------------------------------------------
  // H2：blob 元数据 / 上传会话 / GC
  // -------------------------------------------------------------------------

  /** 启动/恢复：扫描 `blobs/<ab>/<blobId>`，补齐缺失的元数据（createdAt=now，宽限期从此刻起算），移除无文件的元数据。 */
  private async reconcileVaultBlobs(vaultId: string): Promise<void> {
    const dir = blobsDirPath(this.dataDir, vaultId)
    const found = new Map<string, number>()
    try {
      for (const prefix of await fsp.readdir(dir, { withFileTypes: true })) {
        if (!prefix.isDirectory()) continue
        const sub = path.join(dir, prefix.name)
        for (const entry of await fsp.readdir(sub, { withFileTypes: true })) {
          if (!entry.isFile() || !isHubBlobId(entry.name)) continue
          try {
            const stat = await fsp.stat(path.join(sub, entry.name))
            found.set(entry.name, stat.size)
          } catch {
            // 竞态/坏文件：忽略，稍后清理
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const current = this.vaults.get(vaultId)
    if (!current) return
    const hasMeta = current.blobs !== undefined && Object.keys(current.blobs).length > 0
    if (!hasMeta && found.size === 0) return
    const at = this.now()
    await this.withLock(`vault:${vaultId}`, () =>
      this.vaultTransaction(vaultId, (draft) => {
        const blobs = draft.blobs ?? {}
        for (const [blobId, size] of found) {
          const meta = blobs[blobId]
          if (!meta || meta.ctSize !== size) {
            blobs[blobId] = { blobId, ctSize: size, createdAt: meta?.createdAt ?? at }
          }
        }
        for (const blobId of Object.keys(blobs)) {
          if (!found.has(blobId)) delete blobs[blobId]
        }
        draft.blobs = blobs
      }),
    )
  }

  /** 启动/恢复：读 uploads/<uploadId>.json；损坏/孤儿文件按安全策略丢弃（不是当成空会话复用）。 */
  private async loadUploads(vaultId: string): Promise<void> {
    const dir = uploadsDirPath(this.dataDir, vaultId)
    await ensureDir(dir, 0o700)
    const map = new Map<string, UploadSession>()
    this.uploads.set(vaultId, map)
    let names: string[]
    try {
      names = await fsp.readdir(dir)
    } catch {
      return
    }
    for (const name of names) {
      const full = path.join(dir, name)
      if (name.endsWith('.json')) {
        const uploadId = name.slice(0, -5)
        if (!isHubUploadId(uploadId)) {
          await fsp.rm(full, { force: true }).catch(() => undefined)
          continue
        }
        let session: UploadSession | undefined
        try {
          const raw: unknown = JSON.parse(await fsp.readFile(full, 'utf8'))
          session = parseUploadSession(raw, uploadId, vaultId)
        } catch {
          session = undefined
        }
        if (!session) {
          // 会话是临时上传状态：损坏时不阻塞启动，也不复用/覆盖；丢弃该会话与其 .part（客户端重新 POST 即可）。
          await fsp.rm(full, { force: true }).catch(() => undefined)
          await fsp.rm(uploadPartPath(this.dataDir, vaultId, uploadId), { force: true }).catch(() => undefined)
          continue
        }
        const partLen = await this.partLength(vaultId, uploadId)
        if (partLen > session.size) {
          await fsp.rm(full, { force: true }).catch(() => undefined)
          await fsp.rm(uploadPartPath(this.dataDir, vaultId, uploadId), { force: true }).catch(() => undefined)
          continue
        }
        map.set(uploadId, session)
      }
    }
    // 孤儿 .part / 非 .json 的临时文件：没有对应活跃会话就删。
    for (const name of names) {
      if (name.endsWith('.json')) continue
      const full = path.join(dir, name)
      if (name.endsWith('.part')) {
        const uploadId = name.slice(0, -5)
        if (!map.has(uploadId)) await fsp.rm(full, { force: true }).catch(() => undefined)
      } else {
        await fsp.rm(full, { force: true }).catch(() => undefined)
      }
    }
  }

  private isUploadExpired(session: UploadSession, now: number): boolean {
    return now - session.updatedAt >= UPLOAD_IDLE_MS || now - session.createdAt >= UPLOAD_TTL_MS
  }

  private async partLength(vaultId: string, uploadId: string): Promise<number> {
    try {
      const stat = await fsp.stat(uploadPartPath(this.dataDir, vaultId, uploadId))
      return stat.isFile() ? stat.size : 0
    } catch {
      return 0
    }
  }

  /** 持久化上传会话元数据（原子写）并确保 .part 存在（0600）。 */
  private async persistUpload(session: UploadSession): Promise<void> {
    await ensureDir(uploadsDirPath(this.dataDir, session.vaultId), 0o700)
    await writeJsonAtomic(
      uploadMetaPath(this.dataDir, session.vaultId, session.uploadId),
      session,
    )
    const partPath = uploadPartPath(this.dataDir, session.vaultId, session.uploadId)
    try {
      const fh = await fsp.open(partPath, 'wx', 0o600)
      await fh.close()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    await chmodBestEffort(partPath, 0o600)
  }

  private async removeUploadFiles(vaultId: string, uploadId: string): Promise<void> {
    await fsp.rm(uploadMetaPath(this.dataDir, vaultId, uploadId), { force: true }).catch(() => undefined)
    await fsp.rm(uploadPartPath(this.dataDir, vaultId, uploadId), { force: true }).catch(() => undefined)
  }

  /** 清理过期上传会话（空闲 1h 或总 TTL 24h）；每 upload 串行，不与 PATCH 并发删 .part。返回删除数量。 */
  async cleanupExpiredUploads(vaultId: string, now = this.now()): Promise<number> {
    const map = this.uploads.get(vaultId)
    if (!map) return 0
    let removed = 0
    for (const uploadId of [...map.keys()]) {
      await this.withLock(`upload:${uploadId}`, async () => {
        const session = map.get(uploadId)
        if (!session) return
        if (this.isUploadExpired(session, now)) {
          await this.removeUploadFiles(vaultId, uploadId)
          map.delete(uploadId)
          removed += 1
        }
      })
    }
    return removed
  }

  async statBlob(vaultId: string, blobId: string): Promise<{ size: number } | null> {
    if (!isHubVaultId(vaultId) || !isHubBlobId(blobId)) return null
    try {
      const stat = await fsp.stat(blobFilePath(this.dataDir, vaultId, blobId))
      return stat.isFile() ? { size: stat.size } : null
    } catch {
      return null
    }
  }

  /** 已完成 blob 的实际字节数（status.bytes；不含进行中上传的预留）。 */
  usedBlobBytes(vaultId: string): number {
    const vault = this.vaults.get(vaultId)
    if (!vault) return 0
    return Object.values(vault.blobs ?? {}).reduce((sum, blob) => sum + blob.ctSize, 0)
  }

  /**
   * 开始或恢复上传（在 vault 锁内）：已存在 blob → exists；同设备+blobId 的活跃会话同 size → resume（当前 offset 来自 .part 长度）；
   * 不同 size → size-mismatch；新会话按「已完成 blob 字节 + 所有活跃会话的声明 size 全额预留」检查配额 → quota-exceeded。
   */
  async beginUpload(
    vaultId: string,
    deviceId: string,
    blobId: string,
    size: number,
    now = this.now(),
  ): Promise<BeginUploadResult> {
    if (!isHubBlobId(blobId) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > HUB_MAX_ENVELOPE_BYTES) {
      throw new HubStoreError('bad-upload', 'invalid upload request')
    }
    if (!isValidDeviceId(deviceId)) throw new HubStoreError('bad-upload', 'invalid deviceId')
    // 先清理过期会话（只拿 upload 锁；不要在 vault 锁内拿 upload 锁，避免与完成路径的锁顺序相反）。
    await this.cleanupExpiredUploads(vaultId, now)
    return this.withLock(`vault:${vaultId}`, () =>
      this.vaultTransaction(vaultId, async (draft) => {
        const existingBlob = await this.statBlob(vaultId, blobId)
        if (existingBlob) {
          // H2 review（GC 竞态）：POST 得到 exists 后客户端会认为该 blob 已持久。刷新 createdAt（24h 宽限期），
          // 这样紧接着（同锁序中）运行的 GC 不会把一个刚回答过 exists 的旧未引用 blob 删掉。
          // 代价：设备 token 可用重复 POST exists 给孤儿 blob 续命；配额/总量仍受 H2 配额约束。见 H2 review 响应。
          draft.blobs ??= {}
          draft.blobs[blobId] = { blobId, ctSize: existingBlob.size, createdAt: now }
          return { kind: 'exists' as const }
        }
        let map = this.uploads.get(vaultId)
        if (!map) {
          map = new Map()
          this.uploads.set(vaultId, map)
        }
        let active: UploadSession | undefined
        for (const session of map.values()) {
          if (session.deviceId === deviceId && session.blobId === blobId) {
            active = session
            break
          }
        }
        if (active) {
          if (active.size !== size) return { kind: 'size-mismatch' as const }
          // 幂等恢复（POST 同 size）也算上传活动：刷新 idle（总 TTL 仍以 createdAt 为准）。
          active.updatedAt = now
          await writeJsonAtomic(uploadMetaPath(this.dataDir, vaultId, active.uploadId), active)
          const offset = await this.partLength(vaultId, active.uploadId)
          return { kind: 'resume' as const, session: structuredClone(active), offset }
        }
        const used = Object.values(draft.blobs ?? {}).reduce((sum, blob) => sum + blob.ctSize, 0)
        let reserved = 0
        for (const session of map.values()) reserved += session.size
        if (used + reserved + size > draft.quotaBytes) return { kind: 'quota-exceeded' as const }
        const uploadId = randomBytes(16).toString('base64url')
        const session: UploadSession = {
          uploadId,
          vaultId,
          blobId,
          deviceId,
          size,
          chunkSize: HUB_CHUNK_BYTES,
          createdAt: now,
          updatedAt: now,
        }
        await this.persistUpload(session)
        map.set(uploadId, session)
        return { kind: 'created' as const, session: structuredClone(session), offset: 0 }
      }),
    )
  }

  /** HEAD uploads：返回当前 offset/size；不存在/不属于该设备或 blobId/已过期 → undefined（过期会话会被清理）。 */
  async inspectUpload(
    vaultId: string,
    deviceId: string,
    uploadId: string,
    blobId: string,
    now = this.now(),
  ): Promise<{ offset: number; size: number } | undefined> {
    await this.cleanupExpiredUploads(vaultId, now)
    const session = this.uploads.get(vaultId)?.get(uploadId)
    if (!session || session.deviceId !== deviceId || session.blobId !== blobId) return undefined
    return { offset: await this.partLength(vaultId, uploadId), size: session.size }
  }

  /**
   * 追加一个分块（每 upload 串行；完成时再拿 vault 锁更新 blobs 元数据）。
   * `.part` 实际长度是 offset 的唯一权威；先写/fsync .part 再更新会话元数据；崩溃后从 .part 长度恢复。
   * 完成：校验总长与 sha256(bytes)==blobId → rename 到 blobs/<ab>/<blobId>（原子，半截永不可见）→ 写元数据 → 删会话。
   * 失败：hash/长度不符 → 删会话 + .part（不落正式 blob）。已存在最终 blob 时完成视为幂等成功（不重写）。
   */
  async appendUploadChunk(input: {
    vaultId: string
    deviceId: string
    uploadId: string
    blobId: string
    offset: number
    data: Uint8Array
    complete: boolean
    now?: number
  }): Promise<AppendUploadResult> {
    const { vaultId, deviceId, uploadId, blobId, offset, data, complete } = input
    const now = input.now ?? this.now()
    if (!isHubUploadId(uploadId) || !isHubBlobId(blobId) || !Number.isSafeInteger(offset) || offset < 0) {
      throw new HubStoreError('bad-upload', 'invalid upload request')
    }
    return this.withLock(`upload:${uploadId}`, async () => {
      let map = this.uploads.get(vaultId)
      if (!map) {
        map = new Map()
        this.uploads.set(vaultId, map)
      }
      const session = map.get(uploadId)
      if (!session || session.deviceId !== deviceId || session.blobId !== blobId) {
        return { kind: 'not-found' as const }
      }
      if (this.isUploadExpired(session, now)) {
        await this.removeUploadFiles(vaultId, uploadId)
        map.delete(uploadId)
        return { kind: 'not-found' as const }
      }
      const partPath = uploadPartPath(this.dataDir, vaultId, uploadId)
      const received = await this.partLength(vaultId, uploadId)
      if (offset !== received) return { kind: 'offset-mismatch' as const, offset: received }
      if (data.length > session.chunkSize) return { kind: 'too-large' as const }
      if (received + data.length > session.size) return { kind: 'bad-request' as const }
      if (complete && received + data.length !== session.size) {
        // 总长不符：作废会话与 .part，不落正式 blob。
        await this.removeUploadFiles(vaultId, uploadId)
        map.delete(uploadId)
        return { kind: 'blob-mismatch' as const }
      }
      if (complete) {
        try {
          if (data.length > 0) {
            const fh = await fsp.open(partPath, 'a', 0o600)
            try {
              await fh.writeFile(data)
              try {
                await fh.sync()
              } catch {
                // fsync best-effort
              }
            } finally {
              await fh.close()
            }
          }
          const bytes = await fsp.readFile(partPath)
          const digest = createHash('sha256').update(bytes).digest('base64url')
          if (bytes.length !== session.size || digest !== blobId) {
            await this.removeUploadFiles(vaultId, uploadId)
            map.delete(uploadId)
            return { kind: 'blob-mismatch' as const }
          }
        } catch (err) {
          // 读/写 .part 失败：不要把半截内容转正；保留状态让客户端重试（但若读不到就无法校验）。
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            await this.removeUploadFiles(vaultId, uploadId)
            map.delete(uploadId)
            return { kind: 'blob-mismatch' as const }
          }
          throw err
        }
        const finalPath = blobFilePath(this.dataDir, vaultId, blobId)
        await ensureDir(path.dirname(finalPath), 0o700)
        try {
          await fsp.rename(partPath, finalPath)
          await chmodBestEffort(finalPath, 0o600)
        } catch (err) {
          // 另一设备并发完成了同一个 blob：最终文件已存在（同 blobId=同密文）；丢弃自己的 .part 即可。
          const existing = await this.statBlob(vaultId, blobId)
          if (!existing) throw err
          await fsp.rm(partPath, { force: true }).catch(() => undefined)
        }
        try {
          await this.withLock(`vault:${vaultId}`, () =>
            this.vaultTransaction(vaultId, (draft) => {
              draft.blobs ??= {}
              const meta = draft.blobs[blobId]
              if (!meta) {
                draft.blobs[blobId] = { blobId, ctSize: session.size, createdAt: now }
              } else if (meta.ctSize !== session.size) {
                meta.ctSize = session.size
              }
            }),
          )
        } catch (err) {
          // 最终 blob 已落盘（下次重启 reconcile 会补元数据）；删除会话避免重复占用配额，错误照实抛出。
          await this.removeUploadFiles(vaultId, uploadId)
          map.delete(uploadId)
          throw err
        }
        await fsp.rm(uploadMetaPath(this.dataDir, vaultId, uploadId), { force: true }).catch(() => undefined)
        map.delete(uploadId)
        return { kind: 'complete' as const }
      }
      // 非末块：先写 .part（追加）再更新会话元数据；零字节块只刷新 updatedAt。
      if (data.length > 0) {
        const fh = await fsp.open(partPath, 'a', 0o600)
        try {
          await fh.writeFile(data)
          try {
            await fh.sync()
          } catch {
            // best-effort
          }
        } finally {
          await fh.close()
        }
      }
      session.updatedAt = now
      await writeJsonAtomic(uploadMetaPath(this.dataDir, vaultId, uploadId), session)
      return { kind: 'ok' as const, offset: received + data.length }
    })
  }

  /** 维护持久化 blob 引用（H3 commit 用）：refs=[] 会删除该 blob 的引用记录。 */
  async setBlobRefs(vaultId: string, blobId: string, refs: string[]): Promise<void> {
    if (!isHubVaultId(vaultId)) throw new HubStoreError('bad-vault-id', 'invalid vaultId')
    if (!isHubBlobId(blobId)) throw new HubStoreError('bad-upload', 'invalid blobId')
    if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== 'string' || ref.length === 0)) {
      throw new HubStoreError('bad-upload', 'invalid blob refs')
    }
    const clean = [...new Set(refs)]
    await this.mutateVault(vaultId, async (draft) => {
      if (clean.length === 0) {
        if (draft.blobRefs) {
          delete draft.blobRefs[blobId]
          if (Object.keys(draft.blobRefs).length === 0) delete draft.blobRefs
        }
        return
      }
      // H2 review（GC 竞态）：加引用与 GC 删除都在 vault 锁内串行。若等待锁期间 GC 已删掉该 blob，
      // 这里必须失败（不能返回成功却引用一个不存在的 blob）；若本操作先拿到锁，GC 之后会看到 ref 并保留它。
      const stat = await this.statBlob(vaultId, blobId)
      if (!stat) throw new HubStoreError('blob-missing', 'blob not found')
      draft.blobRefs ??= {}
      draft.blobRefs[blobId] = clean
    })
  }

  /**
   * 安全 GC：只删除「未被引用 + 无活跃上传会话引用 + 超过 24h 宽限期」的已完成 blob。
   * 受保护集合 = vault.blobRefs 非空的 blobId ∪ opts.referencedBlobIds ∪ 当前活跃 upload 会话的 blobId。
   * H2 review 修复：候选最终文件的 rm 在 **vault 锁内** 执行（没有「先删元数据、释放锁、再 rm」的窗口），
   * 与 beginUpload / setBlobRefs / commit 串行；删除失败则保留元数据且不计入 deleted（下次 GC 重试），不抛半提交错误。
   * 不动 .part。返回删除的 blobId 列表与保留数量（不写日志路径）。
   */
  async gcBlobs(
    vaultId: string,
    opts: { now?: number; referencedBlobIds?: Iterable<string> } = {},
  ): Promise<{ deleted: string[]; kept: number }> {
    if (!isHubVaultId(vaultId)) throw new HubStoreError('bad-vault-id', 'invalid vaultId')
    const now = opts.now ?? this.now()
    await this.cleanupExpiredUploads(vaultId, now)
    return this.withLock(`vault:${vaultId}`, () =>
      this.vaultTransaction(vaultId, async (draft) => {
        const blobs = draft.blobs ?? {}
        const protectedIds = new Set<string>()
        for (const [blobId, refs] of Object.entries(draft.blobRefs ?? {})) {
          if (refs.length > 0) protectedIds.add(blobId)
        }
        if (opts.referencedBlobIds) {
          for (const blobId of opts.referencedBlobIds) protectedIds.add(blobId)
        }
        for (const session of this.uploads.get(vaultId)?.values() ?? []) {
          protectedIds.add(session.blobId)
        }
        const deleted: string[] = []
        let kept = 0
        for (const [blobId, meta] of Object.entries(blobs)) {
          if (protectedIds.has(blobId) || now - meta.createdAt < BLOB_GC_GRACE_MS) {
            kept += 1
            continue
          }
          // 持 vault 锁删除最终文件：与 beginUpload/setBlobRefs/commit 串行（这些操作也要拿 vault 锁）。
          // 失败（权限/IO）→ 保留元数据、不计 deleted、不删内存快照；下次 GC 再试。
          try {
            await fsp.rm(blobFilePath(this.dataDir, vaultId, blobId), { force: true })
          } catch {
            kept += 1
            continue
          }
          delete blobs[blobId]
          deleted.push(blobId)
        }
        if (deleted.length > 0) draft.blobs = blobs
        return { deleted, kept }
      }),
    )
  }

  /** 周期/显式维护：清理过期上传会话 + GC 所有 vault 的可删 blob。返回计数（不含路径/内容，供调用方只记数字）。 */
  async sweepStorage(): Promise<StorageSweepSummary> {
    let deletedUploads = 0
    let deletedBlobs = 0
    let keptBlobs = 0
    for (const vaultId of [...this.vaults.keys()]) {
      deletedUploads += await this.cleanupExpiredUploads(vaultId, this.now())
      const result = await this.gcBlobs(vaultId, { now: this.now() })
      deletedBlobs += result.deleted.length
      keptBlobs += result.kept
    }
    return { deletedUploads, deletedBlobs, keptBlobs }
  }
}

export type BeginUploadResult =
  | { kind: 'exists' }
  | { kind: 'size-mismatch' }
  | { kind: 'quota-exceeded' }
  | { kind: 'resume'; session: UploadSession; offset: number }
  | { kind: 'created'; session: UploadSession; offset: number }

export type AppendUploadResult =
  | { kind: 'ok'; offset: number }
  | { kind: 'complete' }
  | { kind: 'offset-mismatch'; offset: number }
  | { kind: 'not-found' }
  | { kind: 'too-large' }
  | { kind: 'bad-request' }
  | { kind: 'blob-mismatch' }

export interface StorageSweepSummary {
  deletedUploads: number
  deletedBlobs: number
  keptBlobs: number
}

function parseUploadSession(raw: unknown, uploadId: string, vaultId: string): UploadSession | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.uploadId !== uploadId || raw.vaultId !== vaultId) return undefined
  if (typeof raw.blobId !== 'string' || !isHubBlobId(raw.blobId)) return undefined
  if (typeof raw.deviceId !== 'string' || !isValidDeviceId(raw.deviceId)) return undefined
  if (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 0 || raw.size > HUB_MAX_ENVELOPE_BYTES) {
    return undefined
  }
  if (typeof raw.chunkSize !== 'number' || !Number.isSafeInteger(raw.chunkSize) || raw.chunkSize < 1 || raw.chunkSize > HUB_CHUNK_BYTES) {
    return undefined
  }
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) return undefined
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) return undefined
  return {
    uploadId,
    vaultId,
    blobId: raw.blobId,
    deviceId: raw.deviceId,
    size: raw.size,
    chunkSize: raw.chunkSize,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}
