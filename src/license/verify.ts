/**
 * bz sync 激活码（纯核心，不 import obsidian）。
 *
 * 格式 `BZS2.<base64url(payload)>.<base64url(sig)>`：
 *   payload = UTF-8 JSON `{ v: 1|2, id?, name?, patron?, plan?, exp? }`
 *   exp 是毫秒时间戳，缺省 / 0 = 永久；
 *   sig = ECDSA P-256 + SHA-256，IEEE-P1363 裸格式（r||s 各 32 字节）。
 *
 * 验签离线：公钥内嵌在包里。停用名单核对、在线核对、宽限判定另走
 * entitlement / revoked / license-api，与这里的签名验证分开。
 *
 * 前缀与密钥对各家独立：
 *   BZS* —— bz sync 自己签的码，只在本插件有效；
 *   BZR* —— bz Reader 签的赞助人 / 专属定制码，`payload.patron === true`
 *           时本插件也认（这是唯一跨插件的口子）。
 *
 * 公钥随包发布；私钥只留在本地，绝不进仓库 / 测试 / 文档 / 日志。
 * 测试通过 `setVerifyPublicKeysForTest` 在运行时注入临时公钥，私钥只在内存。
 */

/** ECDSA P-256 公钥（SPKI DER 的 base64），bz sync 自有码的验签公钥。 */
export const PUBKEY_SPKI_B64 =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1VGNH81IOxpL9zFdYqySMUwWHogiDOogw/NZFVgt/57cK+uwaKuXyKkPyzsPfeIeXLP/YSY79WlfJ/qP8D+y8w=='

/** bz Reader 的公钥：只用来验它签发的赞助人 / 专属定制码（跨插件口子）。 */
export const READER_PUBKEY_SPKI_B64 =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEDlauLuKMfRhggbifaU3QcR1R+gX7518ibeYfPeyFzLYcQesrjY0vViS/SukngZqMZDPwBbebtPoGqw/pLJRnxg=='

/**
 * 测试专用公钥注入点。
 *
 * 生产代码永不调用；测试在运行时注入临时公钥，私钥只留在内存。
 * 这样验签核心路径能被真正测到，仓库与 Git 历史里也不需要存放测试私钥。
 */
let testLocalPubB64: string | null = null
let testReaderPubB64: string | null = null

export function setVerifyPublicKeysForTest(local?: string | null, reader?: string | null): void {
  testLocalPubB64 = local ?? null
  testReaderPubB64 = reader ?? null
}

export function resetVerifyPublicKeysForTest(): void {
  testLocalPubB64 = null
  testReaderPubB64 = null
}

export type LicensePlan = 'lifetime' | 'year' | 'trial'

export interface LicensePayload {
  v: 1 | 2
  id?: string
  name?: string
  /** 赞助人 / 专属定制标记：Reader 的码带它才能在本插件激活 */
  patron?: boolean
  plan?: LicensePlan
  exp?: number
}

/** 验签失败的原因分类；给上层挑话术用，不直接印给用户 */
export type LicenseFail =
  | 'empty'
  | 'format'
  | 'no-pubkey'
  | 'invalid'
  | 'expired'
  | 'scope'
  | 'env-error'

export interface LicenseCheck {
  ok: boolean
  reason?: LicenseFail
  payload?: LicensePayload
}

/** base64url → 字节。停用名单验签也用它，只留一份实现。 */
export function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4))
  const bin = atob(b64 + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export interface ParsedLicense {
  /** 决定用哪把公钥验：BZS* 是本地，BZR* 是 Reader 的通用码 */
  prefix: string
  payloadBytes: Uint8Array
  sig: Uint8Array
  payload: LicensePayload
}

const PREFIXES = new Set(['BZS1', 'BZS2', 'BZR1', 'BZR2'])

export function parseLicense(code: string): ParsedLicense | null {
  const parts = code.trim().split('.')
  if (parts.length !== 3) return null
  const prefix = parts[0] ?? ''
  if (!PREFIXES.has(prefix)) return null
  try {
    const payloadBytes = b64urlToBytes(parts[1] ?? '')
    const sig = b64urlToBytes(parts[2] ?? '')
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as LicensePayload
    if (payload?.v !== 1 && payload?.v !== 2) return null
    return { prefix, payloadBytes, sig, payload }
  } catch {
    return null
  }
}

function spkiToCryptoKey(spki: ArrayBuffer): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'spki',
    spki,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  )
}

function spkiBytes(b64: string): ArrayBuffer {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer
}

/**
 * 用发行方公钥验一段任意字节的签名（P1363 裸格式 r||s）。
 *
 * 停用名单复用它：名单是公开文件，必须验签，否则代理 / 机场塞一份假名单
 * 就能把所有付费用户打回基础版——那是比盗版更糟的事故。
 * 验签环境异常一律返回 false：「验不了」不能当成「验过了」。
 */
export async function verifySignedBytes(
  bytes: Uint8Array,
  sig: Uint8Array,
  pubB64?: string,
): Promise<boolean> {
  const pub = pubB64 ?? testLocalPubB64 ?? PUBKEY_SPKI_B64
  if (!pub) return false
  try {
    const key = await spkiToCryptoKey(spkiBytes(pub))
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      new Uint8Array(sig).buffer,
      new Uint8Array(bytes).buffer,
    )
  } catch {
    return false
  }
}

/** 验一枚激活码。任何一步不过都给原因，不抛。 */
export async function verifyLicense(code: string, now: number = Date.now()): Promise<LicenseCheck> {
  if (!code.trim()) return { ok: false, reason: 'empty' }

  const parsed = parseLicense(code)
  if (!parsed) return { ok: false, reason: 'format' }

  const fromReader = parsed.prefix === 'BZR1' || parsed.prefix === 'BZR2'
  const pub = fromReader
    ? (testReaderPubB64 ?? READER_PUBKEY_SPKI_B64)
    : (testLocalPubB64 ?? PUBKEY_SPKI_B64)
  if (!pub) return { ok: false, reason: 'no-pubkey' }

  try {
    const key = await spkiToCryptoKey(spkiBytes(pub))
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      new Uint8Array(parsed.sig).buffer,
      new Uint8Array(parsed.payloadBytes).buffer,
    )
    if (!ok) return { ok: false, reason: 'invalid' }

    /* Reader 的码只对「赞助人 / 专属定制」开口子：普通高级版码仍各自激活。
       用 Reader 私钥签的普通码把前缀改成 BZS2 也过不了——公钥跟着前缀走。 */
    if (fromReader && parsed.payload.patron !== true) {
      return { ok: false, reason: 'scope' }
    }

    const exp = parsed.payload.exp ?? 0
    if (exp && now > exp) return { ok: false, reason: 'expired', payload: parsed.payload }

    return { ok: true, payload: parsed.payload }
  } catch {
    return { ok: false, reason: 'env-error', payload: parsed.payload }
  }
}

/** 这枚码是不是试用码。只有试用码受「必须最新版」约束。 */
export function isTrialCode(payload: LicensePayload | null | undefined): boolean {
  return payload?.plan === 'trial'
}

/**
 * 激活码脱敏：只留前 4 后 4，中间用省略号代替。
 *
 * 日志、诊断、快照、工作台 / 岛上卡片一律只准用这一份脱敏后的串，
 * 原文不得离开 entitlement / license-api 内部。
 */
export function maskLicenseCode(code: string): string {
  const raw = String(code ?? '').trim()
  if (!raw) return ''
  if (raw.length <= 8) return '••••'
  return `${raw.slice(0, 4)}…${raw.slice(-4)}`
}
