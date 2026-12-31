#!/usr/bin/env node
/* ============================================================
 * lint-css.mjs —— 上架前样式检查
 *
 * 社区目录自动审核会扫样式，报的是另一套规则；本地 eslint 只看 TS。
 * 规则宁窄勿宽——误报会让人开始无视它：
 *   1. `!important`：官方明确要求避免（覆盖宿主请用特异性或 CSS 变量）；
 *   2. `:has()`：会触发整棵子树的选择器失效，按性能问题报；
 *   3. 同一条规则里同名属性写两遍；
 *   4. 命中宿主裸类名 / 裸元素选择器（本插件样式必须收进 .bz-sync-* 作用域）；
 *   5. 规则里写死颜色：颜色只能进 `--bz-sync-*` 自定义属性，规则里用 var()。
 *
 * 注释里的字样不算数：先把块注释剥掉再查。
 *
 * 用法：node scripts/lint-css.mjs；退出码 0 = 干净，非 0 = 有问题。
 * ============================================================ */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const SRC = path.join(ROOT, 'src')

const RULES = [
  { test: /!\s*important/g, msg: '不要用 !important：提高选择器特异性，或覆盖 CSS 变量' },
  { test: /:has\s*\(/g, msg: '不要用 :has()：会给选择器失效带来整棵子树的代价' },
  { test: /\btext-indent\s*:/g, msg: 'text-indent 在 Obsidian 1.7.4 上只算部分支持' },
]

/** 宿主裸类名 / 裸元素：本插件选择器必须带 .bz-sync- 或 [data-bz-sync] 锚点。 */
const HOST_CLASS_RE = /\.(setting-item|modal-container|modal|workspace|sidebar|menu|menu-item|suggestion-container|prompt-suggestion|status-bar|workspace-leaf|vertical-tab-header|vertical-tab-nav|horizontal-tab-nav|dropdown-item|action-item|notice|titlebar|setting-item-description|setting-item-name|setting-item-control|check-list-item|side-dock-actions)\b/
const HOST_ELEMENT_RE = /^(?:button|input|select|textarea|a|h1|h2|h3|h4|p|span|div|ul|ol|li)\b/
const COLOR_RE = /(#[0-9a-fA-F]{3,8}\b|rgba?\s*\(|hsla?\s*\()/

/** 递归收集 .css */
function cssFiles(dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...cssFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.css')) out.push(full)
  }
  return out
}

/** 把块注释换成等长空白，保留换行——这样行号不会漂 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
}

/** 1-based 行号 */
function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) if (text[i] === '\n') line += 1
  return line
}

/** 同一条规则里的重复属性。只扫 `{ … }` 之间、且不含嵌套（本项目没有 CSS 嵌套）。 */
function duplicateProps(text) {
  const out = []
  const ruleRe = /\{([^{}]*)\}/g
  let m
  while ((m = ruleRe.exec(text))) {
    const body = m[1]
    const base = m.index + 1
    const seen = new Map()
    const decls = body.split(';')
    let cursor = 0
    for (const raw of decls) {
      const decl = raw.trim()
      const at = body.indexOf(raw, cursor)
      cursor = at + raw.length
      if (!decl) continue
      const colon = decl.indexOf(':')
      if (colon <= 0) continue
      const name = decl.slice(0, colon).trim().toLowerCase()
      if (!/^[-a-z]+$/.test(name)) continue
      const offset = base + Math.max(0, at)
      const prev = seen.get(name)
      if (prev !== undefined) {
        out.push({ line: lineOf(text, offset), msg: `同一条规则里 "${name}" 写了两次（上一次在第 ${prev} 行）` })
      } else {
        seen.set(name, lineOf(text, offset))
      }
    }
  }
  return out
}

/** 拆出每条规则的选择器与声明体，定位宿主选择器与写死颜色。 */
function selectorsAndColors(text) {
  const out = []
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = ruleRe.exec(text))) {
    const prelude = m[1].trim()
    const body = m[2]
    if (prelude.startsWith('@')) continue // @media / @keyframes 内部另说
    const anchors = prelude.split(',').map((s) => s.trim())
    for (const sel of anchors) {
      const anchored = /(^|[\s[])\.bz-sync-|\[data-bz-sync\]/.test(sel)
      if (!anchored && HOST_CLASS_RE.test(sel)) {
        out.push({ line: lineOf(text, m.index), msg: `命中宿主裸类名选择器 "${sel}"：请收进 .bz-sync-* 作用域` })
      }
      if (!anchored && HOST_ELEMENT_RE.test(sel)) {
        out.push({ line: lineOf(text, m.index), msg: `命中宿主裸元素选择器 "${sel}"：请加 .bz-sync-* 类锚点` })
      }
    }
    for (const decl of body.split(';')) {
      const d = decl.trim()
      if (!d) continue
      const colon = d.indexOf(':')
      if (colon <= 0) continue
      const prop = d.slice(0, colon).trim()
      if (prop.startsWith('--')) continue // 自定义属性（设计令牌）允许写颜色
      if (COLOR_RE.test(d)) {
        out.push({ line: lineOf(text, m.index), msg: `规则里写死颜色（${prop}）：颜色收进 --bz-sync-* 变量，这里用 var()` })
      }
    }
  }
  return out
}

const ROOT_CSS = path.join(ROOT, 'styles.css')
const cssTargets = [...cssFiles(SRC), fs.existsSync(ROOT_CSS) ? ROOT_CSS : null].filter(Boolean)

let problems = 0
for (const file of cssTargets) {
  const raw = fs.readFileSync(file, 'utf8')
  const text = stripComments(raw)
  const rel = path.relative(ROOT, file).replace(/\\/g, '/')
  const list = []

  for (const rule of RULES) {
    rule.test.lastIndex = 0
    let mm
    while ((mm = rule.test.exec(text))) list.push({ line: lineOf(text, mm.index), msg: rule.msg })
  }
  list.push(...duplicateProps(text))
  list.push(...selectorsAndColors(text))

  if (!list.length) continue
  list.sort((a, b) => a.line - b.line)
  for (const item of list) console.log(`${rel}:${item.line}  ${item.msg}`)
  problems += list.length
}

if (problems) {
  console.error(`[css] 有 ${problems} 处需要处理，上架前必须清零`)
  process.exit(1)
}
console.log('[css] 干净：0 error / 0 warning')
