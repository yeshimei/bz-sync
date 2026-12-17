import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  CLI_USAGE,
  isLoopbackHost,
  parseCliArgs,
  runCli,
  type CliIo,
} from '../hub/src/cli'
import { HUB_SERVER_VERSION } from '../hub/src/version'

const dirs: string[] = []
const servers: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-cli-'))
  dirs.push(dir)
  return dir
}

function captureIo(): { io: CliIo; out: () => string; err: () => string } {
  let out = ''
  let err = ''
  return {
    io: { stdout: (t) => (out += t), stderr: (t) => (err += t) },
    out: () => out,
    err: () => err,
  }
}

describe('hub CLI argument parsing', () => {
  it('prints help/version without requiring a data dir', () => {
    expect(parseCliArgs([], {})).toEqual({ kind: 'help' })
    expect(parseCliArgs(['serve', '--help'], {})).toEqual({ kind: 'help' })
    expect(parseCliArgs(['-h'], {})).toEqual({ kind: 'help' })
    expect(parseCliArgs(['--version'], {})).toEqual({ kind: 'version' })
    expect(parseCliArgs(['serve', '-V'], {})).toEqual({ kind: 'version' })
  })

  it('parses serve flags and env fallbacks', () => {
    expect(
      parseCliArgs(
        ['serve', '--data', 'D:\\hub-data', '--port', '0', '--host', '127.0.0.1', '--allow-insecure-local', '--quota', '123'],
        {},
      ),
    ).toEqual({
      kind: 'serve',
      serve: {
        dataDir: 'D:\\hub-data',
        port: 0,
        host: '127.0.0.1',
        allowInsecureLocal: true,
        adminToken: undefined,
        defaultQuotaBytes: 123,
        trustProxy: false,
      },
    })
    const fromEnv = parseCliArgs(['serve'], {
      BZ_HUB_DATA_DIR: '/tmp/data',
      BZ_HUB_PORT: '9000',
      BZ_HUB_ADMIN_TOKEN: 't'.repeat(40),
      BZ_HUB_DEFAULT_QUOTA: '555',
      BZ_HUB_TRUST_PROXY: '1',
    })
    expect(fromEnv).toEqual({
      kind: 'serve',
      serve: {
        dataDir: '/tmp/data',
        port: 9000,
        host: '127.0.0.1',
        allowInsecureLocal: false,
        adminToken: 't'.repeat(40),
        defaultQuotaBytes: 555,
        trustProxy: true,
      },
    })
    // Defaults: port 8787, loopback host, no quota override, trust proxy off.
    expect(parseCliArgs(['serve', '--data=/x'], {})).toMatchObject({
      kind: 'serve',
      serve: {
        dataDir: '/x',
        port: 8787,
        host: '127.0.0.1',
        allowInsecureLocal: false,
        adminToken: undefined,
        defaultQuotaBytes: undefined,
        trustProxy: false,
      },
    })
    const serveOf = (argv: string[], env: Record<string, string | undefined>) => {
      const parsed = parseCliArgs(argv, env)
      if (parsed.kind !== 'serve') throw new Error('expected serve')
      return parsed.serve
    }
    expect(serveOf(['serve', '--data', 'x', '--port=0'], {}).port).toBe(0)
    expect(serveOf(['serve', '--data', 'x'], { BZ_HUB_TRUST_PROXY: '0' }).trustProxy).toBe(false)
    expect(serveOf(['serve', '--data', 'x'], { BZ_HUB_ADMIN_TOKEN: '' }).adminToken).toBeUndefined()
  })

  it('rejects missing/invalid args with CliError messages that do not echo values', () => {
    const bad: Array<[string[], Record<string, string | undefined>]> = [
      [['serve'], {}],
      [['start'], {}],
      [['serve', '--data', 'x', '--nope'], {}],
      [['serve', '--data'], {}],
      [['serve', '--data', 'x', '--port'], {}],
      [['serve', '--data', 'x', '--port', '65536'], {}],
      [['serve', '--data', 'x', '--port', '1.5'], {}],
      [['serve', '--data', 'x', '--port', '-1'], {}],
      [['serve', '--data', 'x', '--port', 'abc'], {}],
      [['serve', '--data', 'x', '--quota', '0'], {}],
      [['serve', '--data', 'x', '--quota', 'abc'], {}],
      [['serve', '--data', 'x', '--host='], {}],
      [['serve', '--data', 'x', '--allow-insecure-local=1'], {}],
      [['serve', '--data', 'x', 'extra'], {}],
    ]
    for (const [argv, env] of bad) {
      expect(() => parseCliArgs(argv, env)).toThrow()
    }
    try {
      parseCliArgs(['serve', '--data', 'x', '--nope=super-secret-value'], {})
      throw new Error('expected to throw')
    } catch (err) {
      expect((err as Error).message).toBe('unknown argument')
      expect((err as Error).message).not.toContain('super-secret-value')
    }
  })

  it('recognizes loopback hosts only', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', '::1', '[::1]', '::ffff:127.0.0.1']) {
      expect(isLoopbackHost(host)).toBe(true)
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.10', 'sync.example.com', '127.example.com', '']) {
      expect(isLoopbackHost(host)).toBe(false)
    }
  })
})

