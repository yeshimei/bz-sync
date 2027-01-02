/**
 * 设置 ↔ 安全凭据存储接线（审计项 14）。
 *
 * 纯函数层：不 import Obsidian，便于单测。把 Settings 里散落的敏感字段
 * （配对令牌 / 存储密钥与空间码 / Hub token 与 VK / TURN 凭据）枚举成稳定 key，
 * 迁移进分层凭据存储；落盘前再把明文副本从 settings 上剥离，避免写回 data.json。
 *
 * - 读：安全存储命中即用；未命中回退旧明文（旧数据可继续读）；
 * - 写：当前内存里的凭据写入安全存储；
 * - 剥离：只影响持久化快照，内存态 settings 仍保留凭据供运行时使用；
 * - 本模块不把凭据写进日志 / 错误 / 诊断。
 */
import type { Settings, StorageConfig } from './types'
import type { CredentialStore } from './secret-store'

/**
 * Obsidian app.secretStorage 只接受「小写字母 + 数字 + 连字符、1–64 字符」的 ID；
 * 带冒号 / 大写 / 下划线的 key 会让 setSecret 抛错（被适配层静默吞掉），凭据只落进内存兜底，
 * 重启后丢失。所有 key 一律用 `bz-sync-<scope>-[稳定短哈希-]<名称>` 的合法 ID。
 */

/** 对任意原始 id 取稳定的 16 位十六进制短哈希（FNV-1a 64-bit），保证 key 只含小写字母数字。 */
function stableIdHash(text: string): string {
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i))
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, '0')
}

/** 直连存储敏感字段 → 合法的 key 片段（全小写 + 连字符）。 */
const STORAGE_SECRET_SLUG: Record<string, string> = {
  password: 'password',
  secretAccessKey: 'secret-access-key',
  sessionToken: 'session-token',
  spaceCode: 'space-code',
}

/** 配对设备令牌的存储 key。 */
export function peerTokenKey(peerId: string): string {
  return `bz-sync-peer-${stableIdHash(peerId)}-token`
}

/** 直连存储凭据字段的存储 key。 */
export function storageSecretKey(storageId: string, field: string): string {
  const slug = STORAGE_SECRET_SLUG[field] ?? field.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return `bz-sync-storage-${stableIdHash(storageId)}-${slug || 'secret'}`
}

/** Hub 凭据字段的存储 key。 */
export function hubSecretKey(field: 'token' | 'vk'): string {
  return `bz-sync-hub-${field}`
}

/** TURN 凭据字段的存储 key。 */
export function turnSecretKey(field: 'username' | 'credential'): string {
  return `bz-sync-turn-${field}`
}

/** 直连存储里需要迁入安全存储的敏感字段。 */
const STORAGE_SECRET_FIELDS = ['password', 'secretAccessKey', 'sessionToken', 'spaceCode'] as const

type StorageSecretField = (typeof STORAGE_SECRET_FIELDS)[number]

/** 读取某条存储配置的敏感字段（供迁移/剥离遍历）。 */
function storageSecretEntries(cfg: StorageConfig): Array<{ field: StorageSecretField; value: string | undefined; key: string }> {
  const record = cfg as Record<StorageSecretField, string | undefined>
  return STORAGE_SECRET_FIELDS.map((field) => ({
    field,
    value: record[field],
    key: storageSecretKey(cfg.id, field),
  }))
}

/**
 * 把安全存储里的凭据回填到内存 settings；未命中保留旧明文。
 * 迁移入口：先读安全存储，再把明文补写进安全存储。
 */
