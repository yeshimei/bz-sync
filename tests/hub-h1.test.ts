import { createHash, createHmac, randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { hubEnrollProof } from '../src/core/hub-crypto'
import { isHubInviteId, isHubInviteSecret, isHubVaultId, isHubVaultKey } from '../src/core/hub-protocol'
import {
  startHubServer,
  type HubLoggerEntry,
  type HubServer,
  type HubServerOptions,
} from '../hub/src/server'

const ADMIN = 'A'.repeat(20) + 'b'.repeat(20) + '_admin-token'
const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')
const sha256hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const newVaultId = (): string => b64url(randomBytes(16))

interface TestClock {
  now: () => number
  ref: { t: number }
  advance: (ms: number) => void
}

function makeClock(start = 1_800_000_000_000): TestClock {
  const ref = { t: start }
  return {
    ref,
    now: () => ref.t,
    advance: (ms: number) => {
      ref.t += ms
    },
  }
}

interface RunningHub {
  hub: HubServer
  baseUrl: string
  logs: HubLoggerEntry[]
}

const running: RunningHub[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const item of running.splice(0)) {
    await item.hub.close().catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function tempDataDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-h1-'))
  tempDirs.push(dir)
  return dir
}

async function startAt(
  dataDir: string,
  clock: TestClock,
  extra: Partial<HubServerOptions> = {},
): Promise<RunningHub> {
  const logs: HubLoggerEntry[] = []
  const hub = await startHubServer({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    now: clock.now,
    logger: (entry) => logs.push(entry),
    sweepIntervalMs: 0,
    ...extra,
  })
  const item: RunningHub = { hub, baseUrl: hub.baseUrl, logs }
  running.push(item)
  return item
}

interface FreshHub extends RunningHub {
  dataDir: string
  clock: TestClock
}

async function freshHub(extra: Partial<HubServerOptions> = {}): Promise<FreshHub> {
  const dataDir = await tempDataDir()
  const clock = makeClock()
  const started = await startAt(dataDir, clock, extra)
  return { ...started, dataDir, clock }
}

interface RequestOptions {
  admin?: boolean
  token?: string
  body?: unknown
  rawBody?: string
  headers?: Record<string, string>
}

interface HttpResult {
  status: number
  headers: Headers
  json: any
  text: string
}

async function call(
  target: RunningHub | string,
  method: string,
  pathname: string,
  opts: RequestOptions = {},
): Promise<HttpResult> {
  const base = typeof target === 'string' ? target : target.baseUrl
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (opts.admin) headers.authorization = `Bearer ${ADMIN}`
  else if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`
  let body: string | undefined
  if (opts.rawBody !== undefined) body = opts.rawBody
  else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body)
    headers['content-type'] ??= 'application/json'
  }
  const res = await fetch(`${base}${pathname}`, { method, headers, body })
  const text = await res.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, headers: res.headers, json, text }
}

async function createVault(
  hub: RunningHub,
  overrides: { vaultId?: string; deviceId?: string; platform?: string; admin?: boolean; token?: string } = {},
): Promise<HttpResult> {
  return call(hub, 'POST', '/bz/v1/admin/vaults', {
    admin: overrides.admin ?? true,
    token: overrides.token,
    body: {
      vaultId: overrides.vaultId ?? newVaultId(),
      device: {
        deviceId: overrides.deviceId ?? 'dev-a',
        platform: overrides.platform ?? 'desktop',
      },
    },
  })
}

async function createInviteFor(
  hub: RunningHub,
  token: string,
  body: Record<string, unknown> = {},
): Promise<{ inviteId: string; secret: string; expiresAt: number }> {
  const res = await call(hub, 'POST', '/bz/v1/invites', { token, body })
  expect(res.status).toBe(201)
  return {
    inviteId: res.json.inviteId as string,
    secret: res.json.secret as string,
    expiresAt: res.json.expiresAt as number,
  }
}

function enrollProofWithNode(
  secret: string,
  vaultId: string,
  inviteId: string,
  deviceId: string,
): string {
  const key = Buffer.from(secret, 'base64url')
  return createHmac('sha256', key)
    .update(`bz-sync/hub/enroll/v1|${vaultId}|${inviteId}|${deviceId}`)
    .digest('base64url')
}

async function vaultFilePathOf(dataDir: string, vaultId: string): Promise<string> {
  return path.join(dataDir, 'vaults', vaultId, 'vault.json')
}

async function readVault(dataDir: string, vaultId: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fsp.readFile(await vaultFilePathOf(dataDir, vaultId), 'utf8')) as Record<
    string,
    unknown
  >
}

describe('hub HTTP healthz and admin vault creation', () => {
  it('serves healthz without auth and leaks no vault data', async () => {
    const h = await freshHub()
    const res = await call(h, 'GET', '/bz/v1/healthz')
    expect(res.status).toBe(200)
    expect(res.json).toEqual({
      ok: true,
      version: expect.any(String),
      protocol: 1,
      minClient: expect.any(String),
    })
    expect(Object.keys(res.json).sort()).toEqual(['minClient', 'ok', 'protocol', 'version'])
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
    expect(res.text).not.toContain(ADMIN)
  })

  it('rejects missing/wrong admin credentials and never accepts a device token as admin', async () => {
    const h = await freshHub()
    for (const req of [
      await createVault(h, { admin: false }),
      await createVault(h, { admin: false, token: 'wrong-token' }),
      await createVault(h, { admin: false, token: ADMIN.slice(0, -1) }),
    ]) {
      expect(req.status).toBe(401)
      expect(req.json).toEqual({ ok: false, error: { code: 'unauthorized' } })
    }
    const vaultId = newVaultId()
    const created = await createVault(h, { vaultId })
    expect(created.status).toBe(201)
    const deviceToken = created.json.deviceToken as string
    const asAdmin = await call(h, 'POST', '/bz/v1/admin/vaults', {
      token: deviceToken,
      body: { vaultId: newVaultId(), device: { deviceId: 'dev-x', platform: 'desktop' } },
    })
    expect(asAdmin.status).toBe(401)
    expect(asAdmin.json).toEqual({ ok: false, error: { code: 'unauthorized' } })
    expect(await readVault(h.dataDir, vaultId)).toBeDefined()
  })

  it('creates a vault with its first device and stores only token hashes', async () => {
    const h = await freshHub()
    const vaultId = newVaultId()
    const res = await createVault(h, { vaultId })
    expect(res.status).toBe(201)
    expect(res.json).toEqual({ ok: true, vaultId, seq: 0, deviceToken: expect.any(String) })
    const deviceToken = res.json.deviceToken as string
    expect(deviceToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(deviceToken, 'base64url').length).toBe(32)
    expect(isHubVaultId(vaultId)).toBe(true)

    const vault = await readVault(h.dataDir, vaultId)
    expect(vault).toMatchObject({
      vaultId,
      seq: 0,
      tombstoneFloor: 0,
      status: 'active',
      invites: {},
    })
    expect(vault.quotaBytes).toBe(5 * 1024 * 1024 * 1024)
    const devices = vault.devices as Record<string, Record<string, unknown>>
    expect(devices['dev-a']).toMatchObject({
      deviceId: 'dev-a',
      platform: 'desktop',
      cursor: 0,
      tokenHash: sha256hex(deviceToken),
    })
    const vaultText = await fsp.readFile(await vaultFilePathOf(h.dataDir, vaultId), 'utf8')
    expect(vaultText).not.toContain(deviceToken)
    const hubText = await fsp.readFile(path.join(h.dataDir, 'hub.json'), 'utf8')
    expect(hubText).not.toContain(ADMIN)
    expect(hubText).toContain(sha256hex(ADMIN))
  })

  it('uses BZ_HUB_DEFAULT_QUOTA-equivalent option for new vaults', async () => {
    const h = await freshHub({ defaultQuotaBytes: 12_345 })
    const res = await createVault(h)
    expect(res.status).toBe(201)
    expect((await readVault(h.dataDir, res.json.vaultId as string)).quotaBytes).toBe(12_345)
  })

  it('rejects duplicate vaultId with 409 vault-exists and concurrent creates yield exactly one winner', async () => {
    const h = await freshHub()
    const vaultId = newVaultId()
    const first = await createVault(h, { vaultId })
    expect(first.status).toBe(201)
    const dup = await createVault(h, { vaultId })
    expect(dup.status).toBe(409)
    expect(dup.json).toEqual({ ok: false, error: { code: 'vault-exists' } })

    const raceId = newVaultId()
    const [a, b, c] = await Promise.all([
      createVault(h, { vaultId: raceId, deviceId: 'race-a' }),
      createVault(h, { vaultId: raceId, deviceId: 'race-b' }),
      createVault(h, { vaultId: raceId, deviceId: 'race-c' }),
    ])
    expect([a.status, b.status, c.status].sort()).toEqual([201, 409, 409])
    const vault = await readVault(h.dataDir, raceId)
    expect(Object.keys(vault.devices as Record<string, unknown>)).toHaveLength(1)
  })

  it('rejects malformed bodies / ids / platforms with 400 and leaves no vault residue', async () => {
    const h = await freshHub()
    const bodies: unknown[] = [
      { vaultId: '../escape', device: { deviceId: 'd', platform: 'desktop' } },
      { vaultId: 'short', device: { deviceId: 'd', platform: 'desktop' } },
      { vaultId: newVaultId(), device: { deviceId: '', platform: 'desktop' } },
      { vaultId: newVaultId(), device: { deviceId: 'a|b', platform: 'desktop' } },
      { vaultId: newVaultId(), device: { deviceId: 'a/b', platform: 'desktop' } },
      { vaultId: newVaultId(), device: { deviceId: 'dev', platform: 'web' } },
      { vaultId: newVaultId() },
      { vaultId: newVaultId(), device: { deviceId: 'dev' } },
      { vaultId: newVaultId(), device: 'nope' },
      [],
      'string',
    ]
    for (const body of bodies) {
      const res = await call(h, 'POST', '/bz/v1/admin/vaults', { admin: true, body })
      expect(res.status).toBe(400)
      expect(res.json.ok).toBe(false)
      expect(res.json.error.code).toBe('bad-request')
    }
    for (const [rawBody, contentType] of [
      ['{bad json', 'application/json'],
      ['', 'application/json'],
      ['{"vaultId":"x"}', 'text/plain'],
    ] as const) {
      const res = await call(h, 'POST', '/bz/v1/admin/vaults', {
        admin: true,
        rawBody,
        headers: { 'content-type': contentType },
      })
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
      expect(res.text).not.toMatch(/SyntaxError|at JSON\.parse|stack/)
    }
    expect(await fsp.readdir(path.join(h.dataDir, 'vaults'))).toEqual([])
    // No temp files left behind by atomic writes.
    expect((await fsp.readdir(h.dataDir)).sort()).toEqual(['hub.json', 'tmp', 'vaults'])
  })
})

describe('hub admin device register / revoke / status', () => {
  it('registers a new device and rotates the token of an existing device', async () => {
    const h = await freshHub()
    const vaultId = newVaultId()
    const created = await createVault(h, { vaultId, deviceId: 'dev-a' })
    const oldToken = created.json.deviceToken as string

    const reg = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'dev-b', platform: 'mobile' },
    })
    expect(reg.status).toBe(200)
    expect(reg.json).toEqual({ ok: true, deviceToken: expect.any(String) })
    const tokenB = reg.json.deviceToken as string
    expect(tokenB).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(tokenB).not.toBe(oldToken)

    let vault = await readVault(h.dataDir, vaultId)
    let devices = vault.devices as Record<string, Record<string, unknown>>
    expect(devices['dev-b']).toMatchObject({
      deviceId: 'dev-b',
      platform: 'mobile',
      cursor: 0,
      tokenHash: sha256hex(tokenB),
    })
    expect(devices['dev-a']!.tokenHash).toBe(sha256hex(oldToken))

    // Re-register dev-a: new token hash replaces the old one.
    const regA = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'dev-a', platform: 'desktop' },
    })
    expect(regA.status).toBe(200)
    const newTokenA = regA.json.deviceToken as string
    expect(newTokenA).not.toBe(oldToken)
    vault = await readVault(h.dataDir, vaultId)
    devices = vault.devices as Record<string, Record<string, unknown>>
    expect(devices['dev-a']!.tokenHash).toBe(sha256hex(newTokenA))
    expect(devices['dev-a']!.tokenHash).not.toBe(sha256hex(oldToken))
    expect(JSON.stringify(vault)).not.toContain(newTokenA)

    // Unknown vault → 404; malformed vaultId / body / path traversal → 400.
    expect(
      (
        await call(h, 'POST', `/bz/v1/admin/vaults/${newVaultId()}/devices`, {
          admin: true,
          body: { deviceId: 'x', platform: 'desktop' },
        })
      ).status,
    ).toBe(404)
    for (const bad of [
      { deviceId: '', platform: 'desktop' },
      { deviceId: 'a|b', platform: 'desktop' },
      { deviceId: 'dev', platform: 'web' },
      { deviceId: 'dev' },
    ]) {
      const res = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
        admin: true,
        body: bad,
      })
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }
    expect(
      (
        await call(h, 'POST', `/bz/v1/admin/vaults/not-a-vault/devices`, {
          admin: true,
          body: { deviceId: 'x', platform: 'desktop' },
        })
      ).status,
    ).toBe(400)
    const traversal = await call(
      h,
      'POST',
      '/bz/v1/admin/vaults/..%2F..%2Fhub/devices',
      { admin: true, body: { deviceId: 'x', platform: 'desktop' } },
    )
    expect(traversal.status).toBe(400)
    expect(await fsp.readdir(path.join(h.dataDir, 'vaults'))).toEqual([vaultId])
    // Admin auth is required.
    const noAuth = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      body: { deviceId: 'x', platform: 'desktop' },
    })
    expect(noAuth.status).toBe(401)
    expect(noAuth.json).toEqual({ ok: false, error: { code: 'unauthorized' } })
  })

  it('revokes idempotently, keeps other devices, and re-register clears revoked + resets cursor', async () => {
    const h = await freshHub()
    const vaultId = newVaultId()
    await createVault(h, { vaultId, deviceId: 'dev-a' })
    const regB = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'dev-b', platform: 'mobile' },
    })
    expect(regB.status).toBe(200)
    const tokenB = regB.json.deviceToken as string

    const revoke = await call(
      h,
      'POST',
      `/bz/v1/admin/vaults/${vaultId}/devices/dev-a/revoke`,
      { admin: true },
    )
    expect(revoke.status).toBe(200)
    expect(revoke.json).toEqual({ ok: true })
    let vault = await readVault(h.dataDir, vaultId)
    let devices = vault.devices as Record<string, Record<string, unknown>>
    expect(typeof devices['dev-a']!.revokedAt).toBe('number')
    expect(devices['dev-b']!.revokedAt).toBeUndefined()

    // Idempotent revoke keeps the original timestamp.
    const firstRevokedAt = devices['dev-a']!.revokedAt
    h.clock.advance(5_000)
    const again = await call(
      h,
      'POST',
      `/bz/v1/admin/vaults/${vaultId}/devices/dev-a/revoke`,
      { admin: true },
    )
    expect(again.status).toBe(200)
    expect(again.json).toEqual({ ok: true })
    vault = await readVault(h.dataDir, vaultId)
    devices = vault.devices as Record<string, Record<string, unknown>>
    expect(devices['dev-a']!.revokedAt).toBe(firstRevokedAt)

    // Unknown device / unknown vault → 404; malformed path params → 400.
    expect(
      (
        await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices/ghost/revoke`, {
          admin: true,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await call(h, 'POST', `/bz/v1/admin/vaults/${newVaultId()}/devices/dev-a/revoke`, {
          admin: true,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices/bad%7Cid/revoke`, {
          admin: true,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices/dev-a/revoke`, {
          token: tokenB,
        })
      ).status,
    ).toBe(401)

    // Re-registering a revoked device restores it with a fresh token, clears revokedAt and resets cursor.
    const rereg = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'dev-a', platform: 'mobile' },
    })
    expect(rereg.status).toBe(200)
    vault = await readVault(h.dataDir, vaultId)
    devices = vault.devices as Record<string, Record<string, unknown>>
    expect(devices['dev-a']!.revokedAt).toBeUndefined()
    expect(devices['dev-a']!.cursor).toBe(0)
    expect(devices['dev-a']!.platform).toBe('mobile')
    expect(devices['dev-a']!.tokenHash).toBe(sha256hex(rereg.json.deviceToken as string))

    const status = await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(status.status).toBe(200)
    const listed = status.json.devices as Array<Record<string, unknown>>
    const a = listed.find((d) => d.deviceId === 'dev-a')!
    expect(a.revoked).toBe(false)
    expect(Object.keys(a).sort()).toEqual(['cursor', 'deviceId', 'lastSeenAt', 'revoked'])
  })

  it('returns the admin status shape with device list, bytes=0 and quota', async () => {
    const h = await freshHub({ defaultQuotaBytes: 9_999 })
    const vaultId = newVaultId()
    await createVault(h, { vaultId, deviceId: 'zeta' })
    h.clock.advance(1000)
    await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'alpha', platform: 'mobile' },
    })
    h.clock.advance(1000)
    const status = await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(status.status).toBe(200)
    expect(status.json).toEqual({
      ok: true,
      seq: 0,
      devices: [
        { deviceId: 'zeta', cursor: 0, lastSeenAt: 1_800_000_000_000, revoked: false },
        { deviceId: 'alpha', cursor: 0, lastSeenAt: 1_800_000_001_000, revoked: false },
      ],
      bytes: 0,
      quota: 9_999,
    })
    expect(status.text).not.toContain(sha256hex('x'))

    expect(
      (await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`)).status,
    ).toBe(401)
    expect(
      (
        await call(h, 'GET', `/bz/v1/admin/vaults/${newVaultId()}/status`, { admin: true })
      ).status,
    ).toBe(404)
    expect(
      (await call(h, 'GET', '/bz/v1/admin/vaults/..%2F..%2Fhub/status', { admin: true })).status,
    ).toBe(400)
  })
})

describe('hub device invites', () => {
  async function vaultWithDevice(h: FreshHub): Promise<{ vaultId: string; token: string }> {
    const vaultId = newVaultId()
    const created = await createVault(h, { vaultId, deviceId: 'dev-a' })
    expect(created.status).toBe(201)
    return { vaultId, token: created.json.deviceToken as string }
  }

  it('creates a single-use invite with the default 600s TTL and stores the short-lived original secret', async () => {
    const h = await freshHub()
    const { vaultId, token } = await vaultWithDevice(h)
    const res = await call(h, 'POST', '/bz/v1/invites', { token, body: {} })
    expect(res.status).toBe(201)
    expect(res.json).toEqual({
      ok: true,
      inviteId: expect.any(String),
      secret: expect.any(String),
      expiresAt: h.clock.ref.t + 600_000,
    })
    const inviteId = res.json.inviteId as string
    const secret = res.json.secret as string
    expect(isHubInviteId(inviteId)).toBe(true)
    expect(isHubInviteSecret(secret)).toBe(true)
    expect(Buffer.from(secret, 'base64url').length).toBe(32)

    const vault = await readVault(h.dataDir, vaultId)
    const invites = vault.invites as Record<string, Record<string, unknown>>
    expect(invites[inviteId]).toMatchObject({
      inviteId,
      secret,
      secretHash: sha256hex(secret),
      createdBy: 'dev-a',
      expiresAt: h.clock.ref.t + 600_000,
      maxUses: 1,
      createdAt: h.clock.ref.t,
    })
    expect(invites[inviteId]!.usedAt).toBeUndefined()
    const vaultText = await fsp.readFile(await vaultFilePathOf(h.dataDir, vaultId), 'utf8')
    expect(vaultText).toContain(secret) // short-lived original is stored for HMAC proof verification
  })

  it('accepts ttlSec 1..3600 and maxUses=1 only; rejects bad bodies with 400', async () => {
    const h = await freshHub()
    const { vaultId, token } = await vaultWithDevice(h)
    const short = await call(h, 'POST', '/bz/v1/invites', {
      token,
      body: { ttlSec: 60, maxUses: 1, future: 'ignored' },
    })
    expect(short.status).toBe(201)
    expect(short.json.expiresAt).toBe(h.clock.ref.t + 60_000)
    const maxTtl = await call(h, 'POST', '/bz/v1/invites', {
      token,
      body: { ttlSec: 3600 },
    })
    expect(maxTtl.status).toBe(201)
    expect(maxTtl.json.expiresAt).toBe(h.clock.ref.t + 3_600_000)
    h.clock.advance(1000)
    const minTtl = await call(h, 'POST', '/bz/v1/invites', { token, body: { ttlSec: 1 } })
    expect(minTtl.status).toBe(201)
    expect(minTtl.json.expiresAt).toBe(h.clock.ref.t + 1000)

    for (const body of [
      { ttlSec: 0 },
      { ttlSec: 3601 },
      { ttlSec: -1 },
      { ttlSec: 1.5 },
      { ttlSec: '600' },
      { ttlSec: null },
      { maxUses: 2 },
      { maxUses: 0 },
      { maxUses: '1' },
    ]) {
      h.clock.advance(60_000) // fresh invite-rate window per bad attempt
      const bad = await call(h, 'POST', '/bz/v1/invites', { token, body })
      expect(bad.status).toBe(400)
      expect(bad.json.error.code).toBe('bad-request')
    }
    const empty = await call(h, 'POST', '/bz/v1/invites', {
      token,
      rawBody: '',
      headers: { 'content-type': 'application/json' },
    })
    expect(empty.status).toBe(400)
    const badJson = await call(h, 'POST', '/bz/v1/invites', {
      token,
      rawBody: '{"ttlSec":',
      headers: { 'content-type': 'application/json' },
    })
    expect(badJson.status).toBe(400)
    expect(badJson.json.error.code).toBe('bad-request')
    const wrongType = await call(h, 'POST', '/bz/v1/invites', {
      token,
      rawBody: '{}',
      headers: { 'content-type': 'text/plain' },
    })
    expect(wrongType.status).toBe(400)
    expect(wrongType.json.error.code).toBe('bad-request')

    // Only the successful invites were persisted.
    const vault = await readVault(h.dataDir, vaultId)
    expect(Object.keys(vault.invites as Record<string, unknown>)).toHaveLength(3)
  })

  it('authenticates by device token (not admin) and rejects unknown/revoked tokens', async () => {
    const h = await freshHub()
    const { vaultId, token } = await vaultWithDevice(h)
    expect((await call(h, 'POST', '/bz/v1/invites', { body: {} })).status).toBe(401)
    expect((await call(h, 'POST', '/bz/v1/invites', { token: 'nope', body: {} })).status).toBe(401)
    const asDevice = await call(h, 'POST', '/bz/v1/invites', { token: ADMIN, body: {} })
    expect(asDevice.status).toBe(401)
    expect(asDevice.json).toEqual({ ok: false, error: { code: 'unauthorized' } })

    await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices/dev-a/revoke`, { admin: true })
    const revoked = await call(h, 'POST', '/bz/v1/invites', { token, body: {} })
    expect(revoked.status).toBe(401)
    expect(revoked.json).toEqual({ ok: false, error: { code: 'device-revoked' } })
    expect(Object.keys((await readVault(h.dataDir, vaultId)).invites as Record<string, unknown>)).toHaveLength(0)

    // Admin re-register restores the device with a new token; the old token stays rejected.
    const rereg = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'dev-a', platform: 'desktop' },
    })
    const newToken = rereg.json.deviceToken as string
    const oldAgain = await call(h, 'POST', '/bz/v1/invites', { token, body: {} })
    expect(oldAgain.status).toBe(401)
    expect(oldAgain.json.error.code).toBe('unauthorized')
    const fresh = await call(h, 'POST', '/bz/v1/invites', { token: newToken, body: {} })
    expect(fresh.status).toBe(201)
  })

  it('limits invite creation to 5 attempts per device per minute (bad bodies count) with 429 + Retry-After', async () => {
    const h = await freshHub()
    const { vaultId, token } = await vaultWithDevice(h)
    for (let i = 0; i < 5; i += 1) {
      const res = await call(h, 'POST', '/bz/v1/invites', { token, body: {} })
      expect(res.status).toBe(201)
    }
    const limited = await call(h, 'POST', '/bz/v1/invites', { token, body: {} })
    expect(limited.status).toBe(429)
    expect(limited.json).toMatchObject({ ok: false, error: { code: 'rate-limited', retryAfterSec: 60 } })
    expect(limited.headers.get('retry-after')).toBe('60')
    expect(limited.text).not.toContain(token)

    // 59 seconds later still limited (1 second left); at 60s the window resets.
    h.clock.advance(59_000)
    const almost = await call(h, 'POST', '/bz/v1/invites', { token, body: {} })
    expect(almost.status).toBe(429)
    expect(almost.json.error.retryAfterSec).toBe(1)
    expect(almost.headers.get('retry-after')).toBe('1')
    h.clock.advance(1_000)
    const nextWindow = await call(h, 'POST', '/bz/v1/invites', { token, body: {} })
    expect(nextWindow.status).toBe(201)

    // A different device has its own bucket.
    const regB = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'dev-b', platform: 'mobile' },
    })
    const tokenB = regB.json.deviceToken as string
    const byB = await call(h, 'POST', '/bz/v1/invites', { token: tokenB, body: {} })
    expect(byB.status).toBe(201)

    // Failed (400) attempts also count: 5 bad bodies then a valid one → 429.
    const regC = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'dev-c', platform: 'desktop' },
    })
    const tokenC = regC.json.deviceToken as string
    for (let i = 0; i < 5; i += 1) {
      const bad = await call(h, 'POST', '/bz/v1/invites', { token: tokenC, body: { ttlSec: 0 } })
      expect(bad.status).toBe(400)
    }
    const limitedC = await call(h, 'POST', '/bz/v1/invites', { token: tokenC, body: {} })
    expect(limitedC.status).toBe(429)
    expect(limitedC.json.error.code).toBe('rate-limited')
  })
})

