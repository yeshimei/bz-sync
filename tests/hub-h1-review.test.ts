import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  FixedWindowRateLimiter,
  generateToken,
  isValidAdminToken,
  isValidDeviceId,
} from '../hub/src/auth'
import { runCli } from '../hub/src/cli'
import { HubStore } from '../hub/src/store'
import {
  startHubServer,
  type HubLoggerEntry,
  type HubServer,
  type HubServerOptions,
} from '../hub/src/server'

const ADMIN = 'H1-review-admin-token-0123456789-abcdef'
const running: Array<{ close: () => Promise<void> }> = []
const dirs: string[] = []

afterEach(async () => {
  for (const item of running.splice(0)) await item.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-h1-review-'))
  dirs.push(dir)
  return dir
}

interface HubHandle {
  hub: HubServer
  baseUrl: string
  dataDir: string
  logs: HubLoggerEntry[]
}

async function startHub(
  extra: Partial<HubServerOptions> = {},
  dataDir?: string,
): Promise<HubHandle> {
  const dir = dataDir ?? (await tempDir())
  const logs: HubLoggerEntry[] = []
  const hub = await startHubServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    logger: (entry) => logs.push(entry),
    sweepIntervalMs: 0,
    ...extra,
  })
  running.push(hub)
  return { hub, baseUrl: hub.baseUrl, dataDir: dir, logs }
}

async function call(
  h: HubHandle | string,
  method: string,
  pathname: string,
  opts: { admin?: boolean; token?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const base = typeof h === 'string' ? h : h.baseUrl
  const headers: Record<string, string> = {}
  if (opts.admin) headers.authorization = `Bearer ${ADMIN}`
  else if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`
  let body: string | undefined
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body)
    headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${base}${pathname}`, { method, headers, body })
  const text = await res.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, json }
}

async function createVault(
  h: HubHandle,
  deviceId = 'owner',
): Promise<{ vaultId: string; token: string }> {
  const vaultId = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url')
  const res = await call(h, 'POST', '/bz/v1/admin/vaults', {
    admin: true,
    body: { vaultId, device: { deviceId, platform: 'desktop' } },
  })
  expect(res.status).toBe(201)
  return { vaultId, token: res.json.deviceToken as string }
}

async function register(
  h: HubHandle,
  vaultId: string,
  deviceId: unknown,
): Promise<{ status: number; json: any }> {
  return call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
    admin: true,
    body: { deviceId, platform: 'desktop' },
  })
}

