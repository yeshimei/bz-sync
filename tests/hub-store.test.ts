import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_QUOTA_BYTES,
  HubStore,
  HubStoreError,
  INVITE_MAX_USES,
  purgeInviteSecrets,
  vaultFilePath,
  writeJsonAtomic,
  type InviteRecord,
  type VaultRecord,
} from '../hub/src/store'

const adminToken = 'a'.repeat(43)
const NOW = 1_800_000_000_000

const tempDirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-store-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function invite(overrides: Partial<InviteRecord> = {}): InviteRecord {
  const secret = Buffer.alloc(32, 7).toString('base64url')
  return {
    inviteId: 'invite-1',
    secret,
    secretHash: 'b'.repeat(64),
    createdBy: 'dev-1',
    createdAt: NOW,
    expiresAt: NOW + 600_000,
    maxUses: INVITE_MAX_USES,
    ...overrides,
  }
}

function vault(vaultId = 'AAECAwQFBgcICQoLDA0ODw', overrides: Partial<VaultRecord> = {}): VaultRecord {
  return {
    vaultId,
    createdAt: NOW,
    seq: 0,
    tombstoneFloor: 0,
    quotaBytes: DEFAULT_QUOTA_BYTES,
    status: 'active',
    devices: {},
    invites: {},
    ...overrides,
  }
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fsp.readFile(file, 'utf8')) as Record<string, unknown>
}

