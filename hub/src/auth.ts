/**
 * Hub H1 认证与限速小件：令牌哈希/生成、设备 id 校验、固定窗口限速器。
 * 纯 Node 内置（node:crypto），零 npm 依赖；不碰文件系统、不碰 HTTP。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Platform } from '../../src/core/types'

/** 设备 id：与 H0 proof 规则一致不收 `|`，且限制为 URL path 安全的字符集（1–128）。 */
export const HUB_DEVICE_ID_MAX_LENGTH = 128
/** 管理员令牌至少 32 字符（高熵随机串；env 注入时校验）。 */
export const HUB_ADMIN_TOKEN_MIN_LENGTH = 32

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

/** 32 字节随机 base64url（无填充，43 字符） */
export function generateToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashToken(token: string): string {
  return sha256Hex(Buffer.from(token, 'utf8'))
}

/** 恒定时比较两个 64 位小写 hex 的 sha256；格式不对直接 false。 */
export function timingSafeHexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

/** 恒定时比较两个 UTF-8 字符串（长度不同直接 false；邀请 proof 用）。 */
export function timingSafeUtf8Equal(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * 管理员令牌：32..4096 个可见非空白 ASCII（0x21..0x7e）。
 * 与 HTTP `Authorization: Bearer <token>` 语法一致（bearerToken 用 `[^\s]+`）；含空格/制表/控制字符的 env 启动即失败。
 */
export function isValidAdminToken(token: unknown): token is string {
  return typeof token === 'string' && /^[\x21-\x7e]{32,4096}$/.test(token)
}

/** 危险的对象键名（`Object.prototype` 自带属性 + `__proto__`/`prototype`/`constructor`）：不能当设备 id / 邀请 id / 映射键。 */
const RESERVED_OBJECT_KEYS: ReadonlySet<string> = new Set([
  ...Object.getOwnPropertyNames(Object.prototype),
  '__proto__',
  'prototype',
  'constructor',
])

/** 供输入校验与 own-property 防御用：保留键名显式拒绝，不依赖调用方是否用 Map/null-prototype。 */
export function isReservedKey(value: string): boolean {
  return RESERVED_OBJECT_KEYS.has(value)
}

/** H3 commitId：16..128 个 `[A-Za-z0-9_-]`（允许 UUID / 随机 hex / base64url），拒绝保留键名。 */
export function isValidCommitId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9_-]{16,128}$/.test(value) &&
    !isReservedKey(value)
  )
}

export function isValidDeviceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9_.:-]{1,128}$/.test(value) &&
    value !== '.' &&
    value !== '..' &&
    !isReservedKey(value)
  )
}

export function isPlatform(value: unknown): value is Platform {
  return value === 'desktop' || value === 'mobile'
}

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  /** allowed=false 时：到窗口重置还需多少秒（≥1） */
  retryAfterSec: number
}

/**
 * 固定窗口限速（进程内）。每个 key 在 `windowMs` 内最多 `limit` 次；
 * 窗口从该 key 的第一次尝试开始。时钟由调用方注入，便于测试。
 */
export const DEFAULT_RATE_LIMIT_MAX_BUCKETS = 10_000

/**
 * 固定窗口限速（进程内）。每个 key 在 `windowMs` 内最多 `limit` 次；
 * 窗口从该 key 的第一次尝试开始。
 * 桶内存有界：新建 key 前若已达 maxBuckets，先 prune 过期桶，仍满则淘汰窗口最早（最旧）的桶。
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxBuckets: number = DEFAULT_RATE_LIMIT_MAX_BUCKETS,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('bad-rate-limit')
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error('bad-rate-window')
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) throw new Error('bad-rate-buckets')
  }

  get size(): number {
    return this.buckets.size
  }

  private makeRoom(now: number): void {
    if (this.buckets.size < this.maxBuckets) return
    this.prune(now)
    if (this.buckets.size < this.maxBuckets) return
    let oldestKey: string | undefined
    let oldestStart = Number.POSITIVE_INFINITY
    for (const [key, bucket] of this.buckets) {
      if (bucket.windowStart < oldestStart) {
        oldestStart = bucket.windowStart
        oldestKey = key
      }
    }
    if (oldestKey !== undefined) this.buckets.delete(oldestKey)
  }

  consume(key: string, now: number): RateLimitResult {
    const bucket = this.buckets.get(key)
    if (!bucket || now < bucket.windowStart || now >= bucket.windowStart + this.windowMs) {
      const hadBucket = bucket !== undefined
      if (!hadBucket) this.makeRoom(now)
      this.buckets.set(key, { windowStart: now, count: 1 })
      return { allowed: true, remaining: this.limit - 1, retryAfterSec: 0 }
    }
    if (bucket.count >= this.limit) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((bucket.windowStart + this.windowMs - now) / 1000),
      )
      return { allowed: false, remaining: 0, retryAfterSec }
    }
    bucket.count += 1
    return { allowed: true, remaining: this.limit - bucket.count, retryAfterSec: 0 }
  }

  reset(): void {
    this.buckets.clear()
  }

  /** 清掉已过窗口的 key（长期运行防内存增长）；返回删除数量。 */
  prune(now: number): number {
    let removed = 0
    for (const [key, bucket] of this.buckets) {
      if (now >= bucket.windowStart + this.windowMs) {
        this.buckets.delete(key)
        removed += 1
      }
    }
    return removed
  }
}
