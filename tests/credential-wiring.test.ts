import { describe, expect, it } from 'vitest'

import { MemoryCredentialStore, type CredentialStore } from '../src/core/secret-store'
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
})