async function revoke(h: HubHandle, vaultId: string, deviceId: string) {
  return call(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices/${deviceId}/revoke`, { admin: true })
}

async function status(h: HubHandle, vaultId: string) {
  return call(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
}

async function invite(h: HubHandle, token: string) {
  return call(h, 'POST', '/bz/v1/invites', { token, body: { ttlSec: 60 } })
}

describe('H1 review M-1/M-3: CLI periodic sweep and bounded rate limiters', () => {
  it('runCli enables the real periodic invite-secret sweep (short interval override, no HTTP request after invite)', async () => {
    const dir = await tempDir()
    const out: string[] = []
    const err: string[] = []
    const result = await runCli(
      ['serve', '--data', dir, '--port', '0', '--host', '127.0.0.1'],
      { BZ_HUB_ADMIN_TOKEN: ADMIN },
      { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
      { sweepIntervalMs: 20 },
    )
    expect(result.code, err.join('')).toBe(0)
    const hub = result.server!
    running.push(hub)
    const h: HubHandle = { hub, baseUrl: hub.baseUrl, dataDir: dir, logs: [] }
    const { vaultId, token } = await createVault(h)
    const inv = await call(h, 'POST', '/bz/v1/invites', { token, body: { ttlSec: 1 } })
    expect(inv.status).toBe(201)
    const inviteId = inv.json.inviteId as string
    const vaultFile = path.join(dir, 'vaults', vaultId, 'vault.json')
    const hasSecret = async (): Promise<boolean> => {
      const vault = JSON.parse(await fsp.readFile(vaultFile, 'utf8')) as {
        invites?: Record<string, { secret?: string }>
      }
      return typeof vault.invites?.[inviteId]?.secret === 'string'
    }
    expect(await hasSecret()).toBe(true)
    // Poll the file directly — no HTTP call after invite creation, so only the CLI-enabled timer can remove secret.
    const deadline = Date.now() + 3500
    let stillPresent = true
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40))
      stillPresent = await hasSecret()
      if (!stillPresent) break
    }
    expect(stillPresent).toBe(false)
    expect(out.join('')).toContain('listening on')
    expect(err.join('')).toBe('')
  }, 10_000)

  it('prunes expired buckets, keeps active ones, and enforces a bucket cap', () => {
    const limiter = new FixedWindowRateLimiter(2, 1_000, 2)
    expect(limiter.consume('old', 0).allowed).toBe(true)
    expect(limiter.consume('live', 900).allowed).toBe(true)
    expect(limiter.size).toBe(2)
    expect(limiter.prune(500)).toBe(0)
    expect(limiter.size).toBe(2)
    // At 1000 the old bucket is expired; the live bucket (windowStart 900) must stay.
    expect(limiter.prune(1_000)).toBe(1)
    expect(limiter.size).toBe(1)
    expect(limiter.consume('live', 1_001).allowed).toBe(true)
    expect(limiter.consume('live', 1_002).allowed).toBe(false)
    // Cap: adding new keys at the cap evicts the oldest bucket and never grows past maxBuckets.
    expect(limiter.consume('new-a', 1_001).allowed).toBe(true)
    expect(limiter.consume('new-b', 1_002).allowed).toBe(true)
    expect(limiter.size).toBe(2)
    expect(limiter.prune(5_000)).toBe(2)
    expect(limiter.size).toBe(0)
    expect(() => new FixedWindowRateLimiter(1, 1_000, 0)).toThrow('bad-rate-buckets')
  })
})

describe('H1 review M-4/L-1: deferred hub.json write and Bearer-compatible admin token', () => {
  async function exists(target: string): Promise<boolean> {
    try {
      await fsp.stat(target)
      return true
    } catch {
      return false
    }
  }

  it('does not persist a generated admin token when vault validation fails; restart prints a usable token', async () => {
    const dir = await tempDir()
    const badVaultId = 'A'.repeat(22)
    await fsp.mkdir(path.join(dir, 'vaults', badVaultId), { recursive: true })
    await fsp.writeFile(path.join(dir, 'vaults', badVaultId, 'vault.json'), '{broken', 'utf8')

    const out1: string[] = []
    const err1: string[] = []
    const first = await runCli(
      ['serve', '--data', dir, '--port', '0', '--host', '127.0.0.1'],
      {},
      { stdout: (t) => out1.push(t), stderr: (t) => err1.push(t) },
      { sweepIntervalMs: 0 },
    )
    expect(first.code).toBe(1)
    expect(first.server).toBeUndefined()
    expect(out1.join('')).not.toContain('Admin token')
    expect(await exists(path.join(dir, 'hub.json'))).toBe(false)

    await fsp.rm(path.join(dir, 'vaults', badVaultId), { recursive: true, force: true })
    const out2: string[] = []
    const err2: string[] = []
    const second = await runCli(
      ['serve', '--data', dir, '--port', '0', '--host', '127.0.0.1'],
      {},
      { stdout: (t) => out2.push(t), stderr: (t) => err2.push(t) },
      { sweepIntervalMs: 0 },
    )
    expect(second.code, err2.join('')).toBe(0)
    running.push(second.server!)
    const match = /Admin token \(shown once, save it now\): (\S+)/.exec(out2.join(''))
    expect(match).not.toBeNull()
    const token = match![1]!
    expect(isValidAdminToken(token)).toBe(true)
    expect(await exists(path.join(dir, 'hub.json'))).toBe(true)

    const vaultId = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url')
    const res = await fetch(`${second.server!.baseUrl}/bz/v1/admin/vaults`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ vaultId, device: { deviceId: 'owner', platform: 'desktop' } }),
    })
    expect(res.status).toBe(201)
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true)
  })

  it('rejects admin tokens containing whitespace/control characters and accepts Bearer-safe tokens', async () => {
    expect(isValidAdminToken('a'.repeat(32))).toBe(true)
    expect(isValidAdminToken(generateToken())).toBe(true)
    expect(isValidAdminToken('a'.repeat(31))).toBe(false)
    expect(isValidAdminToken('A'.repeat(20) + ' ' + 'B'.repeat(20))).toBe(false)
    expect(isValidAdminToken('a'.repeat(32) + '\t')).toBe(false)
    expect(isValidAdminToken('a'.repeat(32) + '\n')).toBe(false)
    expect(isValidAdminToken('a'.repeat(32) + '\x7f')).toBe(false)
    expect(isValidAdminToken('Visible-Token_1234567890.~!@#-' + 'x'.repeat(4))).toBe(true)

    const spaced = 'A'.repeat(20) + ' ' + 'B'.repeat(20)
    const dir = await tempDir()
    const out: string[] = []
    const err: string[] = []
    const res = await runCli(
      ['serve', '--data', dir, '--port', '0'],
      { BZ_HUB_ADMIN_TOKEN: spaced },
      { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
      { sweepIntervalMs: 0 },
    )
    expect(res.code).toBe(1)
    expect(res.server).toBeUndefined()
    expect(err.join('')).toMatch(/admin token/i)
    await expect(HubStore.open({ dataDir: await tempDir(), adminToken: spaced })).rejects.toThrow(
      /admin token/i,
    )
  })
})

describe('H1 review M-2: prototype-polluting ids and own-property safety', () => {
  it('rejects reserved object names and dot segments in isValidDeviceId', () => {
    for (const bad of [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      'propertyIsEnumerable',
      'toLocaleString',
      '__defineGetter__',
      '__defineSetter__',
      '__lookupGetter__',
      '__lookupSetter__',
      '.',
      '..',
    ]) {
      expect(isValidDeviceId(bad)).toBe(false)
    }
    expect(isValidDeviceId('owner')).toBe(true)
    expect(isValidDeviceId('dev-1.a_b:c')).toBe(true)
  })

  it('rejects reserved ids on admin register/revoke/enroll and keeps other devices working and prototype clean', async () => {
    const h = await startHub()
    const { vaultId, token: ownerToken } = await createVault(h)
    const normal = await register(h, vaultId, 'normal-device')
    expect(normal.status).toBe(200)
    const normalToken = normal.json.deviceToken as string
    expect((await status(h, vaultId)).json.devices).toHaveLength(2)

    for (const bad of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', '.', '..']) {
      const res = await register(h, vaultId, bad)
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }
    // Valid in shape but reserved → treated as an absent device on revoke (404, not 200).
    for (const bad of ['__proto__', 'constructor', 'prototype', 'toString']) {
      const res = await revoke(h, vaultId, bad)
      expect(res.status).toBe(404)
      expect(res.json.error.code).toBe('not-found')
    }

    const st = await status(h, vaultId)
    expect(st.json.devices.map((d: { deviceId: string }) => d.deviceId).sort()).toEqual([
      'normal-device',
      'owner',
    ])
    expect(st.json.devices.every((d: { revoked: boolean }) => d.revoked === false)).toBe(true)
    // Other devices still work after the malicious attempts.
    expect((await invite(h, ownerToken)).status).toBe(201)
    expect((await invite(h, normalToken)).status).toBe(201)

    // Bad deviceId / reserved inviteId on public enroll → 400, nothing changed.
    for (const bad of ['__proto__', 'constructor', 'toString']) {
      const badEnroll = await call(h, 'POST', '/bz/v1/enroll', {
        body: {
          vaultId,
          inviteId: 'A'.repeat(22),
          deviceId: bad,
          platform: 'desktop',
          proof: 'A'.repeat(43),
        },
      })
      expect(badEnroll.status).toBe(400)
      expect(badEnroll.json.error.code).toBe('bad-request')
    }
    for (const badInviteId of ['__proto__', 'constructor', 'toString', '..']) {
      const badEnroll = await call(h, 'POST', '/bz/v1/enroll', {
        body: {
          vaultId,
          inviteId: badInviteId,
          deviceId: 'new-device',
          platform: 'desktop',
          proof: 'A'.repeat(43),
        },
      })
      expect(badEnroll.status).toBe(400)
      expect(badEnroll.json.error.code).toBe('bad-request')
    }
    expect((await register(h, '__proto__', 'x')).status).toBe(400)
    expect((await call(h, 'POST', '/bz/v1/admin/vaults', {
      admin: true,
      body: { vaultId: '__proto__', device: { deviceId: 'owner', platform: 'desktop' } },
    })).status).toBe(400)
    expect((await status(h, vaultId)).json.devices).toHaveLength(2)

    const proto = Object.prototype as unknown as Record<string, unknown>
    expect(proto.revokedAt).toBeUndefined()
    expect(proto.tokenHash).toBeUndefined()
    expect(proto.deviceId).toBeUndefined()
    expect(proto.platform).toBeUndefined()
    expect(proto.cursor).toBeUndefined()
    expect(proto.lastSeenAt).toBeUndefined()
    expect(({} as Record<string, unknown>).revokedAt).toBeUndefined()
  })

  it('fails closed when an existing vault.json contains a reserved device key', async () => {
    const h = await startHub()
    const { vaultId } = await createVault(h)
    await h.hub.close()
    const file = path.join(h.dataDir, 'vaults', vaultId, 'vault.json')
    const text = await fsp.readFile(file, 'utf8')
    const polluted = text.replace(
      '"devices": {',
      '"devices": {"__proto__":{"deviceId":"__proto__","tokenHash":"' +
        'a'.repeat(64) +
        '","platform":"desktop","createdAt":1,"lastSeenAt":0,"cursor":0},',
    )
    expect(polluted).not.toBe(text)
    await fsp.writeFile(file, polluted, 'utf8')
    await expect(HubStore.open({ dataDir: h.dataDir, adminToken: ADMIN })).rejects.toThrow()
    const proto = Object.prototype as unknown as Record<string, unknown>
    expect(proto.revokedAt).toBeUndefined()
    expect(proto.tokenHash).toBeUndefined()
    expect(proto.deviceId).toBeUndefined()
  })
})
