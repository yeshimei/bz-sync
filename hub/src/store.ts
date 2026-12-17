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
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

import { isHubInviteId, isHubInviteSecret, isHubVaultId } from '../../src/core/hub-protocol'
import type { Platform } from '../../src/core/types'
import {
  hashToken,
  isPlatform,
  isValidAdminToken,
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
    if (!isHubInviteId(inviteId)) return bad('bad invite key')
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
      throw new HubStoreError('invalid-admin-token', 'admin token must be at least 32 printable characters')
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
    if (changed) await writeJsonAtomic(hubPath, hubFile)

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

  /** 串行化同一 vault 的写入：拿到锁内草稿，fn 可以改它；有变化才校验 + 原子写 + 替换内存快照。 */
  async mutateVault<T>(vaultId: string, fn: (draft: VaultRecord) => T | Promise<T>): Promise<T> {
    if (!isHubVaultId(vaultId)) throw new HubStoreError('bad-vault-id', 'invalid vaultId')
    return this.withLock(`vault:${vaultId}`, async () => {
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
    })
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
}
