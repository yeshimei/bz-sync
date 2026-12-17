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
