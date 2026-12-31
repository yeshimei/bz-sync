import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

import { hubEnrollProof } from '../src/core/hub-crypto'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const buildScript = path.join(repoRoot, 'hub', 'build.mjs')
const cliPath = path.join(repoRoot, 'hub', 'dist', 'cli.mjs')
const ADMIN = 'smoke-admin-token-0123456789-abcdefghijkl'

interface SpawnedHub {
  child: ChildProcess
  baseUrl: string
  port: number
  stdout: () => string
  stderr: () => string
  stop: () => Promise<void>
}

function stopChild(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      done()
    }, 5_000)
    child.once('exit', done)
    try {
      child.kill()
    } catch {
      done()
    }
  })
}

function spawnHub(dataDir: string): Promise<SpawnedHub> {
  const child = spawn(
    process.execPath,
    [cliPath, 'serve', '--data', dataDir, '--port', '0', '--host', '127.0.0.1'],
    {
      cwd: repoRoot,
      env: { ...process.env, BZ_HUB_ADMIN_TOKEN: ADMIN },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
  let out = ''
  let err = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    out += chunk
  })
  child.stderr?.on('data', (chunk: string) => {
    err += chunk
  })
  return new Promise<SpawnedHub>((resolve, reject) => {
    let started = false
    const timer = setTimeout(() => {
      if (started) return
      try {
        child.kill()
      } catch {
        // ignore
      }
      reject(new Error(`hub did not start in time. stdout=${out} stderr=${err}`))
    }, 15_000)
    const check = (): void => {
      const match = /listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(out)
      if (match && !started) {
        started = true
        clearTimeout(timer)
        const baseUrl = match[1]!
        const port = Number(match[2]!)
        resolve({
          child,
          baseUrl,
          port,
          stdout: () => out,
          stderr: () => err,
          stop: () => stopChild(child),
        })
      }
    }
    child.stdout?.on('data', check)
    child.once('exit', (code, signal) => {
      if (started) return
      clearTimeout(timer)
      reject(new Error(`hub exited before listening: code=${String(code)} signal=${String(signal)} stderr=${err}`))
    })
    check()
  })
}

function jsonHeaders(token?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
}

beforeAll(() => {
  // Build the real single-file CLI with the root esbuild devDependency (outfile is gitignored).
  execFileSync(process.execPath, [buildScript], {
    cwd: repoRoot,
    stdio: 'pipe',
    timeout: 60_000,
  })
}, 90_000)

describe('hub real subprocess smoke', () => {
  it('starts via hub/dist/cli.mjs, completes the vault→invite→enroll→status flow, and survives restart with the same dataDir', async () => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-smoke-'))
    let first: SpawnedHub | undefined
    let second: SpawnedHub | undefined
    try {
      first = await spawnHub(dataDir)
      expect(first.stdout()).toContain('listening on http://127.0.0.1:')
      expect(first.stdout()).not.toContain(ADMIN) // env-provided token is never printed
      expect(first.stdout()).not.toContain('Admin token')
      expect(first.stderr()).toBe('')

      const health = await fetch(`${first.baseUrl}/bz/v1/healthz`)
      expect(health.status).toBe(200)
      expect(await health.json()).toMatchObject({ ok: true, protocol: 1 })

      const vaultId = Buffer.from(randomBytes(16)).toString('base64url')
      const createRes = await fetch(`${first.baseUrl}/bz/v1/admin/vaults`, {
        method: 'POST',
        headers: jsonHeaders(ADMIN),
        body: JSON.stringify({
          vaultId,
          device: { deviceId: 'smoke-desktop', platform: 'desktop' },
        }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { deviceToken: string; vaultId: string; seq: number }
      expect(created.vaultId).toBe(vaultId)
      const ownerToken = created.deviceToken
      expect(ownerToken).toMatch(/^[A-Za-z0-9_-]{43}$/)

      const inviteRes = await fetch(`${first.baseUrl}/bz/v1/invites`, {
        method: 'POST',
        headers: jsonHeaders(ownerToken),
        body: '{}',
      })
      expect(inviteRes.status).toBe(201)
      const inv = (await inviteRes.json()) as { inviteId: string; secret: string; expiresAt: number }

      const proof = await hubEnrollProof(inv.secret, vaultId, inv.inviteId, 'smoke-phone')
      const enrollRes = await fetch(`${first.baseUrl}/bz/v1/enroll`, {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({
          vaultId,
          inviteId: inv.inviteId,
          deviceId: 'smoke-phone',
          platform: 'mobile',
          proof,
        }),
      })
      expect(enrollRes.status).toBe(201)
      const enrolled = (await enrollRes.json()) as { deviceId: string; token: string }
      expect(enrolled.deviceId).toBe('smoke-phone')

      const statusRes = await fetch(`${first.baseUrl}/bz/v1/admin/vaults/${vaultId}/status`, {
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      expect(statusRes.status).toBe(200)
      const status1 = (await statusRes.json()) as {
        seq: number
        bytes: number
        devices: Array<{ deviceId: string; revoked: boolean }>
      }
      expect(status1.seq).toBe(0)
      expect(status1.bytes).toBe(0)
      expect(status1.devices.map((d) => d.deviceId).sort()).toEqual(['smoke-desktop', 'smoke-phone'])

      // "Immediately kill after a response": everything was saved before the response, so stop the child now.
      const firstPort = first.port
      await first.stop()
      first = undefined

      second = await spawnHub(dataDir)
      expect(second.port).toBeGreaterThan(0)
      const health2 = await fetch(`${second.baseUrl}/bz/v1/healthz`)
      expect(health2.status).toBe(200)
      const statusRes2 = await fetch(`${second.baseUrl}/bz/v1/admin/vaults/${vaultId}/status`, {
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      expect(statusRes2.status).toBe(200)
      const status2 = (await statusRes2.json()) as {
        seq: number
        devices: Array<{ deviceId: string; revoked: boolean }>
      }
      expect(status2.devices.map((d) => d.deviceId).sort()).toEqual(['smoke-desktop', 'smoke-phone'])

      // Tokens issued before the restart still authenticate after it.
      const inviteAfterRestart = await fetch(`${second.baseUrl}/bz/v1/invites`, {
        method: 'POST',
        headers: jsonHeaders(enrolled.token),
        body: '{}',
      })
      expect(inviteAfterRestart.status).toBe(201)
      const ownerAfterRestart = await fetch(`${second.baseUrl}/bz/v1/invites`, {
        method: 'POST',
        headers: jsonHeaders(ownerToken),
        body: '{}',
      })
      expect(ownerAfterRestart.status).toBe(201)
      // The data directory really has the expected layout (and no plaintext tokens in hub.json).
      expect((await fsp.readdir(dataDir)).sort()).toEqual(['hub.json', 'tmp', 'vaults'])
      expect(await fsp.readFile(path.join(dataDir, 'hub.json'), 'utf8')).not.toContain(ADMIN)
      expect(firstPort).toBeGreaterThan(0)
      expect(second.stderr()).toBe('')
    } finally {
      if (first) await first.stop()
      if (second) await second.stop()
      await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }, 60_000)
})
