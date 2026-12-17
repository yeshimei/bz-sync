/**
 * 直连存储用的原始 HTTP 抽象：任意 method + 二进制 body。
 * 不直接依赖 Obsidian requestUrl —— 由 app 注入（桌面/移动走原生网络栈，绕过浏览器 CORS），
 * 测试注入假的 RawHttpFn。它与 core 的 HttpFn（LAN POST + JSON 文本）是两条独立的缝。
 */

export type RawHttpBody = string | ArrayBuffer | Uint8Array

export interface RawHttpRequest {
  url: string
  /** 不限定大写：WebDAV 需要 PROPFIND / MKCOL 等非 REST 方法，调用方保持服务端要求的大小写 */
  method: string
  headers?: Record<string, string>
  body?: RawHttpBody
  /** 可选；调用方没在 headers 里写 Content-Type 时由底层映射到 contentType */
  contentType?: string
}

export interface RawHttpResponse {
  status: number
  /** 响应头；键的大小写随底层，调用方用大小写不敏感的方式取 */
  headers: Record<string, string>
  /** 已读完整的响应体（二进制）；无响应体时为空数组 */
  bytes: Uint8Array
}

/** 返回最终响应（跟随重定向由底层处理，如 Obsidian requestUrl 的默认行为）；传输失败用 reject 表达 */
export type RawHttpFn = (request: RawHttpRequest) => Promise<RawHttpResponse>
