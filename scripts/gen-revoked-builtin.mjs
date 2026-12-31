#!/usr/bin/env node
/**
 * 把 docs/revoked.json 烧进 src/license/revoked-builtin.ts（离线快照）。
 *
 * 用途：新用户离线首启时，插件还没拉到线上名单，内置快照兜底——
 * 已被封的码贴不回来。线上名单到手后以线上为准（闸门在 revoked.ts 里）。
 *
 * 用法：
 *   node scripts/gen-revoked-builtin.mjs            # 读 docs/revoked.json 生成快照
 *   node scripts/gen-revoked-builtin.mjs --check   # 只比对快照是否与名单一致，不写文件
 *
 * 注意：本脚本会重写 src/license/revoked-builtin.ts；发版前由发版流程调用，
 * 日常开发不要跑。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const docPath = join(REPO, 'docs', 'revoked.json')
const targetPath = join(REPO, 'src', 'license', 'revoked-builtin.ts')

const args = process.argv.slice(2)
const check = args.includes('--check')

if (!existsSync(docPath)) {
  console.error('找不到 docs/revoked.json')
  process.exit(1)
}
const doc = JSON.parse(readFileSync(docPath, 'utf8'))
const ids = [...new Set((doc.ids ?? []).map((x) => String(x).trim().toUpperCase()))].sort()
const hashes = [...new Set((doc.hashes ?? []).map((x) => String(x).trim().toLowerCase()))].sort()
const updatedAt = Number(doc.updatedAt) || 0

const source = `/* ============================================================
 * 停用名单内置兜底（src/license/revoked-builtin.ts，纯核心）
 *
 * 包里带一份刚打包时的停用名单：三条源都拉不到时，至少用这份兜底
 * 挡住「刚被作者停用的那几枚」。正常运行时以在线名单为准；这份只在
 * 离线 / 清单拉取失败时兜底。
 *
 * 这份快照由 scripts/gen-revoked-builtin.mjs 在发版时从服务端名单生成
 * （本插件不跑该脚本，脚本属于作者侧工具）。字段口径与在线名单一致：
 *   ids   —— 激活码 payload.id 大写（新码按 id 匹配）
 *   hashes—— 完整激活码 sha256 前 16 位（旧码没有 id，按哈希匹配）
 *
 * 空表是安全默认：内置兜底为空时，不拦任何码，等在线名单；
 * 不允许在这里手写真实激活码。
 * ============================================================ */

/** 这份快照对应的在线名单版本号（毫秒时间戳；0 = 空快照） */
export const BUILTIN_REVOKED_UPDATED_AT = ${updatedAt}

/** 内置名单覆盖的激活码 id（大写） */
export const BUILTIN_REVOKED_IDS: readonly string[] = ${JSON.stringify(ids, null, 2)}

/** 内置名单覆盖的完整激活码哈希前缀（sha256 前 16 位，小写） */
export const BUILTIN_REVOKED_HASHES: readonly string[] = ${JSON.stringify(hashes, null, 2)}
`

if (check) {
  if (!existsSync(targetPath)) {
    console.error('✗ 快照文件不存在：src/license/revoked-builtin.ts')
    process.exit(1)
  }
  const cur = readFileSync(targetPath, 'utf8')
  if (cur !== source) {
    console.error('✗ 内置快照与 docs/revoked.json 不一致；跑 `node scripts/gen-revoked-builtin.mjs` 重生成')
    process.exit(1)
  }
  console.log('✓ 内置快照与线上名单一致')
  process.exit(0)
}

writeFileSync(targetPath, source, 'utf8')
console.log(`✓ 已重写 src/license/revoked-builtin.ts（${ids.length} 个码号 / ${hashes.length} 个摘要，版本 ${updatedAt}）`)