describe('hub enrollment with invite proof', () => {
  async function setup(h: FreshHub): Promise<{ vaultId: string; ownerToken: string }> {
    const vaultId = newVaultId()
    const created = await createVault(h, { vaultId, deviceId: 'owner' })
    expect(created.status).toBe(201)
    return { vaultId, ownerToken: created.json.deviceToken as string }
  }

  it('enrolls a new device with the H0 proof (and an independent Node HMAC control), consumes the invite and erases its secret', async () => {
    const h = await freshHub()
    const { vaultId, ownerToken } = await setup(h)
    const inv = await createInviteFor(h, ownerToken, { ttlSec: 120 })

    const proof = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'phone-1')
    const res = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'phone-1', platform: 'mobile', proof },
    })
    expect(res.status).toBe(201)
    expect(res.json).toEqual({
      ok: true,
      deviceId: 'phone-1',
      token: expect.any(String),
    })
    const token = res.json.token as string
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(token).not.toBe(ownerToken)

    // The newly enrolled device can authenticate on a device route.
    const inviteByNew = await call(h, 'POST', '/bz/v1/invites', { token, body: {} })
    expect(inviteByNew.status).toBe(201)

    let vault = await readVault(h.dataDir, vaultId)
    let invites = vault.invites as Record<string, Record<string, unknown>>
    expect(invites[inv.inviteId]!.usedAt).toBe(h.clock.ref.t)
    expect(invites[inv.inviteId]!.usedBy).toBe('phone-1')
    expect(invites[inv.inviteId]!.secret).toBeUndefined()
    expect(invites[inv.inviteId]!.secretHash).toBe(sha256hex(inv.secret))
    const vaultText = await fsp.readFile(await vaultFilePathOf(h.dataDir, vaultId), 'utf8')
    expect(vaultText).not.toContain(inv.secret)
    const devices = vault.devices as Record<string, Record<string, unknown>>
    expect(devices['phone-1']).toMatchObject({
      deviceId: 'phone-1',
      platform: 'mobile',
      cursor: 0,
      tokenHash: sha256hex(token),
      lastSeenAt: h.clock.ref.t,
    })

    // Independent control: compute the proof with node:crypto instead of the H0 helper.
    const inv2 = await createInviteFor(h, ownerToken, { ttlSec: 30 })
    const nodeProof = enrollProofWithNode(inv2.secret, vaultId, inv2.inviteId, 'tablet-2')
    const res2 = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv2.inviteId, deviceId: 'tablet-2', platform: 'desktop', proof: nodeProof },
    })
    expect(res2.status).toBe(201)
    vault = await readVault(h.dataDir, vaultId)
    invites = vault.invites as Record<string, Record<string, unknown>>
    expect(invites[inv2.inviteId]!.usedBy).toBe('tablet-2')

    const status = await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect((status.json.devices as Array<{ deviceId: string }>).map((d) => d.deviceId)).toEqual(
      expect.arrayContaining(['owner', 'phone-1', 'tablet-2']),
    )
  })

  it('rejects wrong/malformed proofs with 403 invite-invalid without consuming the invite or leaking the expected proof', async () => {
    const h = await freshHub()
    const { vaultId, ownerToken } = await setup(h)
    const inv = await createInviteFor(h, ownerToken)
    const good = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'dev-b')

    const wrongForOtherDevice = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'dev-c')
    for (const proof of [wrongForOtherDevice, 'A'.repeat(43), 'not-a-proof', `${good.slice(0, -1)}${good.endsWith('A') ? 'B' : 'A'}`]) {
      const res = await call(h, 'POST', '/bz/v1/enroll', {
        body: { vaultId, inviteId: inv.inviteId, deviceId: 'dev-b', platform: 'mobile', proof },
      })
      expect(res.status).toBe(403)
      expect(res.json).toEqual({ ok: false, error: { code: 'invite-invalid' } })
      expect(res.text).not.toContain(good)
      expect(res.text).not.toContain(inv.secret)
    }
    let vault = await readVault(h.dataDir, vaultId)
    let invites = vault.invites as Record<string, Record<string, unknown>>
    expect(invites[inv.inviteId]!.usedAt).toBeUndefined()
    expect(invites[inv.inviteId]!.secret).toBe(inv.secret)

    // A missing/non-string proof is a bad request, not an invite failure.
    for (const proof of [undefined, 123, null]) {
      const res = await call(h, 'POST', '/bz/v1/enroll', {
        body: { vaultId, inviteId: inv.inviteId, deviceId: 'dev-b', platform: 'mobile', proof },
      })
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }

    const ok = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'dev-b', platform: 'mobile', proof: good },
    })
    expect(ok.status).toBe(201)
    vault = await readVault(h.dataDir, vaultId)
    invites = vault.invites as Record<string, Record<string, unknown>>
    expect(invites[inv.inviteId]!.usedAt).toBe(h.clock.ref.t)
  })

  it('returns invite-invalid for unknown vault/invite or a wrong vault, and 400 for malformed fields', async () => {
    const h = await freshHub()
    const { vaultId, ownerToken } = await setup(h)
    const inv = await createInviteFor(h, ownerToken)
    const proof = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'dev-b')
    const otherVault = newVaultId()

    const cases = [
      { vaultId: otherVault, inviteId: inv.inviteId, deviceId: 'dev-b', platform: 'mobile', proof },
      { vaultId, inviteId: 'B'.repeat(22), deviceId: 'dev-b', platform: 'mobile', proof },
      { vaultId: anotherVaultId(h), inviteId: inv.inviteId, deviceId: 'dev-b', platform: 'mobile', proof },
    ]
    for (const body of cases) {
      const res = await call(h, 'POST', '/bz/v1/enroll', { body })
      expect(res.status).toBe(403)
      expect(res.json).toEqual({ ok: false, error: { code: 'invite-invalid' } })
    }

    for (const body of [
      { vaultId: 'not-a-vault', inviteId: inv.inviteId, deviceId: 'dev-b', platform: 'mobile', proof },
      { vaultId, inviteId: 'bad id', deviceId: 'dev-b', platform: 'mobile', proof },
      { vaultId, inviteId: inv.inviteId, deviceId: 'bad id', platform: 'mobile', proof },
      { vaultId, inviteId: inv.inviteId, deviceId: 'dev-b', platform: 'web', proof },
      { vaultId, inviteId: inv.inviteId, deviceId: 'dev-b', proof },
      { vaultId, inviteId: inv.inviteId, platform: 'mobile', proof },
    ]) {
      const res = await call(h, 'POST', '/bz/v1/enroll', { body })
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }
    // The valid invite is still unused and redeemable.
    const ok = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'dev-b', platform: 'mobile', proof },
    })
    expect(ok.status).toBe(201)
  })

  it('rejects expired and used invites, erasing the expired secret in the process', async () => {
    const h = await freshHub()
    const { vaultId, ownerToken } = await setup(h)
    const exp = await createInviteFor(h, ownerToken, { ttlSec: 1 })
    h.clock.advance(1_000) // now === expiresAt → expired
    const proof = await hubEnrollProof(exp.secret, vaultId, exp.inviteId, 'late-1')
    const expired = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: exp.inviteId, deviceId: 'late-1', platform: 'mobile', proof },
    })
    expect(expired.status).toBe(403)
    expect(expired.json).toEqual({ ok: false, error: { code: 'invite-expired' } })
    const vaultAfter = await readVault(h.dataDir, vaultId)
    const invitesAfter = vaultAfter.invites as Record<string, Record<string, unknown>>
    expect(invitesAfter[exp.inviteId]!.secret).toBeUndefined()
    expect(invitesAfter[exp.inviteId]!.usedAt).toBeUndefined()
    expect((vaultAfter.devices as Record<string, unknown>)['late-1']).toBeUndefined()

    // Used invite → invite-used even for a different device.
    const usedInv = await createInviteFor(h, ownerToken)
    const p1 = await hubEnrollProof(usedInv.secret, vaultId, usedInv.inviteId, 'first-1')
    expect(
      (
        await call(h, 'POST', '/bz/v1/enroll', {
          body: { vaultId, inviteId: usedInv.inviteId, deviceId: 'first-1', platform: 'mobile', proof: p1 },
        })
      ).status,
    ).toBe(201)
    const p2 = await hubEnrollProof(usedInv.secret, vaultId, usedInv.inviteId, 'second-2')
    const used = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: usedInv.inviteId, deviceId: 'second-2', platform: 'mobile', proof: p2 },
    })
    expect(used.status).toBe(403)
    expect(used.json).toEqual({ ok: false, error: { code: 'invite-used' } })
  })

  it('returns 409 device-exists (including revoked devices) after a valid proof and leaves the invite usable', async () => {
    const h = await freshHub()
    const { vaultId, ownerToken } = await setup(h)
    const inv = await createInviteFor(h, ownerToken)
    const proofExisting = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'owner')
    const exists = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'owner', platform: 'desktop', proof: proofExisting },
    })
    expect(exists.status).toBe(409)
    expect(exists.json).toEqual({ ok: false, error: { code: 'device-exists' } })
    let vault = await readVault(h.dataDir, vaultId)
    let invites = vault.invites as Record<string, Record<string, unknown>>
    expect(invites[inv.inviteId]!.usedAt).toBeUndefined()
    expect(invites[inv.inviteId]!.secret).toBe(inv.secret)

    // Wrong proof + existing device → invite-invalid (does not reveal device existence without the proof).
    const wrong = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'someone-else')
    const wrongRes = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'owner', platform: 'desktop', proof: wrong },
    })
    expect(wrongRes.status).toBe(403)
    expect(wrongRes.json.error.code).toBe('invite-invalid')

    // A different device can still use the same invite.
    const proofNew = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'new-1')
    const ok = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'new-1', platform: 'mobile', proof: proofNew },
    })
    expect(ok.status).toBe(201)

    // A revoked device is still an existing device → device-exists.
    await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices/new-1/revoke`, { admin: true })
    const inv2 = await createInviteFor(h, ownerToken)
    const proofRevoked = await hubEnrollProof(inv2.secret, vaultId, inv2.inviteId, 'new-1')
    const revokedExists = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv2.inviteId, deviceId: 'new-1', platform: 'mobile', proof: proofRevoked },
    })
    expect(revokedExists.status).toBe(409)
    expect(revokedExists.json.error.code).toBe('device-exists')
  })

  it('concurrent redemptions of one invite yield exactly one 201 and the other(s) invite-used', async () => {
    const h = await freshHub()
    const { vaultId, ownerToken } = await setup(h)
    const inv = await createInviteFor(h, ownerToken)
    const proofs = await Promise.all(
      ['race-1', 'race-2', 'race-3'].map((id) => hubEnrollProof(inv.secret, vaultId, inv.inviteId, id)),
    )
    const results = await Promise.all(
      ['race-1', 'race-2', 'race-3'].map((id, i) =>
        call(h, 'POST', '/bz/v1/enroll', {
          body: { vaultId, inviteId: inv.inviteId, deviceId: id, platform: 'mobile', proof: proofs[i] },
        }),
      ),
    )
    expect(results.map((r) => r.status).sort()).toEqual([201, 403, 403])
    for (const loser of results.filter((r) => r.status !== 201)) {
      expect(loser.json).toEqual({ ok: false, error: { code: 'invite-used' } })
    }
    const vault = await readVault(h.dataDir, vaultId)
    const winnerIndex = results.findIndex((r) => r.status === 201)
    const winnerId = ['race-1', 'race-2', 'race-3'][winnerIndex]!
    const devices = vault.devices as Record<string, unknown>
    expect(Object.keys(devices).sort()).toEqual(['owner', winnerId].sort())
    expect((vault.invites as Record<string, Record<string, unknown>>)[inv.inviteId]!.usedBy).toBe(winnerId)
  })
})

/** A syntactically valid vaultId that this hub does not know. */
function anotherVaultId(_h: RunningHub): string {
  return newVaultId()
}

describe('hub enrollment rate limiting', () => {
  it('limits 10 enroll attempts per IP per minute; bad proofs count and 429 precedes body parsing', async () => {
    const h = await freshHub()
    const vaultId = newVaultId()
    const created = await createVault(h, { vaultId, deviceId: 'owner' })
    const ownerToken = created.json.deviceToken as string
    const inv = await createInviteFor(h, ownerToken)
    const good = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'new-1')
    const bad = `${good.slice(0, -1)}${good.endsWith('A') ? 'B' : 'A'}`
    for (let i = 0; i < 10; i += 1) {
      const res = await call(h, 'POST', '/bz/v1/enroll', {
        body: { vaultId, inviteId: inv.inviteId, deviceId: 'new-1', platform: 'mobile', proof: bad },
      })
      expect(res.status).toBe(403)
      expect(res.json.error.code).toBe('invite-invalid')
    }
    const limited = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'new-1', platform: 'mobile', proof: good },
    })
    expect(limited.status).toBe(429)
    expect(limited.json.ok).toBe(false)
    expect(limited.json.error.code).toBe('rate-limited')
    expect(limited.json.error.retryAfterSec).toBe(60)
    expect(limited.headers.get('retry-after')).toBe('60')

    // Rate limit is checked before the body is parsed: malformed JSON also gets 429.
    const malformed = await call(h, 'POST', '/bz/v1/enroll', {
      rawBody: '{bad',
      headers: { 'content-type': 'application/json' },
    })
    expect(malformed.status).toBe(429)
    expect(malformed.json.error.code).toBe('rate-limited')

    h.clock.advance(59_000)
    const almost = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'new-1', platform: 'mobile', proof: good },
    })
    expect(almost.status).toBe(429)
    expect(almost.json.error.retryAfterSec).toBe(1)
    h.clock.advance(1_000)
    const ok = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'new-1', platform: 'mobile', proof: good },
    })
    expect(ok.status).toBe(201)
  })

  async function enrollAttempt(
    h: RunningHub,
    headers: Record<string, string> = {},
  ): Promise<HttpResult> {
    return call(h, 'POST', '/bz/v1/enroll', {
      headers,
      body: {
        vaultId: newVaultId(),
        inviteId: 'B'.repeat(22),
        deviceId: 'nobody',
        platform: 'desktop',
        proof: 'A'.repeat(43),
      },
    })
  }

  it('ignores X-Forwarded-For unless trustProxy is enabled', async () => {
    const h = await freshHub()
    for (let i = 0; i < 10; i += 1) {
      const res = await enrollAttempt(h, { 'x-forwarded-for': '1.2.3.4' })
      expect(res.status).toBe(403)
    }
    const sameSocketDifferentHeader = await enrollAttempt(h, { 'x-forwarded-for': '5.6.7.8' })
    expect(sameSocketDifferentHeader.status).toBe(429)
    expect(sameSocketDifferentHeader.json.error.code).toBe('rate-limited')
  })

  it('uses the first X-Forwarded-For hop per client when trustProxy is enabled', async () => {
    const h = await freshHub({ trustProxy: true })
    for (let i = 0; i < 10; i += 1) {
      const res = await enrollAttempt(h, { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' })
      expect(res.status).toBe(403)
    }
    const sameClient = await enrollAttempt(h, { 'x-forwarded-for': '1.2.3.4' })
    expect(sameClient.status).toBe(429)
    const otherClient = await enrollAttempt(h, { 'x-forwarded-for': '5.6.7.8, 10.0.0.2' })
    expect(otherClient.status).toBe(403)
    expect(otherClient.json.error.code).toBe('invite-invalid')
  })
})

describe('hub routing, body limits and error hygiene', () => {
  it('returns JSON 404 for unknown routes and 405 for known paths with the wrong method, without CORS wildcard', async () => {
    const h = await freshHub()
    for (const [method, pathname] of [
      ['GET', '/bz/v1/nope'],
      ['GET', '/'],
      ['GET', '/bz/v1/admin/vaults/'],
      ['POST', '/bz/v1/healthz/extra'],
    ] as const) {
      const res = await call(h, method, pathname)
      expect(res.status).toBe(404)
      expect(res.json).toEqual({ ok: false, error: { code: 'not-found', message: 'route not found' } })
      expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      expect(res.text).not.toMatch(/at [A-Za-z]+\.|Error:/)
    }
    for (const [method, pathname] of [
      ['DELETE', '/bz/v1/healthz'],
      ['GET', '/bz/v1/invites'],
      ['OPTIONS', '/bz/v1/enroll'],
      ['PUT', '/bz/v1/admin/vaults/AAECAwQFBgcICQoLDA0ODw/status'],
    ] as const) {
      const res = await call(h, method, pathname)
      expect(res.status).toBe(405)
      expect(res.json.error.code).toBe('method-not-allowed')
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }
    const ok = await call(h, 'GET', '/bz/v1/healthz')
    expect(ok.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('enforces the 256 KiB default JSON body limit and a configured smaller limit with 413 too-large', async () => {
    const h = await freshHub()
    const big = await call(h, 'POST', '/bz/v1/enroll', {
      body: {
        vaultId: newVaultId(),
        inviteId: 'B'.repeat(22),
        deviceId: 'x',
        platform: 'desktop',
        proof: 'A'.repeat(43),
        pad: 'x'.repeat(300 * 1024),
      },
    })
    expect(big.status).toBe(413)
    expect(big.json).toEqual({ ok: false, error: { code: 'too-large', message: 'request body is too large' } })
    expect(big.headers.get('access-control-allow-origin')).toBeNull()

    const small = await freshHub({ maxBodyBytes: 512 })
    const tooBig = await call(small, 'POST', '/bz/v1/enroll', {
      body: {
        vaultId: newVaultId(),
        inviteId: 'B'.repeat(22),
        deviceId: 'x',
        platform: 'desktop',
        proof: 'A'.repeat(43),
        pad: 'x'.repeat(600),
      },
    })
    expect(tooBig.status).toBe(413)
    expect(tooBig.json.error.code).toBe('too-large')

    // A body under the configured limit still reaches normal validation (needs content-type json).
    const under = await call(small, 'POST', '/bz/v1/enroll', {
      body: { vaultId: newVaultId(), pad: 'x' },
    })
    expect(under.status).toBe(400)
    expect(under.json.error.code).toBe('bad-request')
  })
})

describe('hub log hygiene', () => {
  it('logs only structured route templates/prefixes and never tokens, invite secrets, proofs or bodies', async () => {
    const h = await freshHub()
    const wrongAdmin = 'wrong-admin-token-should-never-be-logged'
    const querySecret = 'query-secret-should-never-be-logged'
    await call(h, 'GET', `/bz/v1/healthz?token=${querySecret}`)
    await call(h, 'POST', '/bz/v1/admin/vaults', {
      token: wrongAdmin,
      body: { vaultId: newVaultId(), device: { deviceId: 'dev-z', platform: 'desktop' } },
    })
    const vaultId = newVaultId()
    const created = await createVault(h, { vaultId, deviceId: 'owner' })
    const ownerToken = created.json.deviceToken as string
    const inv = await createInviteFor(h, ownerToken)
    const regOther = await call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'tablet-7', platform: 'mobile' },
    })
    expect(regOther.status).toBe(200)
    const badProof = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'someone-else')
    const badEnroll = await call(h, 'POST', '/bz/v1/enroll', {
      body: {
        vaultId,
        inviteId: inv.inviteId,
        deviceId: 'intruder',
        platform: 'mobile',
        proof: badProof,
      },
    })
    expect(badEnroll.status).toBe(403)
    const goodProof = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'phone-9')
    const enrolled = await call(h, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: inv.inviteId, deviceId: 'phone-9', platform: 'mobile', proof: goodProof },
    })
    expect(enrolled.status).toBe(201)
    const phoneToken = enrolled.json.token as string
    expect((await call(h, 'POST', '/bz/v1/invites', { token: phoneToken, body: {} })).status).toBe(201)
    await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    await call(h, 'GET', '/bz/v1/no-such-route')
    await call(h, 'DELETE', '/bz/v1/healthz')

    expect(h.logs.length).toBeGreaterThan(0)
    const allowed = new Set([
      'at', 'level', 'method', 'route', 'status', 'ms', 'remote', 'vaultId', 'deviceId',
    ])
    for (const entry of h.logs) {
      for (const key of Object.keys(entry)) expect(allowed.has(key)).toBe(true)
      expect(entry.route).not.toContain('?')
      expect(entry.route).not.toContain(vaultId)
      if (entry.vaultId !== undefined) expect(entry.vaultId.length).toBeLessThanOrEqual(8)
      if (entry.deviceId !== undefined) expect(entry.deviceId.length).toBeLessThanOrEqual(8)
    }
    expect(h.logs.some((e) => e.route === 'POST /bz/v1/admin/vaults/:id/devices' && e.status === 200)).toBe(true)
    expect(h.logs.some((e) => e.status === 403)).toBe(true)
    expect(h.logs.some((e) => e.route === 'GET /bz/v1/healthz' && e.status === 200)).toBe(true)

    const serialized = JSON.stringify(h.logs)
    for (const secret of [ADMIN, ownerToken, phoneToken, inv.secret, badProof, goodProof, wrongAdmin, querySecret]) {
      expect(serialized).not.toContain(secret)
    }
    expect(serialized).not.toContain('Bearer')
    expect(serialized).not.toContain('authorization')
    expect(serialized).not.toContain('notes/a.md')
  })
})

describe('hub restart persistence and secret cleanup', () => {
  it('keeps vaults/devices/invites/revocations across restart and allows unused invites to be redeemed', async () => {
    const dataDir = await tempDataDir()
    const clock = makeClock()
    const first = await startAt(dataDir, clock)
    const vaultId = newVaultId()
    const created = await createVault(first, { vaultId, deviceId: 'owner' })
    const ownerToken = created.json.deviceToken as string
    const regB = await call(first, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'phone-b', platform: 'mobile' },
    })
    const tokenB = regB.json.deviceToken as string
    await call(first, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices/phone-b/revoke`, { admin: true })

    const unusedInvite = await createInviteFor(first, ownerToken, { ttlSec: 300 })
    const usedInvite = await createInviteFor(first, ownerToken)
    const proofC = await hubEnrollProof(usedInvite.secret, vaultId, usedInvite.inviteId, 'tablet-c')
    const enrolledC = await call(first, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: usedInvite.inviteId, deviceId: 'tablet-c', platform: 'desktop', proof: proofC },
    })
    expect(enrolledC.status).toBe(201)
    const tokenC = enrolledC.json.token as string
    const expiredInvite = await createInviteFor(first, ownerToken, { ttlSec: 1 })
    clock.advance(1000)
    // Any vault operation cleans expired secrets; use the status endpoint to persist the cleanup.
    expect((await call(first, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })).status).toBe(200)
    await first.hub.close()

    const second = await startAt(dataDir, clock)
    const status = await call(second, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(status.status).toBe(200)
    expect(status.json.seq).toBe(0)
    expect(status.json.bytes).toBe(0)
    const devices = status.json.devices as Array<{ deviceId: string; revoked: boolean; lastSeenAt: number }>
    expect(devices.map((d) => d.deviceId).sort()).toEqual(['owner', 'phone-b', 'tablet-c'])
    expect(devices.find((d) => d.deviceId === 'phone-b')!.revoked).toBe(true)
    expect(devices.find((d) => d.deviceId === 'tablet-c')!.revoked).toBe(false)

    // Existing admin + device tokens still work; the revoked device stays revoked; old token after re-register is dead.
    const newInviteAfterRestart = await call(second, 'POST', '/bz/v1/invites', { token: ownerToken, body: {} })
    expect(newInviteAfterRestart.status).toBe(201)
    const revokedAfterRestart = await call(second, 'POST', '/bz/v1/invites', { token: tokenB, body: {} })
    expect(revokedAfterRestart.status).toBe(401)
    expect(revokedAfterRestart.json.error.code).toBe('device-revoked')
    expect((await call(second, 'POST', '/bz/v1/invites', { token: tokenC, body: {} })).status).toBe(201)
    const rereg = await call(second, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
      admin: true,
      body: { deviceId: 'phone-b', platform: 'mobile' },
    })
    expect(rereg.status).toBe(200)
    expect((await call(second, 'POST', '/bz/v1/invites', { token: tokenB, body: {} })).status).toBe(401)
    expect(
      (await call(second, 'POST', '/bz/v1/invites', { token: rereg.json.deviceToken as string, body: {} })).status,
    ).toBe(201)

    // Invite states survive: unused still redeemable, used → invite-used, expired → invite-expired.
    const proofD = await hubEnrollProof(unusedInvite.secret, vaultId, unusedInvite.inviteId, 'laptop-d')
    const redeem = await call(second, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: unusedInvite.inviteId, deviceId: 'laptop-d', platform: 'desktop', proof: proofD },
    })
    expect(redeem.status).toBe(201)
    const proofAgain = await hubEnrollProof(usedInvite.secret, vaultId, usedInvite.inviteId, 'extra-e')
    const usedAgain = await call(second, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: usedInvite.inviteId, deviceId: 'extra-e', platform: 'desktop', proof: proofAgain },
    })
    expect(usedAgain.status).toBe(403)
    expect(usedAgain.json.error.code).toBe('invite-used')
    const proofExpired = await hubEnrollProof(expiredInvite.secret, vaultId, expiredInvite.inviteId, 'late-f')
    const expiredAgain = await call(second, 'POST', '/bz/v1/enroll', {
      body: { vaultId, inviteId: expiredInvite.inviteId, deviceId: 'late-f', platform: 'desktop', proof: proofExpired },
    })
    expect(expiredAgain.status).toBe(403)
    expect(expiredAgain.json.error.code).toBe('invite-expired')

    // The expired invite's original secret was erased on disk before the restart.
    const vault = await readVault(dataDir, vaultId)
    const invites = vault.invites as Record<string, Record<string, unknown>>
    expect(invites[expiredInvite.inviteId]!.secret).toBeUndefined()
    expect(invites[unusedInvite.inviteId]!.secret).toBeUndefined() // now used & erased too
    expect(invites[usedInvite.inviteId]!.secret).toBeUndefined()
    await second.hub.close()
  })

  it('sweeps expired invite secrets on status operations and via the periodic timer', async () => {
    const h = await freshHub()
    const vaultId = newVaultId()
    const created = await createVault(h, { vaultId, deviceId: 'owner' })
    const ownerToken = created.json.deviceToken as string
    const inv = await createInviteFor(h, ownerToken, { ttlSec: 1 })
    h.clock.advance(1_000)
    const status = await call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(status.status).toBe(200)
    const vault = await readVault(h.dataDir, vaultId)
    const invites = vault.invites as Record<string, Record<string, unknown>>
    expect(invites[inv.inviteId]!.secret).toBeUndefined()
    expect(invites[inv.inviteId]).toBeDefined()

    // Periodic sweep: separate hub with a short interval and a polled assertion.
    const timed = await freshHub({ sweepIntervalMs: 25 })
    const vaultId2 = newVaultId()
    const created2 = await createVault(timed, { vaultId: vaultId2, deviceId: 'owner' })
    const inv2 = await createInviteFor(timed, created2.json.deviceToken as string, { ttlSec: 1 })
    timed.clock.advance(2_000)
    // Generous upper bound: under a loaded full-suite run the 25ms interval may be delayed.
    const deadline = Date.now() + 10_000
    let swept = false
    while (Date.now() < deadline) {
      const data = await readVault(timed.dataDir, vaultId2)
      const record = (data.invites as Record<string, Record<string, unknown>>)[inv2.inviteId]
      if (record && record.secret === undefined) {
        swept = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(swept).toBe(true)
  })
})
