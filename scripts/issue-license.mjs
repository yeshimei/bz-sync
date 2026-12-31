#!/usr/bin/env node
/**
 * 签一枚 bz sync 激活码。
 *
 *   node scripts/issue-license.mjs --id BZS-2026-0001 --name 张三
 *   node scripts/issue-license.mjs --id BZS-2026-0002 --days 365
 *   node scripts/issue-license.mjs --id BZS-2026-0003 --plan trial
 *
 * 参数：
 *   --id      码号，`BZS-YYYY-NNNN`（必填）
 *   --name    收货人 / 备注名（可选，写进码里，激活后显示在设置页）
 *   --days    有效天数；不填 = 永久
 *   --plan    lifetime（默认）/ year / trial
 *   --prefix  BZS2（默认，本插件）；其它前缀需要对应私钥，本脚本不签
 *   --product sync（默认）
 *   --json    只输出激活码本身（方便脚本接）
 *
 * 私钥在私有目录（默认 D:\Obsidian\bz-private\bz-sync\keys\bzs-private.pem），
 * 由 `gen-keys.mjs` 生成，永不提交。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createSign } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const defaultPrivatePath = process.env.BZ_SYNC_PRIVATE_KEY
  || join('D:', 'Obsidian', 'bz-private', 'bz-sync', 'keys', 'bzs-private.pem')

const argv = process.argv.slice(2)
const arg = (n) => {
  const i = argv.indexOf('--' + n)
  return i >= 0 ? argv[i + 1] : undefined
}
const jsonOnly = argv.includes('--json')
const fail = (message) => {
  console.error(message)
  process.exit(1)
}

const product = (arg('product') || 'sync').toLowerCase()
if (product !== 'sync') fail(`本脚本只签 sync（收到 --product ${product}）`)

const privatePath = arg('key') || defaultPrivatePath
if (!existsSync(privatePath)) fail(`找不到私钥：${privatePath}\n先跑 node scripts/gen-keys.mjs`)

const id = (arg('id') ?? '').trim().toUpperCase()
if (!/^BZS-\d{4}-\d{4}$/.test(id)) fail('--id 必填，形如 BZS-2026-0001')

const prefix = (arg('prefix') ?? 'BZS2').toUpperCase()
if (prefix !== 'BZS2') fail('本脚本只签 BZS2；赞助人 / 专属定制码由 bz Reader 的私钥签')

const plan = (arg('plan') ?? 'lifetime').trim()
if (!['lifetime', 'year', 'trial'].includes(plan)) fail('--plan 只能是 lifetime / year / trial')

const daysText = arg('days')
let exp = 0
if (daysText !== undefined) {
  const days = Number(daysText)
  if (!Number.isFinite(days) || days <= 0) fail('--days 要是一个正数')
  exp = Date.now() + Math.round(days) * 24 * 60 * 60 * 1000
}

const payload = { v: 2, id, plan }
const name = (arg('name') ?? '').trim()
if (name !== '') payload.name = name
if (exp > 0) payload.exp = exp

const b64url = (buf) =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
const signer = createSign('sha256')
signer.update(bytes)
const der = signer.sign({ key: readFileSync(privatePath, 'utf8'), dsaEncoding: 'der' })

/** DER 的 ECDSA 签名 → P1363 裸格式（r||s 各 32 字节），插件侧只认后者 */
function derToP1363(sig) {
  let at = 2
  const readInt = () => {
    const len = sig[at + 1] ?? 0
    const val = sig.subarray(at + 2, at + 2 + len)
    at += 2 + len
    const out = Buffer.alloc(32)
    let start = 0
    while (start < val.length && val[start] === 0) start += 1
    val.copy(out, 32 - (val.length - start), start)
    return out
  }
  return Buffer.concat([readInt(), readInt()])
}

const code = `${prefix}.${b64url(bytes)}.${b64url(derToP1363(der))}`

if (jsonOnly) {
  console.log(code)
} else {
  console.log('码号：', id)
  if (name !== '') console.log('署名：', name)
  console.log('类型：', plan, exp > 0 ? `（到 ${new Date(exp).toISOString().slice(0, 10)}）` : '（永久）')
  console.log('')
  console.log(code)
  console.log('')
}