describe('hub store initialization', () => {
  it('creates hub.json/tmp/vaults and stores only the admin token hash', async () => {
    const dataDir = await tempDir()
    const store = await HubStore.open({ dataDir, now: () => NOW })
    expect(store.generatedAdminToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const token = store.generatedAdminToken!
    expect(store.verifyAdminToken(token)).toBe(true)
    expect(store.verifyAdminToken(`${token}x`)).toBe(false)
    expect(store.verifyAdminToken('')).toBe(false)
    expect(store.defaultQuotaBytes).toBe(DEFAULT_QUOTA_BYTES)

    const hub = await readJson(path.join(dataDir, 'hub.json'))
    expect(hub).toMatchObject({
      schemaVersion: 1,
      createdAt: NOW,
      config: { defaultQuotaBytes: DEFAULT_QUOTA_BYTES },
    })
    expect(hub.adminTokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(hub.adminTokenHash).not.toBe(token)
    expect(await fsp.readFile(path.join(dataDir, 'hub.json'), 'utf8')).not.toContain(token)
    for (const sub of ['vaults', 'tmp']) {
      expect((await fsp.stat(path.join(dataDir, sub))).isDirectory()).toBe(true)
    }

    // Reopen without env: generated token is gone from memory but its hash still verifies.
    const reopened = await HubStore.open({ dataDir })
    expect(reopened.generatedAdminToken).toBeUndefined()
    expect(reopened.verifyAdminToken(token)).toBe(true)
    expect(reopened.verifyAdminToken('wrong')).toBe(false)
  })

  it('takes admin token / default quota from env/CLI and updates the stored hash', async () => {
    const dataDir = await tempDir()
    const first = await HubStore.open({ dataDir, adminToken, defaultQuotaBytes: 12345 })
    expect(first.generatedAdminToken).toBeUndefined()
    expect(first.verifyAdminToken(adminToken)).toBe(true)
    expect(first.defaultQuotaBytes).toBe(12345)
    const hub1 = await readJson(path.join(dataDir, 'hub.json'))
    expect(hub1.adminTokenHash).not.toBe(adminToken)
    expect(hub1.config).toEqual({ defaultQuotaBytes: 12345 })

    const other = 'b'.repeat(40)
    const rotated = await HubStore.open({ dataDir, adminToken: other })
    expect(rotated.verifyAdminToken(other)).toBe(true)
    expect(rotated.verifyAdminToken(adminToken)).toBe(false)
    expect(rotated.defaultQuotaBytes).toBe(12345)
  })

  it('rejects short/unsafe admin tokens and bad quotas before writing anything', async () => {
    const dataDir = await tempDir()
    await expect(HubStore.open({ dataDir, adminToken: 'short' })).rejects.toMatchObject({
      code: 'invalid-admin-token',
    })
    await expect(HubStore.open({ dataDir, adminToken: `${'a'.repeat(40)}\n` })).rejects.toMatchObject({
      code: 'invalid-admin-token',
    })
    expect(await fsp.readdir(dataDir)).toEqual([])
    await expect(
      HubStore.open({ dataDir, adminToken, defaultQuotaBytes: 0 }),
    ).rejects.toMatchObject({ code: 'bad-quota' })
    await expect(
      HubStore.open({ dataDir, adminToken, defaultQuotaBytes: 1.5 }),
    ).rejects.toMatchObject({ code: 'bad-quota' })
  })

  it('fails closed on corrupt hub.json instead of overwriting it', async () => {
    const dataDir = await tempDir()
    const hubPath = path.join(dataDir, 'hub.json')
    await fsp.writeFile(hubPath, '{not json', 'utf8')
    await expect(HubStore.open({ dataDir, adminToken })).rejects.toMatchObject({ code: 'corrupt-hub' })
    expect(await fsp.readFile(hubPath, 'utf8')).toBe('{not json')

    await fsp.writeFile(
      hubPath,
      JSON.stringify({ schemaVersion: 2, adminTokenHash: 'a'.repeat(64), createdAt: NOW, config: {} }),
      'utf8',
    )
    await expect(HubStore.open({ dataDir })).rejects.toMatchObject({ code: 'unsupported-schema' })
    await expect(HubStore.open({ dataDir, adminToken })).rejects.toBeInstanceOf(HubStoreError)

    await fsp.writeFile(
      hubPath,
      JSON.stringify({ schemaVersion: 1, adminTokenHash: 'zz', createdAt: NOW, config: {} }),
      'utf8',
    )
    await expect(HubStore.open({ dataDir })).rejects.toMatchObject({ code: 'corrupt-hub' })
  })

  it('fails closed on corrupt vault.json and preserves the file', async () => {
    const dataDir = await tempDir()
    const store = await HubStore.open({ dataDir, adminToken })
    const v = vault()
    await store.createVault(v)
    const file = vaultFilePath(dataDir, v.vaultId)
    await fsp.writeFile(file, '{"vaultId":"tampered"', 'utf8')
    await expect(HubStore.open({ dataDir })).rejects.toMatchObject({ code: 'corrupt-vault' })
    expect(await fsp.readFile(file, 'utf8')).toBe('{"vaultId":"tampered"')

    await fsp.writeFile(file, JSON.stringify({ ...v, vaultId: 'BBECAwQFBgcICQoLDA0ODw' }), 'utf8')
    await expect(HubStore.open({ dataDir })).rejects.toMatchObject({ code: 'corrupt-vault' })

    await fsp.rm(file)
    await expect(HubStore.open({ dataDir })).rejects.toMatchObject({ code: 'corrupt-vault' })
  })
})

describe('hub store vault persistence', () => {
  const tokenHash = 'c'.repeat(64)

  function fullVault(): VaultRecord {
    return vault(undefined, {
      devices: {
        phone: {
          deviceId: 'phone',
          tokenHash,
          platform: 'mobile',
          createdAt: NOW,
          lastSeenAt: NOW,
          cursor: 0,
        },
      },
      invites: { 'inv-1': invite({ inviteId: 'inv-1' }) },
    })
  }

  it('creates, clones, reloads and rejects duplicate / invalid vaults', async () => {
    const dataDir = await tempDir()
    const store = await HubStore.open({ dataDir, adminToken })
    const v = fullVault()
    await store.createVault(v)

    expect(store.listVaultIds()).toEqual([v.vaultId])
    expect(store.findVaultIdByTokenHash(tokenHash)).toBe(v.vaultId)
    expect(store.findVaultIdByTokenHash('d'.repeat(64))).toBeUndefined()
    const snapshot = store.getVault(v.vaultId)!
    expect(snapshot).toEqual(v)
    snapshot.seq = 99
    expect(store.getVault(v.vaultId)!.seq).toBe(0)

    await expect(store.createVault(v)).rejects.toMatchObject({ code: 'vault-exists' })
    await expect(store.createVault({ ...v, vaultId: 'not-a-vault' })).rejects.toMatchObject({
      code: 'bad-vault-id',
    })
    await expect(
      store.createVault({ ...v, vaultId: 'BBECAwQFBgcICQoLDA0ODw', status: 'broken' as 'active' }),
    ).rejects.toBeInstanceOf(HubStoreError)

    const reopened = await HubStore.open({ dataDir })
    expect(reopened.getVault(v.vaultId)).toEqual(v)
    expect(reopened.findVaultIdByTokenHash(tokenHash)).toBe(v.vaultId)
  })

  it('serializes concurrent mutations per vault and persists every change', async () => {
    const dataDir = await tempDir()
    const store = await HubStore.open({ dataDir, adminToken })
    const v = fullVault()
    await store.createVault(v)

    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.mutateVault(v.vaultId, async (draft) => {
          await new Promise((resolve) => setTimeout(resolve, 1))
          draft.seq += 1
          draft.devices.phone!.lastSeenAt = NOW + i + 1
        }),
      ),
    )
    expect(store.getVault(v.vaultId)!.seq).toBe(20)
    const reopened = await HubStore.open({ dataDir })
    expect(reopened.getVault(v.vaultId)!.seq).toBe(20)
    expect(reopened.getVault(v.vaultId)!.devices.phone!.lastSeenAt).toBe(NOW + 20)

    await expect(store.mutateVault('AAECAwQFBgcICQoLDA0OEQ', () => undefined)).rejects.toMatchObject({
      code: 'vault-not-found',
    })
    await expect(store.mutateVault('../x', () => undefined)).rejects.toMatchObject({
      code: 'bad-vault-id',
    })
  })

  it('purges invite secrets on expiry/use, keeps records, and saves the change', async () => {
    const dataDir = await tempDir()
    let clock = NOW
    const store = await HubStore.open({ dataDir, adminToken, now: () => clock })
    const v = vault(undefined, {
      invites: {
        live: invite({ inviteId: 'live', expiresAt: NOW + 60_000 }),
        expired: invite({ inviteId: 'expired', expiresAt: NOW + 1_000 }),
        used: invite({ inviteId: 'used', usedAt: NOW + 500, usedBy: 'phone' }),
      },
    })
    await store.createVault(v)
    // A used invite's secret is already due for removal at NOW.
    expect(purgeInviteSecrets(structuredClone(v), NOW)).toBe(true)

    clock = NOW + 1_000
    const changed = await store.sweepExpiredSecrets()
    expect(changed).toBe(1)
    const after = store.getVault(v.vaultId)!
    expect(after.invites.live?.secret).toBeDefined()
    expect(after.invites.expired?.secret).toBeUndefined()
    expect(after.invites.used?.secret).toBeUndefined()
    // Records survive so enroll can still answer invite-expired / invite-used.
    expect(Object.keys(after.invites).sort()).toEqual(['expired', 'live', 'used'])
    expect(after.invites.expired?.expiresAt).toBe(NOW + 1_000)

    const onDisk = await readJson(vaultFilePath(dataDir, v.vaultId))
    const invites = onDisk.invites as Record<string, { secret?: string }>
    expect(invites.expired?.secret).toBeUndefined()
    expect(invites.used?.secret).toBeUndefined()
    expect(invites.live?.secret).toBe(v.invites.live?.secret)

    // Startup cleanup also drops a secret that expired while the process was down.
    const v2 = vault('BBECAwQFBgcICQoLDA0ODw', {
      invites: { stale: invite({ inviteId: 'stale', expiresAt: NOW + 1_000 }) },
    })
    await store.createVault(v2)
    const reopened = await HubStore.open({ dataDir, adminToken, now: () => NOW + 2_000 })
    expect(reopened.getVault(v2.vaultId)!.invites.stale?.secret).toBeUndefined()
    expect(reopened.getVault(v2.vaultId)!.invites.stale).toBeDefined()
    expect((await readJson(vaultFilePath(dataDir, v2.vaultId))).invites).not.toHaveProperty(
      'stale.secret',
    )
  })
})

