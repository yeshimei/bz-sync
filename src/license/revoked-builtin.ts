/* ============================================================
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
export const BUILTIN_REVOKED_UPDATED_AT = 0

/** 内置名单覆盖的激活码 id（大写） */
export const BUILTIN_REVOKED_IDS: readonly string[] = []

/** 内置名单覆盖的完整激活码哈希前缀（sha256 前 16 位，小写） */
export const BUILTIN_REVOKED_HASHES: readonly string[] = []
