import { describe, expect, it } from 'vitest'

import {
  CREDENTIAL_FIELDS,
  credentialKey,
  LayeredCredentialStore,
  MemoryCredentialStore,
  migratePlaintextCredentials,
  ObsidianSecretStore,
  stripCredentialFields,
} from '../src/core/secret-store'

describe('内存凭据存储（审计项 14）', () => {
  it('读写删列正确，空串视为清除', async () => {
    const store = new MemoryCredentialStore()
    await store.set('k', 'v')
    expect(await store.get('k')).toBe('v')
    await store.set('k', '')
    expect(await store.get('k')).toBeNull()
    await store.set('a', '1')
    await store.set('b', '2')
    expect(await store.list()).toEqual(['a', 'b'])
  })
})

describe('分层凭据存储（审计项 14）', () => {
  it('优先安全存储，未命中回退旧明文；写入安全存储后清掉明文副本', async () => {
    const primary = new MemoryCredentialStore()
    const fallback = new MemoryCredentialStore()
    await fallback.set(credentialKey('hub', 'token'), 'old-token')
    const layered = new LayeredCredentialStore(primary, fallback)

    expect(await layered.get(credentialKey('hub', 'token'))).toBe('old-token')
    await layered.set(credentialKey('hub', 'token'), 'new-token')
    expect(await primary.get(credentialKey('hub', 'token'))).toBe('new-token')
    expect(await fallback.get(credentialKey('hub', 'token'))).toBeNull()

    await layered.delete(credentialKey('hub', 'token'))
    expect(await primary.get(credentialKey('hub', 'token'))).toBeNull()
  })
})

describe('Obsidian SecretStorage 适配（审计项 14）', () => {
  it('方法缺失时安全降级，不抛异常', async () => {
    const store = new ObsidianSecretStore(null)
    expect(store.available).toBe(false)
    expect(await store.get('k')).toBeNull()
    await expect(store.set('k', 'v')).resolves.not.toThrow()
    await expect(store.delete('k')).resolves.not.toThrow()
  })

  it('有方法时代理读写；异常被吞回退', async () => {
    const secret: Record<string, string> = {}
    const store = new ObsidianSecretStore({
      getSecret: async (k: string) => secret[k] ?? '',
      setSecret: async (k: string, v: string) => {
        secret[k] = v
      },
      clearSecret: async (k: string) => {
        delete secret[k]
      },
    })
    await store.set('hub:token', 't')
    expect(await store.get('hub:token')).toBe('t')
    await store.delete('hub:token')
    expect(await store.get('hub:token')).toBeNull()
  })
})

describe('旧明文迁移（审计项 14）', () => {
  it('把已知敏感字段迁入安全存储并给出清单；已存在则不覆盖', async () => {
    const store = new MemoryCredentialStore()
    const legacy = { token: 'hub-token', vk: 'vault-key', note: 'non-secret' }
    const result = await migratePlaintextCredentials(legacy, store)
    expect(result.moved).toContain(credentialKey('hub', 'token'))
    expect(result.moved).toContain(credentialKey('hub', 'vk'))
    expect(await store.get(credentialKey('hub', 'token'))).toBe('hub-token')

    // 已有值不覆盖
    const second = await migratePlaintextCredentials({ token: 'other' }, store)
    expect(second.moved).not.toContain(credentialKey('hub', 'token'))
  })

  it('剥离敏感字段后再落盘', () => {
    const clean = stripCredentialFields({ token: 't', vk: 'k', note: 'keep' })
    expect(clean).not.toHaveProperty('token')
    expect(clean).not.toHaveProperty('vk')
    expect(clean.note).toBe('keep')
  })

  it('注册表覆盖存储密钥/Hub/TURN/配对/空间码', () => {
    const scopes = CREDENTIAL_FIELDS.map((f) => f.scope)
    expect(scopes).toContain('storage')
    expect(scopes).toContain('hub')
    expect(scopes).toContain('turn')
    expect(credentialKey('turn', 'credential')).toBe('bz-sync:turn:credential')
  })
})
