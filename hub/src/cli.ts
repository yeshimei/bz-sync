/**
 * Hub 独立进程入口 / 参数解析。
 * 构建：`node hub/build.mjs` → `hub/dist/cli.mjs`（只依赖 node: 内置模块，零 npm 运行时依赖）。
 *
 * 用法：
 *   node hub/dist/cli.mjs serve --data <dir> --port <port> [--host 127.0.0.1]
 *        [--allow-insecure-local] [--quota <bytes>]
 * 环境变量：BZ_HUB_DATA_DIR / BZ_HUB_PORT / BZ_HUB_ADMIN_TOKEN / BZ_HUB_DEFAULT_QUOTA / BZ_HUB_TRUST_PROXY。
 *
 * 明文 HTTP 仅在 loopback（本机调试）允许；绑定非 loopback 地址必须显式 `--allow-insecure-local`，
 * 并且公网部署应由反向代理终结 TLS（H1 不做 TLS）。管理员令牌只在自动生成时启动打印一次。
 */
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { startHubServer, type HubServer } from './server'
import { INVITE_SWEEP_INTERVAL_MS } from './store'
import { HUB_SERVER_VERSION } from './version'

export const CLI_USAGE = `bz-sync-hub ${HUB_SERVER_VERSION}

Usage:
  bz-sync-hub serve --data <dir> [--port 8787] [--host 127.0.0.1]
                    [--allow-insecure-local] [--quota <bytes>]

Options:
  --data <dir>             Data directory (or BZ_HUB_DATA_DIR). Required.
  --port <port>            Listen port 0..65535 (or BZ_HUB_PORT). Default 8787; 0 = ephemeral.
  --host <host>            Listen host. Default 127.0.0.1 (loopback).
  --quota <bytes>          Default quota for new vaults (or BZ_HUB_DEFAULT_QUOTA). Default 5 GiB.
  --allow-insecure-local   Allow binding a non-loopback host without TLS (terminate TLS at a reverse proxy).
  --help, -h               Show this help.
  --version, -V            Print version.

Environment:
  BZ_HUB_DATA_DIR, BZ_HUB_PORT, BZ_HUB_ADMIN_TOKEN, BZ_HUB_DEFAULT_QUOTA, BZ_HUB_TRUST_PROXY=1
  Admin token: if unset on first start a 32-byte token is generated and printed once; only its sha256 is stored.
`

export class CliError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliError'
  }
}

export interface ServeArgs {
  dataDir: string
  port: number
  host: string
  allowInsecureLocal: boolean
  adminToken?: string
  defaultQuotaBytes?: number
  trustProxy: boolean
}

export type ParsedCli = { kind: 'help' } | { kind: 'version' } | { kind: 'serve'; serve: ServeArgs }

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h === '::1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) return true
  return h === '::ffff:127.0.0.1'
}