describe('atomic JSON write', () => {
  it('writes valid JSON with no temp leftovers and replaces atomically', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'nested', 'data.json')
    await writeJsonAtomic(file, { a: 1 })
    await writeJsonAtomic(file, { a: 2 })
    expect(await readJson(file)).toEqual({ a: 2 })
    const entries = await fsp.readdir(path.dirname(file))
    expect(entries).toEqual(['data.json'])
  })

  it('leaves the old file intact when the new value cannot be serialized', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'data.json')
    await writeJsonAtomic(file, { ok: true })
    const circular: Record<string, unknown> = {}
    circular.self = circular
    await expect(writeJsonAtomic(file, circular)).rejects.toThrow()
    expect(await readJson(file)).toEqual({ ok: true })
    expect(await fsp.readdir(dir)).toEqual(['data.json'])
  })

  it.skipIf(process.platform === 'win32')('uses 0600 files and 0700 directories', async () => {
    const dataDir = await tempDir()
    const store = await HubStore.open({ dataDir, adminToken })
    await store.createVault(vault())
    const mode = async (p: string): Promise<number> => (await fsp.stat(p)).mode & 0o777
    expect(await mode(path.join(dataDir, 'hub.json'))).toBe(0o600)
    expect(await mode(dataDir)).toBe(0o700)
    expect(await mode(path.join(dataDir, 'vaults'))).toBe(0o700)
    expect(await mode(path.join(dataDir, 'vaults', 'AAECAwQFBgcICQoLDA0ODw'))).toBe(0o700)
    expect(await mode(vaultFilePath(dataDir, 'AAECAwQFBgcICQoLDA0ODw'))).toBe(0o600)
  })
})
