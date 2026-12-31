#!/usr/bin/env node
/* ============================================================
 * check-i18n.mjs —— 中英双包 key 与占位符对账
 *
 * 只做文本正则解析，不 import 词典运行（词典未就位 / 语法变动都不会把本脚本带崩）。
 * 规则：
 *   1. src/i18n/zh.ts 与 src/i18n/en.ts 导出的字典 key 一一对应；
 *   2. 同一条文案两边的占位符（{name} / {count} 这类）集合一致。
 *
 * 两份包有任一缺失：属于「词典还没就位」，打警告跳过、退出 0；
 * 等两份都在，缺 key / 占位符不一致才退出 1。
 *
 * 用法：
 *   node scripts/check-i18n.mjs
 *   node scripts/check-i18n.mjs --repo . --zh src/i18n/zh.ts --en src/i18n/en.ts
 * ============================================================ */
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
const arg = (n) => {
  const i = argv.indexOf('--' + n)
  return i >= 0 ? argv[i + 1] : undefined
}
const ROOT = path.resolve(arg('repo') || process.cwd())
const zhPath = path.join(ROOT, arg('zh') || 'src/i18n/zh.ts')
const enPath = path.join(ROOT, arg('en') || 'src/i18n/en.ts')

/** 抽字典 key：`'key':` / `"key":` / `key:` 三种写法都认；只认顶层缩进行。 */
function keysOf(text) {
  const out = new Set()
  for (const line of text.split('\n')) {
    const m = /^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_.-]+))\s*:/.exec(line)
    if (m) out.add(m[1] ?? m[2] ?? m[3])
  }
  return out
}

/** 占位符：{name} / {count}；同一文案两边出现的占位符集合要一致。 */
function placeholdersOf(text) {
  const out = new Set()
  for (const m of text.matchAll(/\{(\w+)\}/g)) out.add(m[1])
  return [...out].sort()
}

function entriesOf(file) {
  if (!fs.existsSync(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  const entries = new Map()
  // 按顶层 key 切：逐行抓到 key 后，把后续缩进更大的行并入本条值（兜底多行字符串）。
  let current = null
  for (const line of text.split('\n')) {
    const m = /^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_.-]+))\s*:\s*(.*)$/.exec(line)
    if (m) {
      current = m[1] ?? m[2] ?? m[3]
      entries.set(current, m[4] ?? '')
    } else if (current) {
      entries.set(current, `${entries.get(current)}\n${line}`)
    }
  }
  return entries
}

const missing = []
if (!fs.existsSync(zhPath)) missing.push(path.relative(ROOT, zhPath))
if (!fs.existsSync(enPath)) missing.push(path.relative(ROOT, enPath))
if (missing.length) {
  console.warn(`! 词典未就位（${missing.join('、')}），跳过中英对账；两份都在后本门禁才强制校验。`)
  process.exit(0)
}

const zh = entriesOf(zhPath)
const en = entriesOf(enPath)
const problems = []

const zhKeys = [...zh.keys()]
const enKeys = new Set(en.keys())
const missingEn = zhKeys.filter((k) => !enKeys.has(k))
const missingZh = [...en.keys()].filter((k) => !zh.has(k))
if (missingEn.length) problems.push(`英文包缺 ${missingEn.length} 个 key：${missingEn.slice(0, 8).join(', ')}${missingEn.length > 8 ? '…' : ''}`)
if (missingZh.length) problems.push(`中文包缺 ${missingZh.length} 个 key：${missingZh.slice(0, 8).join(', ')}${missingZh.length > 8 ? '…' : ''}`)

for (const k of zhKeys) {
  if (!en.has(k)) continue
  const zhVars = placeholdersOf(zh.get(k) ?? '')
  const enVars = placeholdersOf(en.get(k) ?? '')
  if (JSON.stringify(zhVars) !== JSON.stringify(enVars)) {
    problems.push(`占位符不一致：${k}（zh: ${zhVars.join(', ') || '无'}；en: ${enVars.join(', ') || '无'}）`)
  }
}

if (problems.length) {
  console.error('✗ 中英双包对账未通过：')
  for (const p of problems) console.error('  - ' + p)
  process.exit(1)
}
console.log(`✓ 中英双包 key 与占位符一致（${zhKeys.length} 个）`)
