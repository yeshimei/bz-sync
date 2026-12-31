#!/usr/bin/env node
/**
 * 生成 bz sync 自己的激活码密钥对（ECDSA P-256）。
 *
 * 一次性动作：跑一次，把打印出来的公钥填进 `src/license/verify.ts` 的
 * `PUBKEY_SPKI_B64`；私钥留在私有目录，不进任何 git 仓库。
 *
 * 私钥丢了 = 以后签不了新码，老码仍能用（公钥没变）；私钥泄露 = 谁都能签码。
 *
 * 用法：
 *   node scripts/gen-keys.mjs                 # 缺私钥时生成，写入默认私有路径
 *   node scripts/gen-keys.mjs --check        # 只读取现有私钥并打印公钥，不写文件
 *   node scripts/gen-keys.mjs --force        # 已有私钥时覆盖（会让所有旧码失效）
 *   node scripts/gen-keys.mjs --out <pem>    # 覆盖私钥输出路径
 *
 * 默认私钥路径：D:\Obsidian\bz-private\bz-sync\keys\bzs-private.pem
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { generateKeyPairSync, createPublicKey, createPrivateKey } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')

const argv = process.argv.slice(2)
const arg = (n) => {
  const i = argv.indexOf('--' + n)
  return i >= 0 ? argv[i + 1] : undefined
}
const CHECK = argv.includes('--check')
const FORCE = argv.includes('--force')

const product = (arg('product') || 'sync').toLowerCase()
if (product !== 'sync') {
  console.error(`本脚本只支持 --product sync（收到 ${product}）`)
  process.exit(1)
}

const defaultOut = process.env.BZ_SYNC_PRIVATE_KEY
  || join('D:', 'Obsidian', 'bz-private', 'bz-sync', 'keys', 'bzs-private.pem')
const privatePath = arg('out') || defaultOut

function spkiFromPem(pem) {
  const pub = createPublicKey(createPrivateKey(pem))
  return pub.export({ type: 'spki', format: 'der' }).toString('base64')
}

if (CHECK) {
  if (!existsSync(privatePath)) {
    console.error(`✗ 找不到私钥：${privatePath}`)
    process.exit(1)
  }
  console.log(spkiFromPem(readFileSync(privatePath, 'utf8')))
  process.exit(0)
}

if (existsSync(privatePath) && !FORCE) {
  console.error(`私钥已存在：${privatePath}`)
  console.error('要重新生成（会让所有旧激活码失效）请加 --force')
  process.exit(1)
}

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

mkdirSync(dirname(privatePath), { recursive: true })
writeFileSync(privatePath, pem, { mode: 0o600 })

console.log('私钥已写入：', privatePath)
console.log('')
console.log('把下面这行公钥填进 src/license/verify.ts 的 PUBKEY_SPKI_B64：')
console.log('')
console.log(spki)
console.log('')
