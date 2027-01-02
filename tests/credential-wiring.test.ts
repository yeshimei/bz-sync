import { describe, expect, it } from 'vitest'

import {
  LayeredCredentialStore,
  MemoryCredentialStore,
  ObsidianSecretStore,
  type CredentialStore,
} from '../src/core/secret-store'
import { normalizeSettings } from '../src/core/settings'
import type { PeerConfig, Settings, StorageConfig } from '../src/core/types'
import {
  hubSecretKey,
  migrateSettingsSecrets,
  peerTokenKey,
  persistSecretsToStore,
  readSecretsIntoSettings,
  storageSecretKey,
  stripSecretsForPersistence,
  turnSecretKey,
} from '../src/core/credential-wiring'

const PEER: PeerConfig = {
  id: 'peer-1',
  name: 'phone',
  address: '192.168.1.20:8747',
  token: 'peer-secret-token',
  platform: 'mobile',
  hasServer: false,
  autoSync: true,
}

const STORAGE: StorageConfig = {
  id: 'stor-1',
  name: 'webdav',
  kind: 'webdav',
  autoSync: true,
  endpoint: 'https://dav.example.com/dav',
  username: 'dav-user',
  password: 'webdav-password',
  spaceCode: 'BZS1.spaceId.spaceKey',
}

function fixture(): Settings {
  const settings = normalizeSettings(defaultSettings())
  settings.peers = [{ ...PEER }]
  settings.storages = [{ ...STORAGE }]
  settings.hub = {
    hubUrl: 'https://hub.example.com',
    vaultId: 'vault-id',
    token: 'hub-device-token',
    vk: 'hub-vk-recovery',
    deviceId: 'dev-1',
    autoSync: true,
  }
  settings.turn = { urls: ['turns:turn.example.com:3478'], username: 'turn-user', credential: 'turn-secret' }
  return settings
}

function defaultSettings(): Settings {
  // 复用 core/settings 的默认形状，避免手写字面量漏必填字段
  return normalizeSettings({ peers: [], storages: [] })
}