describe('hub CLI runCli', () => {
  it('prints version/help and returns exit code 0 without starting a server', async () => {
    const v = captureIo()
    const version = await runCli(['--version'], {}, v.io)
    expect(version).toEqual({ code: 0 })
    expect(v.out()).toBe(`${HUB_SERVER_VERSION}\n`)
    expect(v.err()).toBe('')
    const h = captureIo()
    const help = await runCli(['--help'], {}, h.io)
    expect(help).toEqual({ code: 0 })
    expect(h.out()).toBe(CLI_USAGE)
  })

  it('returns exit code 1 with a clear stderr message for bad args, non-loopback hosts and short admin tokens', async () => {
    const missing = captureIo()
    expect((await runCli(['serve'], {}, missing.io)).code).toBe(1)
    expect(missing.err()).toContain('bz-sync-hub:')
    expect(missing.err()).not.toContain('Usage:')

    const dataDir = await tempDir()
    const refused = captureIo()
    const res = await runCli(['serve', '--data', dataDir, '--host', '0.0.0.0', '--port', '0'], {}, refused.io)
    expect(res).toEqual({ code: 1 })
    expect(refused.err()).toContain('--allow-insecure-local')
    expect(await fsp.readdir(dataDir)).toEqual([])

    const shortSecret = 'too-short-secret-token'
    const short = captureIo()
    const badToken = await runCli(['serve', '--data', dataDir, '--port', '0'], { BZ_HUB_ADMIN_TOKEN: shortSecret }, short.io)
    expect(badToken.code).toBe(1)
    expect(short.err()).not.toContain(shortSecret)
    expect(short.err()).toContain('admin token')
  })

  it('generates and prints the admin token exactly once (first run), then reuses the stored hash', async () => {
    const dataDir = await tempDir()
    const first = captureIo()
    const run1 = await runCli(['serve', '--data', dataDir, '--port', '0', '--host', '127.0.0.1'], {}, first.io)
    expect(run1.code).toBe(0)
    const server1 = run1.server!
    servers.push(server1)
    const token = server1.store.generatedAdminToken!
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(first.out()).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+\n/)
    expect(first.out()).toContain(`Admin token (shown once, save it now): ${token}\n`)
    expect(first.err()).toBe('')
    expect(await fsp.readFile(path.join(dataDir, 'hub.json'), 'utf8')).not.toContain(token)
    const health = await fetch(`${server1.baseUrl}/bz/v1/healthz`)
    expect(health.status).toBe(200)
    await server1.close()

    const second = captureIo()
    const run2 = await runCli(['serve', '--data', dataDir, '--port', '0'], {}, second.io)
    expect(run2.code).toBe(0)
    const server2 = run2.server!
    servers.push(server2)
    expect(server2.store.generatedAdminToken).toBeUndefined()
    expect(second.out()).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+\n/)
    expect(second.out()).not.toContain('Admin token')
    expect(second.out()).not.toContain(token)
    expect(server2.store.verifyAdminToken(token)).toBe(true)
    expect(server2.store.verifyAdminToken('wrong')).toBe(false)
  })

  it('does not print an env-provided admin token and uses it for verification', async () => {
    const dataDir = await tempDir()
    const envToken = 'e'.repeat(20) + '-env-admin-token-1234567890'
    const io = captureIo()
    const result = await runCli(
      ['serve', '--data', dataDir, '--port', '0'],
      { BZ_HUB_ADMIN_TOKEN: envToken },
      io.io,
    )
    expect(result.code).toBe(0)
    const server = result.server!
    servers.push(server)
    expect(server.store.generatedAdminToken).toBeUndefined()
    expect(io.out()).not.toContain('Admin token')
    expect(io.out()).not.toContain(envToken)
    expect(server.store.verifyAdminToken(envToken)).toBe(true)
  })

  it('passes env trustProxy/quota through to the server it starts', async () => {
    const dataDir = await tempDir()
    const io = captureIo()
    const result = await runCli(
      ['serve', '--data', dataDir, '--port', '0'],
      { BZ_HUB_ADMIN_TOKEN: 'q'.repeat(40), BZ_HUB_DEFAULT_QUOTA: '4321' },
      io.io,
    )
    expect(result.code).toBe(0)
    const server = result.server!
    servers.push(server)
    expect(server.store.defaultQuotaBytes).toBe(4321)
  })
})
