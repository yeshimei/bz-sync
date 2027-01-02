/**
 * 安全凭据存储适配（审计项 14）。
 *
 * 敏感凭据（存储密钥、Hub token / VK、TURN 密码、配对令牌等）优先进 Obsidian SecretStorage；
 * SecretStorage 不可用（旧版本 / 测试环境）时分层降级到内存/明文记录，并提供旧明文迁移路径。
 *
 * - 本模块不直接 import obsidian；SecretStorage 形状由注入适配，便于单测；
 * - 凭据只在 get/set/delete 间流转，不进日志、错误、台账与诊断导出；
 * - 分层读：优先安全存储，未命中再回退旧明文；写入安全存储后清掉旧明文副本。
 */

export interface CredentialStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  list(): Promise<string[]>
}

/** Obsidian app.secretStorage 的最小形状（存在才注入；缺方法时降级）。 */
export interface SecretStorageLike {
  getSecret?(key: string): Promise<string>
  setSecret?(key: string, secret: string): Promise<void>
  clearSecret?(key: string): Promise<void>
}

/** 凭据作用域：不同来源分开存，避免串键。 */
export type CredentialScope = 'storage' | 'hub' | 'turn' | 'peer' | 'space'

/** 已知敏感凭据字段注册表：稳定 key + 说明（说明只进代码，不进公开诊断）。 */
export const CREDENTIAL_FIELDS: ReadonlyArray<{ scope: CredentialScope; name: string; label: string }> = [
  { scope: 'storage', name: 'secret', label: '存储密钥' },
  { scope: 'hub', name: 'token', label: 'Hub 设备令牌' },
  { scope: 'hub', name: 'vk', label: 'Hub 恢复码' },
  { scope: 'turn', name: 'credential', label: 'TURN 凭据' },
  { scope: 'peer', name: 'token', label: '配对设备令牌' },
  { scope: 'space', name: 'code', label: '同步空间码' },
]

/** 凭据 key 必须符合 Obsidian secretStorage 的 ID 规则（小写字母 / 数字 / 连字符，≤64）。 */
export function credentialKey(scope: CredentialScope, name: string): string {
  return `bz-sync-${scope}-${name}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 64)
}

/** 内存存储（测试 / 无安全存储环境降级）。 */
export class MemoryCredentialStore implements CredentialStore {
  private readonly map = new Map<string, string>()
  async get(key: string): Promise<string | null> {
    return this.map.has(key) ? this.map.get(key)! : null
  }
  async set(key: string, value: string): Promise<void> {
    if (value === '') {
      this.map.delete(key)
      return
    }
    this.map.set(key, value)
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key)
  }
  async list(): Promise<string[]> {
    return [...this.map.keys()]
  }
}

/**
 * Obsidian SecretStorage 适配。
 * 任一方法缺失时该能力返回 null / 静默跳过，由分层 store 降级；不把异常抛到同步主流程。
 */
export class ObsidianSecretStore implements CredentialStore {
  private readonly secret: SecretStorageLike
  constructor(secretStorage?: SecretStorageLike | null) {
    this.secret = secretStorage ?? {}
  }

  get available(): boolean {
    // 读、写方法都在才算可用；缺 setSecret 时上层走非剥离内存/明文兜底路径，
    // 否则分层 store 会把主存当可写，静默丢掉明文副本。
    return typeof this.secret.getSecret === 'function' && typeof this.secret.setSecret === 'function'
  }

  async get(key: string): Promise<string | null> {
    if (typeof this.secret.getSecret !== 'function') return null
    try {
      const value = await this.secret.getSecret(key)
      return typeof value === 'string' && value ? value : null
    } catch {
      return null
    }
  }

  async set(key: string, value: string): Promise<void> {
    if (typeof this.secret.setSecret !== 'function') return
    try {
      await this.secret.setSecret(key, value)
    } catch {
      /* 安全存储不可写：分层降级由 fallback 承担 */
    }
  }

  async delete(key: string): Promise<void> {
    if (typeof this.secret.clearSecret !== 'function') return
    try {
      await this.secret.clearSecret(key)
    } catch {
      /* 忽略 */
    }
  }

  async list(): Promise<string[]> {
    return []
  }
}

/**
 * 分层凭据存储：primary 优先（SecretStorage），fallback 兜底（旧明文 / 内存）。
 * - get：primary 命中即用；否则回退 fallback；
 * - set：写 primary；成功后清 fallback 副本（迁移语义）；
 * - delete：两侧都清。
 */
export class LayeredCredentialStore implements CredentialStore {
  constructor(
    private readonly primary: CredentialStore,
    private readonly fallback: CredentialStore = new MemoryCredentialStore(),
  ) {}

  async get(key: string): Promise<string | null> {
    const fromPrimary = await this.primary.get(key)
    if (fromPrimary !== null) return fromPrimary
    return this.fallback.get(key)
  }

  async set(key: string, value: string): Promise<void> {
    if (value === '') {
      await this.primary.delete(key)
      await this.fallback.delete(key)
      return
    }
    await this.primary.set(key, value)
    // 回读校验：primary 静默吞错/写不进去时，value 落到 fallback 且不清副本，
    // 保证凭据仍可从兜底侧读到；确认主存真正落盘后才清 fallback。
    let verified: string | null = null
    try {
      verified = await this.primary.get(key)
    } catch {
      verified = null
    }
    if (verified === value) {
      const existing = await this.fallback.get(key)
      if (existing !== null) await this.fallback.delete(key)
    } else {
      await this.fallback.set(key, value)
    }
  }

  async delete(key: string): Promise<void> {
    await this.primary.delete(key)
    await this.fallback.delete(key)
  }

  async list(): Promise<string[]> {
    const primary = await this.primary.list()
    const fallback = await this.fallback.list()
    return [...new Set([...primary, ...fallback])]
  }
}

export interface MigrationResult {
  /** 已迁入安全存储的字段 key。 */
  moved: string[]
  /** 旧明文里被清空的字段 key。 */
  cleared: string[]
}

/**
 * 把旧明文记录里的敏感字段迁入安全存储。
 * `legacy` 是普通键值记录（如 settings.hub / storage 配置）；`plaintextSink` 用于回写清除后的同形记录。
 * 返回迁移清单；调用方负责把清除后的持久化记录落盘。
 */
export async function migratePlaintextCredentials(
  legacy: Record<string, unknown> | undefined,
  store: CredentialStore,
  fields: ReadonlyArray<{ scope: CredentialScope; name: string }> = CREDENTIAL_FIELDS,
): Promise<MigrationResult> {
  const moved: string[] = []
  const cleared: string[] = []
  if (!legacy || typeof legacy !== 'object') return { moved, cleared }
  for (const field of fields) {
    const raw = legacy[field.name]
    if (typeof raw !== 'string' || raw === '') continue
    const key = credentialKey(field.scope, field.name)
    const existing = await store.get(key)
    if (existing === null) {
      await store.set(key, raw)
      moved.push(key)
    }
    cleared.push(key)
  }
  return { moved, cleared }
}

/** 从记录里剥离敏感字段（落盘前调用，避免明文回写 data.json）。 */
export function stripCredentialFields<T extends Record<string, unknown>>(
  record: T,
  fields: ReadonlyArray<{ name: string }> = CREDENTIAL_FIELDS,
): T {
  const out = { ...record }
  for (const field of fields) delete out[field.name]
  return out
}