describe('credential wiring (audit 14)', () => {
  it('migrates plaintext peer/storage/hub/turn secrets into the credential store', async () => {
    const settings = fixture()
    const store: CredentialStore = new MemoryCredentialStore()

    const { moved } = await migrateSettingsSecrets(settings, store)

    expect(await store.get(peerTokenKey('peer-1'))).toBe('peer-secret-token')
    expect(await store.get(storageSecretKey('stor-1', 'password'))).toBe('webdav-password')
    expect(await store.get(storageSecretKey('stor-1', 'spaceCode'))).toBe('BZS1.spaceId.spaceKey')
    expect(await store.get(hubSecretKey('token'))).toBe('hub-device-token')
    expect(await store.get(hubSecretKey('vk'))).toBe('hub-vk-recovery')
    expect(await store.get(turnSecretKey('username'))).toBe('turn-user')
    expect(await store.get(turnSecretKey('credential'))).toBe('turn-secret')
    expect(moved.length).toBeGreaterThanOrEqual(7)
  })

  it('readSecrets prefers store value over plaintext fallback', async () => {
    const settings = fixture()
    const store: CredentialStore = new MemoryCredentialStore()
    await store.set(peerTokenKey('peer-1'), 'stored-token-wins')
    await readSecretsIntoSettings(settings, store)
    expect(settings.peers[0]?.token).toBe('stored-token-wins')
  })

  it('migrate does not overwrite an existing stored value', async () => {
    const settings = fixture()
    const store: CredentialStore = new MemoryCredentialStore()
    await store.set(peerTokenKey('peer-1'), 'keep-existing')
    const before = await store.get(peerTokenKey('peer-1'))
    await migrateSettingsSecrets(settings, store)
    expect(await store.get(peerTokenKey('peer-1'))).toBe(before)
  })

  it('persist writes current in-memory secrets to the store', async () => {
    const settings = fixture()
    settings.peers[0]!.token = 'rotated-token'
    const store: CredentialStore = new MemoryCredentialStore()
    await persistSecretsToStore(settings, store)
    expect(await store.get(peerTokenKey('peer-1'))).toBe('rotated-token')
  })

  it('stripSecrets removes plaintext credentials from the persistence snapshot but keeps identifiers', () => {
    const settings = fixture()
    const snapshot = stripSecretsForPersistence(settings)

    expect(snapshot.peers[0]?.token).toBe('')
    expect(snapshot.peers[0]?.address).toBe('192.168.1.20:8747')
    expect(snapshot.storages?.[0]?.password).toBeUndefined()
    expect(snapshot.storages?.[0]?.spaceCode).toBeUndefined()
    expect(snapshot.storages?.[0]?.username).toBe('dav-user')
    expect(snapshot.storages?.[0]?.endpoint).toBe('https://dav.example.com/dav')
    expect(snapshot.hub?.token).toBe('')
    expect(snapshot.hub?.vk).toBe('')
    expect(snapshot.hub?.hubUrl).toBe('https://hub.example.com')
    expect(snapshot.turn?.username).toBe('')
    expect(snapshot.turn?.credential).toBe('')
    expect(snapshot.turn?.urls).toEqual(['turns:turn.example.com:3478'])

    // 原 settings 未被剥离（内存态仍保留供运行时使用）
    expect(settings.peers[0]?.token).toBe('peer-secret-token')
    expect(settings.hub?.token).toBe('hub-device-token')
  })

  it('empty secret values are not persisted to the store', async () => {
    const settings = fixture()
    settings.peers[0]!.token = ''
    settings.hub!.token = ''
    const store: CredentialStore = new MemoryCredentialStore()
    await persistSecretsToStore(settings, store)
    expect(await store.list()).not.toContain(peerTokenKey('peer-1'))
    expect(await store.list()).not.toContain(hubSecretKey('token'))
  })

  it('凭据 key 符合 Obsidian SecretStorage ID 规则，落盘后重新加载仍能回读凭据', async () => {
    // Obsidian app.secretStorage 实际校验：仅小写字母、数字、连字符，1–64 字符
    const OBSIDIAN_SECRET_ID = /^[a-z0-9-]{1,64}$/
    const weirdStorageId = 'A_b-C.'.repeat(12)
    const keys = [
      peerTokenKey('peer-1'),
      peerTokenKey('UPPER.Peer:1'),
      storageSecretKey('stor-1', 'password'),
      storageSecretKey('stor-1', 'secretAccessKey'),
      storageSecretKey('stor-1', 'sessionToken'),
      storageSecretKey('stor-1', 'spaceCode'),
      storageSecretKey(weirdStorageId, 'secretAccessKey'),
      hubSecretKey('token'),
      hubSecretKey('vk'),
      turnSecretKey('username'),
      turnSecretKey('credential'),
    ]
    for (const key of keys) expect(key, key).toMatch(OBSIDIAN_SECRET_ID)

    const backing = new Map<string, string>()
    const strictAdapter = {
      getSecret: async (key: string) => {
        if (!OBSIDIAN_SECRET_ID.test(key)) throw new Error('invalid secret id')
        return backing.get(key) ?? ''
      },
      setSecret: async (key: string, value: string) => {
        if (!OBSIDIAN_SECRET_ID.test(key)) throw new Error('invalid secret id')
        backing.set(key, value)
      },
      clearSecret: async (key: string) => {
        backing.delete(key)
      },
    }
    const store = new LayeredCredentialStore(new ObsidianSecretStore(strictAdapter))

    await persistSecretsToStore(fixture(), store)
    expect(backing.has(storageSecretKey('stor-1', 'password'))).toBe(true)

    // 模拟重启：新 settings 只剩非敏感字段，安全存储读回全部凭据
    const fresh = normalizeSettings({ peers: [], storages: [] })
    fresh.peers = [{ ...PEER, token: '' }]
    fresh.storages = [{ ...STORAGE, password: undefined, spaceCode: undefined }]
    fresh.hub = { hubUrl: 'https://hub.example.com', vaultId: 'vault-id', token: '', vk: '', deviceId: 'dev-1', autoSync: true }
    fresh.turn = { urls: ['turns:turn.example.com:3478'], username: '', credential: '' }

    await readSecretsIntoSettings(fresh, store)

    expect(fresh.peers[0]?.token).toBe('peer-secret-token')
    expect(fresh.storages?.[0]?.password).toBe('webdav-password')
    expect(fresh.storages?.[0]?.spaceCode).toBe('BZS1.spaceId.spaceKey')
    expect(fresh.hub?.token).toBe('hub-device-token')
    expect(fresh.hub?.vk).toBe('hub-vk-recovery')
    expect(fresh.turn?.username).toBe('turn-user')
    expect(fresh.turn?.credential).toBe('turn-secret')
  })
})