export async function readSecretsIntoSettings(settings: Settings, store: CredentialStore): Promise<void> {
  for (const peer of settings.peers) {
    const stored = await store.get(peerTokenKey(peer.id))
    if (stored !== null) peer.token = stored
  }
  for (const cfg of settings.storages ?? []) {
    const record = cfg as Record<StorageSecretField, string | undefined>
    for (const entry of storageSecretEntries(cfg)) {
      const stored = await store.get(entry.key)
      if (stored !== null) record[entry.field] = stored
    }
  }
  if (settings.hub) {
    const token = await store.get(hubSecretKey('token'))
    if (token !== null) settings.hub.token = token
    const vk = await store.get(hubSecretKey('vk'))
    if (vk !== null) settings.hub.vk = vk
  }
  if (settings.turn) {
    const username = await store.get(turnSecretKey('username'))
    if (username !== null) settings.turn.username = username
    const credential = await store.get(turnSecretKey('credential'))
    if (credential !== null) settings.turn.credential = credential
  }
}

/** 把当前内存 settings 里的凭据写入安全存储（空串不写）。 */
export async function persistSecretsToStore(settings: Settings, store: CredentialStore): Promise<void> {
  for (const peer of settings.peers) {
    if (peer.token) await store.set(peerTokenKey(peer.id), peer.token)
  }
  for (const cfg of settings.storages ?? []) {
    for (const entry of storageSecretEntries(cfg)) {
      if (entry.value) await store.set(entry.key, entry.value)
    }
  }
  if (settings.hub) {
    if (settings.hub.token) await store.set(hubSecretKey('token'), settings.hub.token)
    if (settings.hub.vk) await store.set(hubSecretKey('vk'), settings.hub.vk)
  }
  if (settings.turn) {
    if (settings.turn.username) await store.set(turnSecretKey('username'), settings.turn.username)
    if (settings.turn.credential) await store.set(turnSecretKey('credential'), settings.turn.credential)
  }
}

/**
 * 旧明文 → 安全存储迁移：安全存储已有值则以它为准；否则把明文补写进去。
 * 不删除内存态凭据（运行时还要用）；剥离只发生在落盘快照里。
 */
export async function migrateSettingsSecrets(settings: Settings, store: CredentialStore): Promise<{ moved: string[] }> {
  const moved: string[] = []
  for (const peer of settings.peers) {
    const key = peerTokenKey(peer.id)
    const existing = await store.get(key)
    if (existing === null && peer.token) {
      await store.set(key, peer.token)
      moved.push(key)
    }
  }
  for (const cfg of settings.storages ?? []) {
    for (const entry of storageSecretEntries(cfg)) {
      if (!entry.value) continue
      const existing = await store.get(entry.key)
      if (existing === null) {
        await store.set(entry.key, entry.value)
        moved.push(entry.key)
      }
    }
  }
  if (settings.hub) {
    for (const field of ['token', 'vk'] as const) {
      const value = settings.hub[field]
      if (!value) continue
      const key = hubSecretKey(field)
      const existing = await store.get(key)
      if (existing === null) {
        await store.set(key, value)
        moved.push(key)
      }
    }
  }
  if (settings.turn) {
    for (const field of ['username', 'credential'] as const) {
      const value = settings.turn[field]
      if (!value) continue
      const key = turnSecretKey(field)
      const existing = await store.get(key)
      if (existing === null) {
        await store.set(key, value)
        moved.push(key)
      }
    }
  }
  return { moved }
}

/**
 * 生成落盘快照：剥离敏感明文字段。返回新对象，不改入参。
 * 非敏感字段（用户名 / accessKeyId / endpoint 等）原样保留。
 */
export function stripSecretsForPersistence(settings: Settings): Settings {
  const peers = settings.peers.map((peer) => {
    const { token: _token, ...rest } = peer
    return { ...rest, token: '' }
  })
  const storages = (settings.storages ?? []).map((cfg) => {
    const { password: _pw, secretAccessKey: _sak, sessionToken: _st, spaceCode: _code, ...rest } = cfg
    return { ...rest }
  })
  const out: Settings = { ...settings, peers, storages }
  if (settings.hub) {
    const { token: _token, vk: _vk, ...rest } = settings.hub
    out.hub = { ...rest, token: '', vk: '' }
  }
  if (settings.turn) {
    const { username: _u, credential: _c, ...rest } = settings.turn
    out.turn = { ...rest, username: '', credential: '' }
  }
  return out
}
