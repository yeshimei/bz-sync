#!/usr/bin/env node
// scripts/push-gitee.mjs — 码云（Gitee）镜像：Release 页 + 三件套资产 + 代码/tag
//
// 为什么有这一步：GitHub 在国内裸网时常连不上（Release 直下、API 一起挂），码云是同一份
// 内容的第二个出口。
//
// 三件事：
//   1. 推代码与 tag（git push gitee main + 当前 tag）
//   2. Release 页（标题 / 正文 = GitHub Release 的正文）
//   3. 三件套资产（main.js / styles.css / manifest.json；从 GitHub Release 原样下载，
//      不碰本地构建产物——两端字节一致才算镜像）
//
// 用法：
//   node scripts/push-gitee.mjs            # 当前版本：推代码 + Release + 资产
//   node scripts/push-gitee.mjs --code     # 只推代码与当前 tag
//   node scripts/push-gitee.mjs --force    # 已存在的同名附件也重传（码云不支持同名覆盖）
//   node scripts/push-gitee.mjs --dry-run  # 只打印将要做的事
//
// 令牌来源（按顺序）：环境变量 GITEE_TOKEN → ~/.gitee-token-bz-sync → ~/.gitee-token。
// 令牌**绝不写进仓库文件、脚本默认值、日志或报错**；报错信息里出现的令牌一律掩码。
//
// 顺序闸：只镜像 GitHub 上已经转正的 Release（gh release view 回来不是 draft）。
// tag 与 manifest.version 逐字相同、不带 v。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 码云镜像 slug；与客户端备用通道对应的仓库保持一致 */
const SLUG = 'ntbl/bz-sync'
const GH_SLUG = 'yeshimei/bz-sync'
const API = 'https://gitee.com/api/v5'
const BRANCH = 'main'

const DRY = process.argv.includes('--dry-run')
const CODE_ONLY = process.argv.includes('--code')
const FORCE = process.argv.includes('--force')

const log = (m) => console.log(`[gitee] ${m}`)

function mask(text) {
  if (!text) return text
  return text.replaceAll(TOKEN, '***')
}

function readToken() {
  if (process.env.GITEE_TOKEN) return process.env.GITEE_TOKEN.trim()
  const candidates = [
    path.join(os.homedir(), '.gitee-token-bz-sync'),
    path.join(os.homedir(), '.gitee-token'),
  ]
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue
    const t = fs.readFileSync(p, 'utf8').trim()
    if (t) return t
  }
  console.error('[gitee] 缺令牌：把码云私人令牌写进 ~/.gitee-token-bz-sync 或 ~/.gitee-token（一行），或设 GITEE_TOKEN')
  process.exit(1)
}

const TOKEN = readToken()

async function api(method, p, json) {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `token ${TOKEN}`,
    },
    ...(json ? { body: JSON.stringify(json) } : {}),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${p} → ${res.status} ${mask(text).slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).version
const tag = version // 本仓 tag 不带 v

