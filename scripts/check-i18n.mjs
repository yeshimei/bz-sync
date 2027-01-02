#!/usr/bin/env node
/* ============================================================
 * check-i18n.mjs —— 中英双包 key 与占位符对账
 *
 * 只做文本正则解析，不 import 词典运行（词典未就位 / 语法变动都不会把本脚本带崩）。
 * 规则：
 *   1. 每套词典 zh/en 导出的字典 key 一一对应；
 *   2. 同一条文案两边的占位符（{name} / {count} 这类）集合一致。
 *
 * 默认核对两套：
 *   - 新界面壳：src/i18n/zh.ts ↔ src/i18n/en.ts
 *   - 旧引擎：  src/i18n/strings.ts 内 zh ↔ en
 *
 * 任一包文件缺失：属于「词典还没就位」，打警告跳过该套、退出 0；
 * 两套都在，缺 key / 占位符不一致才退出 1。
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

/** 占位符：{name} / {count}；同一文案两边出现的占位符集合要一致。 */
function placeholdersOf(text) {
  const out = new Set()
  for (const m of text.matchAll(/\{(\w+)\}/g)) out.add(m[1])
  return [...out].sort()
}

/**
 * 按顶层 key 切条目：逐行抓到 key 后，把后续缩进更大的行并入本条值（兜底多行字符串）。
 * 注意先把 CRLF 归一成 LF，否则行尾 \r 会让 `$` 类正则与占位符比对失真。
 */
function entriesOf(text) {
  const entries = new Map()
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  let current = null
  for (const line of lines) {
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

/** 从 strings.ts 这类单文件双导出里抽出指定导出名的字典文本段。 */
function extractNamedExport(text, exportName) {
  const startRe = new RegExp(`export\\s+const\\s+${exportName}\\s*(?::[^=]*)?=\\s*\\{`)
  const start = startRe.exec(text)
  if (!start) return null
  const open = text.indexOf('{', start.index)
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) return text.slice(open, i + 1)
    }
  }
  return null
}

/** 一套词典：文件路径 + 可选导出名（缺省取文件整段字典）。 */
const pairs = [
  {
    label: '新界面壳 src/i18n/zh.ts ↔ en.ts',
    zh: { file: arg('zh') || 'src/i18n/zh.ts', name: null },
    en: { file: arg('en') || 'src/i18n/en.ts', name: null },
  },
  {
    label: '旧引擎 src/i18n/strings.ts',
    zh: { file: 'src/i18n/strings.ts', name: 'zh' },
    en: { file: 'src/i18n/strings.ts', name: 'en' },
  },
]

const problems = []
let checkedTotal = 0

for (const pair of pairs) {
  const zhFile = path.join(ROOT, pair.zh.file)
  const enFile = path.join(ROOT, pair.en.file)
  if (!fs.existsSync(zhFile) || !fs.existsSync(enFile)) {
    console.warn(`! 词典未就位（${pair.label}），跳过该套中英对账；两份都在后本门禁才强制校验。`)
    continue
  }

  const zhRaw = fs.readFileSync(zhFile, 'utf8')
  const enRaw = fs.readFileSync(enFile, 'utf8')
  const zhText = pair.zh.name ? extractNamedExport(zhRaw, pair.zh.name) : zhRaw
  const enText = pair.en.name ? extractNamedExport(enRaw, pair.en.name) : enRaw
  if (zhText === null || enText === null) {
    problems.push(`[${pair.label}] 找不到导出字典（zh=${pair.zh.name} en=${pair.en.name}）`)
    continue
  }

  const zh = entriesOf(zhText)
  const en = entriesOf(enText)
  const zhKeys = [...zh.keys()]
  const enKeys = new Set(en.keys())
  const missingEn = zhKeys.filter((k) => !enKeys.has(k))
  const missingZh = [...en.keys()].filter((k) => !zh.has(k))
  if (missingEn.length) {
    problems.push(`[${pair.label}] 英文包缺 ${missingEn.length} 个 key：${missingEn.slice(0, 8).join(', ')}${missingEn.length > 8 ? '…' : ''}`)
  }
  if (missingZh.length) {
    problems.push(`[${pair.label}] 中文包缺 ${missingZh.length} 个 key：${missingZh.slice(0, 8).join(', ')}${missingZh.length > 8 ? '…' : ''}`)
  }

  for (const k of zhKeys) {
    if (!en.has(k)) continue
    const zhVars = placeholdersOf(zh.get(k) ?? '')
    const enVars = placeholdersOf(en.get(k) ?? '')
    if (JSON.stringify(zhVars) !== JSON.stringify(enVars)) {
      problems.push(`[${pair.label}] 占位符不一致：${k}（zh: ${zhVars.join(', ') || '无'}；en: ${enVars.join(', ') || '无'}）`)
    }
  }
  console.log(`✓ ${pair.label}：${zhKeys.length} 个 key`)
  checkedTotal += zhKeys.length
}

if (problems.length) {
  console.error('✗ 中英双包对账未通过：')
  for (const p of problems) console.error('  - ' + p)
  process.exit(1)
}
console.log(`✓ 全部词典 key 与占位符一致（共 ${checkedTotal} 个）`)
