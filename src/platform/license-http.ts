/* ============================================================
 * 授权 / 在线资源的 HTTP 封装（src/platform/license-http.ts）
 *
 * 这是 license / data 各模块唯一允许碰 obsidian 网络层的地方：
 * 统一 15s 超时、2 次退避重试（300ms / 900ms）、AbortController 收口。
 * 上层模块拿到的是归一化后的 { status, json, text, headers }，
 * 通道异常返回 null，由调用方折算 offline / 失败。
 *
 * Obsidian 1.14：只用 requestUrl（移动端可用）；不引入 fetch / axios。
 * ============================================================ */

import { requestUrl } from 'obsidian'

export const HTTP_TIMEOUT_MS = 15_000
export const HTTP_RETRY_COUNT = 2
const RETRY_BACKOFF_MS = [300, 900]

export interface HttpResponse {
  status: number
  json: unknown
  text: string
  headers: Record<string, string>
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function offline(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false
  } catch {
    return false
  }
}

async function requestOnce(
  url: string,
  method: 'GET' | 'POST',
  body: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<HttpResponse> {
  const controller = new AbortController()
  let timer: number | null = null
  try {
    /* requestUrl 不接受 signal：超时靠 Promise.race 掐断等待，
       AbortController 在结束时统一 abort 收口，避免句柄残留。 */
    const req = requestUrl({
      url,
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    })
    const timeout = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => {
        controller.abort()
        reject(new Error('request timeout'))
      }, timeoutMs)
    })
    const res = await Promise.race([req, timeout])
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(res.headers ?? {})) {
      if (typeof v === 'string') headers[k] = v
    }
    return { status: res.status, json: res.json, text: res.text, headers }
  } finally {
    if (timer !== null) window.clearTimeout(timer)
    controller.abort()
  }
}

/**
 * 带超时与退避重试的请求。
 * 网络层异常 / 超时 / 非 2xx 都不抛：非 2xx 也把响应带回去给调用方分类；
 * 只有通道彻底不可用（含离线）才返回 null。
 */
async function requestWithRetry(
  url: string,
  method: 'GET' | 'POST',
  body: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<HttpResponse | null> {
  if (offline()) return null
  let lastError: unknown = null
  for (let attempt = 0; attempt <= HTTP_RETRY_COUNT; attempt++) {
    try {
      return await requestOnce(url, method, body, timeoutMs)
    } catch (error) {
      lastError = error
      if (attempt < HTTP_RETRY_COUNT) {
        await sleep(RETRY_BACKOFF_MS[attempt] ?? 900)
      }
    }
  }
  void lastError
  return null
}

/** GET 归一化封装；通道不可达返回 null */
export async function httpGet(url: string, timeoutMs: number = HTTP_TIMEOUT_MS): Promise<HttpResponse | null> {
  return requestWithRetry(url, 'GET', undefined, timeoutMs)
}

/** POST 归一化封装；通道不可达返回 null */
export async function httpPost(
  url: string,
  body: Record<string, unknown>,
  timeoutMs: number = HTTP_TIMEOUT_MS,
): Promise<HttpResponse | null> {
  return requestWithRetry(url, 'POST', body, timeoutMs)
}

/** 通道失败的归类：明确断网 → offline，其余（超时 / 域名不可达 / 被墙）→ timeout */
function transportFailure(): Error {
  return new Error(offline() ? 'offline' : 'timeout')
}

/**
 * 实现 license-api 的 LicenseApiHttp 接口（平台层注入用）。
 * 通道彻底不可用时抛错（message = offline / timeout），由 license-api 归一成
 * `{ ok:false, error:'offline'|'timeout' }`——与 bz Reader 的错误分类口径一致。
 */
export function createLicenseApiHttp() {
  return {
    async get(url: string, timeoutMs: number) {
      const res = await httpGet(url, timeoutMs)
      if (!res) throw transportFailure()
      return { status: res.status, json: res.json }
    },
    async post(url: string, body: Record<string, unknown>, timeoutMs: number) {
      const res = await httpPost(url, body, timeoutMs)
      if (!res) throw transportFailure()
      return { status: res.status, json: res.json }
    },
  }
}

/** 纯文本通道：配置 / 名单 / 更新日志 / 支持者 / 更新检查共用，返回正文或 null */
export function createTextHttp() {
  return async (url: string, timeoutMs: number): Promise<string | null> => {
    const res = await httpGet(url, timeoutMs)
    return res?.text ?? null
  }
}
