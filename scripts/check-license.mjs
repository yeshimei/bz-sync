#!/usr/bin/env node
/* ============================================================
 * check-license.mjs —— 第三方许可清单生成 / 校验
 *
 * 打包进 main.js 的运行时依赖必须在 THIRD_PARTY_NOTICES.md 里登记；缺一项就报错。
 *
 * 数据源（按优先级）：
 *   1. esbuild metafile（`--metafile meta.json`）里实际被打进产物的包；
 *   2. 没有 metafile 时，从 package-lock.json 根 dependencies 的传递依赖闭包全量扫。
 *
 * 用法：
 *   node scripts/check-license.mjs                 # 校验：清单是否覆盖闭包内全部运行时依赖
 *   node scripts/check-license.mjs --generate     # 按闭包重写 THIRD_PARTY_NOTICES.md
 *   node scripts/check-license.mjs --metafile meta.json
 *
 * 类型包（@types/*、undici-types）与 devDependencies 不进清单。
 * ============================================================ */
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
const arg = (n) => {
  const i = argv.indexOf('--' + n)
  return i >= 0 ? argv[i + 1] : undefined
}
const ROOT = process.cwd()
const GENERATE = argv.includes('--generate')
const METAFILE = arg('metafile')
const NOTICES = path.join(ROOT, 'THIRD_PARTY_NOTICES.md')
const LOCK = path.join(ROOT, 'package-lock.json')

const TYPE_ONLY = /^@types\//
const TYPE_ONLY_EXACT = new Set(['undici-types'])

/** 读 lock 闭包：返回 Map<包名, { version, license, resolved }> */
function closureFromLock() {
  const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'))
  const root = lock.packages[''] ?? {}
  const deps = Object.keys(root.dependencies ?? {})
  const byName = new Map()
  for (const [p, meta] of Object.entries(lock.packages ?? {})) {
    if (!p) continue
    const name = p.replace(/^node_modules\//, '').replace(/node_modules\//g, '/')
    byName.set(name, meta)
  }
  const seen = new Map()
  const queue = [...deps]
  while (queue.length) {
    const name = queue.shift()
    if (seen.has(name)) continue
    const meta = byName.get(name)
    if (!meta) continue
    seen.set(name, meta)
    for (const d of Object.keys(meta.dependencies ?? {})) queue.push(d)
  }
  const out = new Map()
  for (const [name, meta] of seen) {
    if (TYPE_ONLY.test(name) || TYPE_ONLY_EXACT.has(name)) continue
    if (meta.dev) continue // 只留运行时依赖
    let license = meta.license || licenseFromNodeModules(name)
    out.set(name, {
      version: meta.version,
      license: license || 'UNKNOWN',
      resolved: meta.resolved || '',
      repo: repoFromNodeModules(name),
    })
  }
  return out
}

function metaFromNodeModules(name) {
  const pkg = path.join(ROOT, 'node_modules', ...name.split('/'), 'package.json')
  try {
    if (!fs.existsSync(pkg)) return {}
    return JSON.parse(fs.readFileSync(pkg, 'utf8'))
  } catch {
    return {}
  }
}

function licenseFromNodeModules(name) {
  const meta = metaFromNodeModules(name)
  return meta.license?.type ?? meta.license ?? null
}

function repoFromNodeModules(name) {
  const meta = metaFromNodeModules(name)
  const repo = meta.repository?.url ?? meta.repository ?? meta.homepage ?? ''
  if (typeof repo !== 'string') return ''
  return repo
    .replace(/^git\+/, '')
    .replace(/^git:\/\/github\.com\//, 'https://github.com/')
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/\.git$/, '')
}

/** 若给了 esbuild metafile，只保留产物实际引用到的包。 */
function closureFromMetafile(closure) {
  if (!METAFILE || !fs.existsSync(METAFILE)) return closure
  const meta = JSON.parse(fs.readFileSync(METAFILE, 'utf8'))
  const referenced = new Set()
  for (const file of Object.keys(meta.inputs ?? {})) {
    const m = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(file)
    if (m) referenced.add(m[1])
  }
  const out = new Map()
  for (const [name, info] of closure) if (referenced.has(name)) out.set(name, info)
  return out
}

function repoOf(info) {
  if (info.repo) return info.repo
  if (!info.resolved) return ''
  const m = /^(https?:\/\/[^/]+\/(?:@[^/]+\/)?[^/]+)\/-\/.*/.exec(info.resolved)
  return m ? m[1] : info.resolved
}

/** 解析现有清单里登记的包名（## 标题行）。 */
function listedNames(text) {
  const out = new Set()
  for (const m of text.matchAll(/^##\s+([A-Za-z0-9@/_.-]+)\b/gm)) out.add(m[1])
  return out
}

function generate(closure) {
  const rows = [...closure.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  const lines = []
  lines.push('# Third-party notices')
  lines.push('')
  lines.push('本插件本体以 [GPL-3.0-only](LICENSE) 许可发布；下列第三方依赖随 `main.js` 构建打包，')
  lines.push('各自保留原许可证。完整许可证文本以各包 `node_modules/<package>/LICENSE` 与 `package.json` 为准。')
  lines.push('')
  lines.push('| 包 | 版本 | 许可证 | 来源 |')
  lines.push('|---|---|---|---|')
  for (const [name, info] of rows) {
    const repo = repoOf(info)
    lines.push(`| ${name} | ${info.version} | ${info.license} | ${repo ? `<${repo}>` : '—'} |`)
  }
  lines.push('')
  for (const [name, info] of rows) {
    lines.push(`## ${name} ${info.version}`)
    lines.push('')
    lines.push(`- License: ${info.license}`)
    const repo = repoOf(info)
    if (repo) lines.push(`- Source: <${repo}>`)
    lines.push('')
  }
  lines.push('## Obsidian API typings')
  lines.push('')
  lines.push('- `obsidian` 仅作为开发期类型 / API 包使用，运行时由 Obsidian 宿主提供，不在本插件内再分发。')
  lines.push('')
  fs.writeFileSync(NOTICES, `${lines.join('\n')}\n`, 'utf8')
  console.log(`✓ 已生成 THIRD_PARTY_NOTICES.md（${rows.length} 个运行时依赖）`)
}

const closure = closureFromMetafile(closureFromLock())

if (GENERATE) {
  generate(closure)
  process.exit(0)
}

if (!fs.existsSync(NOTICES)) {
  console.error('✗ 缺少 THIRD_PARTY_NOTICES.md；先跑 `node scripts/check-license.mjs --generate`')
  process.exit(1)
}

const listed = listedNames(fs.readFileSync(NOTICES, 'utf8'))
const missing = [...closure.keys()].filter((n) => !listed.has(n))
const unknown = [...closure.values()].filter((i) => i.license === 'UNKNOWN')

if (missing.length || unknown.length) {
  if (missing.length) console.error(`✗ 清单缺 ${missing.length} 个打包依赖：${missing.join(', ')}`)
  if (unknown.length) console.error(`✗ 以下依赖许可证未知，需人工核对：${[...unknown.map((i) => i.version)].join(', ')}`)
  console.error('补全后跑 `node scripts/check-license.mjs --generate` 重写清单。')
  process.exit(1)
}
console.log(`✓ 第三方许可清单覆盖全部 ${closure.size} 个打包依赖。`)