function parseIntegerFlag(name: string, raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) throw new CliError(`${name} must be an integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new CliError(`${name} is out of range`)
  }
  return value
}

/** 解析 CLI 参数 + 环境变量回退；不启动服务、不打印任何东西。 */
export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined>,
): ParsedCli {
  if (argv.length === 0) return { kind: 'help' }
  if (argv.includes('--help') || argv.includes('-h')) return { kind: 'help' }
  if (argv.includes('--version') || argv.includes('-V')) return { kind: 'version' }
  if (argv[0] !== 'serve') throw new CliError('unknown command (expected "serve")')

  let dataDir: string | undefined
  let portRaw: string | undefined
  let host: string | undefined
  let quotaRaw: string | undefined
  let allowInsecureLocal = false
  const args = argv.slice(1)
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    let flag = arg
    let inlineValue: string | undefined
    const eq = arg.indexOf('=')
    if (eq > 0) {
      flag = arg.slice(0, eq)
      inlineValue = arg.slice(eq + 1)
    }
    const takeValue = (): string => {
      if (inlineValue !== undefined) {
        if (inlineValue === '') throw new CliError(`missing value for ${flag}`)
        return inlineValue
      }
      const next = args[i + 1]
      if (next === undefined || next.startsWith('--')) throw new CliError(`missing value for ${flag}`)
      i += 1
      return next
    }
    switch (flag) {
      case '--data':
        dataDir = takeValue()
        break
      case '--port':
        portRaw = takeValue()
        break
      case '--host':
        host = takeValue()
        break
      case '--quota':
        quotaRaw = takeValue()
        break
      case '--allow-insecure-local':
        if (inlineValue !== undefined) throw new CliError('unknown argument')
        allowInsecureLocal = true
        break
      default:
        throw new CliError('unknown argument')
    }
  }

  dataDir ??= env.BZ_HUB_DATA_DIR
  if (!dataDir) throw new CliError('--data or BZ_HUB_DATA_DIR is required')
  const port = parseIntegerFlag('--port', portRaw ?? env.BZ_HUB_PORT ?? '8787', 0, 65535)
  host = host ?? '127.0.0.1'
  if (!host.trim()) throw new CliError('--host must not be empty')

  const quotaValue = quotaRaw ?? env.BZ_HUB_DEFAULT_QUOTA
  const defaultQuotaBytes =
    quotaValue === undefined
      ? undefined
      : parseIntegerFlag('--quota', quotaValue, 1, Number.MAX_SAFE_INTEGER)

  const adminToken = env.BZ_HUB_ADMIN_TOKEN === undefined || env.BZ_HUB_ADMIN_TOKEN === '' ? undefined : env.BZ_HUB_ADMIN_TOKEN
  const trustFlag = env.BZ_HUB_TRUST_PROXY
  const trustProxy = trustFlag === '1' || trustFlag === 'true'

  return {
    kind: 'serve',
    serve: {
      dataDir,
      port,
      host,
      allowInsecureLocal,
      adminToken,
      defaultQuotaBytes,
      trustProxy,
    },
  }
}

export interface CliIo {
  stdout: (text: string) => void
  stderr: (text: string) => void
}

export interface CliResult {
  code: number
  server?: HubServer
}

/** 仅供测试/嵌入方覆盖周期 sweep 间隔；生产 CLI（main）不传，使用 INVITE_SWEEP_INTERVAL_MS（60s）。 */
export interface RunCliOptions {
  sweepIntervalMs?: number
}

/**
 * 解析并（在需要时）启动服务；不安装信号处理器、不调用 process.exit。
 * 成功启动时返回 `{code:0, server}`（由调用方关闭）；只打印监听地址与（仅首启自动生成时）管理员令牌一次。
 */
export async function runCli(
  argv: string[],
  env: Record<string, string | undefined>,
  io: CliIo,
  overrides: RunCliOptions = {},
): Promise<CliResult> {
  try {
    const parsed = parseCliArgs(argv, env)
    if (parsed.kind === 'help') {
      io.stdout(CLI_USAGE)
      return { code: 0 }
    }
    if (parsed.kind === 'version') {
      io.stdout(`${HUB_SERVER_VERSION}\n`)
      return { code: 0 }
    }
    const serve = parsed.serve
    if (!isLoopbackHost(serve.host) && !serve.allowInsecureLocal) {
      io.stderr(
        'bz-sync-hub: refusing to listen on a non-loopback address without --allow-insecure-local. ' +
          'Terminate TLS at a reverse proxy, or pass --allow-insecure-local for trusted local networks.\n',
      )
      return { code: 1 }
    }
    const hub = await startHubServer({
      dataDir: serve.dataDir,
      host: serve.host,
      port: serve.port,
      adminToken: serve.adminToken,
      defaultQuotaBytes: serve.defaultQuotaBytes,
      trustProxy: serve.trustProxy,
      // M-1：CLI 真实启用周期 sweep（邀请 secret 擦除 + 上传会话清理/GC + 限速器 prune）；默认 60s。
      sweepIntervalMs: overrides.sweepIntervalMs ?? INVITE_SWEEP_INTERVAL_MS,
      // 结构化单行日志：仅方法/路由模板/状态/耗时/remote/前 8 位前缀；不含 header/body/query/token/secret。
      logger: (entry) => io.stdout(`${JSON.stringify(entry)}\n`),
    })
    io.stdout(`bz-sync-hub ${HUB_SERVER_VERSION} listening on ${hub.baseUrl}\n`)
    if (hub.store.generatedAdminToken) {
      // 仅首启自动生成时打印这一次；之后进程/磁盘都没有明文（只存 sha256）。
      io.stdout(`Admin token (shown once, save it now): ${hub.store.generatedAdminToken}\n`)
    }
    return { code: 0, server: hub }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'startup failed'
    io.stderr(`bz-sync-hub: ${message}\n`)
    return { code: 1 }
  }
}

function isEntryModule(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    const self = fileURLToPath(import.meta.url)
    const norm = (p: string): string =>
      process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)
    return norm(entry) === norm(self)
  } catch {
    return false
  }
}

export async function main(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  }
  const result = await runCli(argv, env, io)
  if (!result.server) return result.code
  const hub = result.server
  // SIGINT / SIGTERM：优雅关闭 HTTP server（关闭后退出）。数据已在响应前落盘。
  await new Promise<void>((resolve) => {
    let closing = false
    const stop = (): void => {
      if (closing) return
      closing = true
      void hub.close().then(
        () => resolve(),
        () => resolve(),
      )
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return 0
}

if (isEntryModule()) {
  void main().then(
    (code) => {
      process.exitCode = code
    },
    () => {
      process.stderr.write('bz-sync-hub: fatal error\n')
      process.exitCode = 1
    },
  )
}