/** 顺序闸：GitHub 上这个 tag 的 Release 必须已经转正 */
function githubRelease() {
  const raw = execFileSync('gh', ['release', 'view', tag, '--repo', GH_SLUG, '--json', 'isDraft,name,body'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  const rel = JSON.parse(raw)
  if (rel.isDraft) {
    console.error(`[gitee] GitHub Release ${tag} 还是 draft —— 先转正，再把码云当备份通道对外`)
    process.exit(3)
  }
  return rel
}

function pushCode() {
  log(`推送 ${BRANCH} 与 tag ${tag}`)
  if (DRY) return
  execFileSync('git', ['push', 'gitee', BRANCH], { cwd: ROOT, stdio: 'inherit' })
  /* 同一个版本号重打 tag 时远端 tag 已存在，不带 --force 会被拒；只在 --force 下强推。 */
  const refspec = `${FORCE ? '+' : ''}refs/tags/${tag}`
  execFileSync('git', ['push', 'gitee', refspec], { cwd: ROOT, stdio: 'inherit' })
}

/** 确保 Release 在位，标题/正文与 GitHub 一致 */
async function ensureRelease(body) {
  const name = `Sync ${tag}`
  const list = await api('GET', `/repos/${SLUG}/releases?per_page=100`)
  let rel = (list || []).find((r) => r.tag_name === tag)
  if (!rel) {
    log(`创建 Release ${tag}`)
    if (DRY) return null
    rel = await api('POST', `/repos/${SLUG}/releases`, {
      tag_name: tag,
      name,
      body,
      target_commitish: BRANCH,
      prerelease: false,
    })
  } else if (rel.name !== name || rel.body !== body) {
    log(`更新 Release ${tag} 的标题与正文`)
    if (!DRY) rel = await api('PATCH', `/repos/${SLUG}/releases/${rel.id}`, { tag_name: tag, name, body })
  } else {
    log(`Release ${tag} 已在位（正文一致）`)
  }
  return rel
}

/** 三件套：从 GitHub Release 原样下载，再传码云（保证两端 sha256 相同） */
async function uploadAssets(rel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bz-sync-gitee-'))
  const have = await api('GET', `/repos/${SLUG}/releases/${rel.id}/attach_files`)
  const byName = new Map((have || []).map((a) => [a.name, a]))
  let sent = 0
  for (const name of ['main.js', 'styles.css', 'manifest.json']) {
    const old = byName.get(name)
    if (old && !FORCE) {
      log(`跳过已有资产 ${name}`)
      continue
    }
    if (old && FORCE) {
      log(`删除旧附件 ${name}（#${old.id}）`)
      if (!DRY) await api('DELETE', `/repos/${SLUG}/releases/${rel.id}/attach_files/${old.id}`)
    }
    const file = path.join(dir, name)
    if (!fs.existsSync(file)) {
      log(`从 GitHub Release 下载 ${name}`)
      execFileSync(
        'gh',
        ['release', 'download', tag, '--repo', GH_SLUG, '--pattern', name, '--dir', dir, '--clobber'],
        { cwd: ROOT, stdio: 'inherit' },
      )
    }
    const bytes = fs.readFileSync(file)
    log(`上传 ${name}（${(bytes.length / 1024).toFixed(0)} KB）`)
    if (DRY) continue
    const fd = new FormData()
    fd.append('file', new Blob([bytes]), name)
    const res = await fetch(
      `${API}/repos/${SLUG}/releases/${rel.id}/attach_files`,
      { method: 'POST', headers: { Authorization: `token ${TOKEN}` }, body: fd },
    )
    if (!res.ok) throw new Error(`上传 ${name} 失败：${res.status} ${mask(await res.text()).slice(0, 200)}`)
    sent++
  }
  fs.rmSync(dir, { recursive: true, force: true })
  return sent
}

/**
 * 网盘镜像：发版产物再传一份到夸克网盘（脚本在 bz 主仓 scripts/push-quark.mjs）。
 * 找不到脚本就跳过——本仓公开，克隆下来没有 bz 主仓也不该在这里报错；
 * 失败只告警：GitHub / 码云才是用户拿到更新的主通道。
 */
function pushQuark(product = 'sync') {
  const bzRepo = process.env.BZ_REPO || 'D:/Obsidian/bz'
  const script = path.join(bzRepo, 'scripts', 'push-quark.mjs')
  if (!fs.existsSync(script)) {
    log(`没有找到 ${script}，跳过网盘镜像`)
    return
  }
  if (DRY) {
    log(`[dry-run] 将调用 push-quark.mjs --product=${product}`)
    return
  }
  try {
    execFileSync(process.execPath, [script, `--product=${product}`, `--version=${tag}`], { cwd: ROOT, stdio: 'inherit' })
  } catch {
    log(`夸克网盘没传成（不影响发版，可补跑：node D:/Obsidian/bz/scripts/push-quark.mjs --product=${product}`)
  }
}

const ghRel = githubRelease()

if (CODE_ONLY) {
  pushCode()
  log('完成（只推代码与 tag）')
} else {
  pushCode()
  const rel = await ensureRelease(ghRel.body)
  if (rel) {
    const sent = await uploadAssets(rel)
    log(`Release ${tag}：本次上传 ${sent} 个资产`)
    log(`https://gitee.com/${SLUG}/releases/tag/${tag}`)
  }
  pushQuark('sync')
}
