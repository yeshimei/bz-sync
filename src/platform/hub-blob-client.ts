/**
 * Hub H2 设备端 blob 客户端（不接 SyncEngine/UI/main；纯 TS，无 obsidian import）。
 *
 * - 上传：HEAD（已存在则跳过）→ POST /uploads → 分块 PATCH（Upload-Offset / Upload-Complete）→ 完成。
 *   断网/进程重试：重新 POST 同 size 取得同一 uploadId 与当前 offset，或处理 409 offset-mismatch（带当前 offset）继续；不重发已收块。
 * - 下载：GET（必要时 `Range: bytes=<received>-` 续传）→ 完整后校验 hubBlobId(envelope) 再用 H0 openHubBlob 解密；
 *   任何校验/解密失败抛 HubBlobClientError，绝不返回坏明文。
 * - 凭据只放 Authorization header；错误 message 只含本地/服务端 code 与 HTTP 状态，不含 token/明文/密文/URL。
 * - HTTP 由调用方注入：`createFetchHubBlobHttp()` 提供真实 fetch 适配；单测可注入假实现模拟断线。
 */
import {
  hubBlobId,
  openHubBlob,
  sealHubBlob,
  type HubDerivedKeys,
} from '../core/hub-crypto'
import { HUB_MAX_ENVELOPE_BYTES, isHubBlobId, isHubVaultId } from '../core/hub-protocol'

/** H2 服务端分块上限（与 hub/src/store.ts 的 HUB_CHUNK_BYTES 对齐；客户端只依赖协议常量，不 import 服务端包）。 */
const MAX_CHUNK_BYTES = 1024 * 1024
const DEFAULT_CHUNK_BYTES = 1024 * 1024
const DEFAULT_MAX_ATTEMPTS = 256
const DEFAULT_MAX_RETRIES = 8

export interface HubBlobHttpRequest {
  method: 'GET' | 'HEAD' | 'POST' | 'PATCH'
  url: string
  headers: Record<string, string>
  body?: Uint8Array
}

export interface HubBlobHttpResponse {
  status: number
  /** 响应头名统一小写；缺失即 undefined（适配器负责）。 */
  headers: Record<string, string | undefined>
  body: Uint8Array
}

export type HubBlobHttpFn = (request: HubBlobHttpRequest) => Promise<HubBlobHttpResponse>

/**
 * 把调用方传入的 fetch 实现（Node 测试传全局 fetch；Obsidian 侧 H3 传 requestUrl 适配 / 注入实现）
 * 适配为 HubBlobHttpFn。库内不直接引用 fetch 全局标识符（Obsidian lint 禁止；也便于隔离网络实现）。
 */
export function createFetchHubBlobHttp(fetchImpl: typeof fetch): HubBlobHttpFn {
  return async (request) => {
    const res = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body as unknown as BodyInit | undefined,
    })
    const headers: Record<string, string> = {}
    res.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value
    })
    const body = new Uint8Array(await res.arrayBuffer())
    return { status: res.status, headers, body }
  }
}

/** 客户端错误：只有 code/status/offset/retryAfterSec；message 不带响应体/凭据/明文/URL。 */
export class HubBlobClientError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly offset?: number,
    readonly retryAfterSec?: number,
  ) {
    super(`hub blob error: ${code}${status !== undefined ? ` (HTTP ${status})` : ''}`)
    this.name = 'HubBlobClientError'
  }
}

export interface HubBlobClient {
  readonly baseUrl: string
  readonly vaultId: string
  readonly deviceToken: string
  readonly http: HubBlobHttpFn
  /** 客户端愿用的最大分块（实际取 min(此值, 服务端 POST 返回的 chunkSize)） */
  readonly chunkSize: number
  /** 单次操作最多 HTTP 往返/循环次数（含重试与重新同步）；超过 → too-many-attempts */
  readonly maxAttempts: number
  /** 网络错误/断线后最多重试次数（含重新 POST 同步）；超过 → network-error */
  readonly maxRetries: number
}

export interface HubBlobClientOptions {
  baseUrl: string
  vaultId: string
  deviceToken: string
  http: HubBlobHttpFn
  chunkSize?: number
  maxAttempts?: number
  maxRetries?: number
}

export function createHubBlobClient(options: HubBlobClientOptions): HubBlobClient {
  if (typeof options.baseUrl !== 'string' || options.baseUrl.length === 0) {
    throw new HubBlobClientError('bad-options')
  }
  let parsed: URL
  try {
    parsed = new URL(options.baseUrl)
  } catch {
    throw new HubBlobClientError('bad-options')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new HubBlobClientError('bad-options')
  if (typeof options.vaultId !== 'string' || !isHubVaultId(options.vaultId)) {
    throw new HubBlobClientError('bad-options')
  }
  if (typeof options.deviceToken !== 'string' || options.deviceToken.length === 0) {
    throw new HubBlobClientError('bad-options')
  }
  if (typeof options.http !== 'function') throw new HubBlobClientError('bad-options')
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_BYTES
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_CHUNK_BYTES) {
    throw new HubBlobClientError('bad-options')
  }
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new HubBlobClientError('bad-options')
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw new HubBlobClientError('bad-options')
  return {
    baseUrl: options.baseUrl.replace(/\/+$/, ''),
    vaultId: options.vaultId,
    deviceToken: options.deviceToken,
    http: options.http,
    chunkSize,
    maxAttempts,
    maxRetries,
  }
}

export interface UploadHubBlobResult {
  blobId: string
  /** true = 本次通过 PATCH 上传完成；false = HEAD 发现已存在、或 POST 返回 exists（别处已完成）。 */
  uploaded: boolean
  size: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body))
  } catch {
    return undefined
  }
}

function getHeader(res: HubBlobHttpResponse, name: string): string | undefined {
  const direct = res.headers[name.toLowerCase()]
  if (direct !== undefined) return direct
  for (const [key, value] of Object.entries(res.headers)) {
    if (key.toLowerCase() === name.toLowerCase()) return value
  }
  return undefined
}

function parseNonNegInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined
  const n = Number(value.trim())
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

function errorFromResponse(res: HubBlobHttpResponse): HubBlobClientError {
  const json = decodeJson(res.body)
  const err = isRecord(json) && isRecord(json.error) ? json.error : undefined
  const code = typeof err?.code === 'string' && err.code.length > 0 ? err.code : `http-${res.status}`
  const offset =
    typeof err?.offset === 'number' && Number.isSafeInteger(err.offset) && err.offset >= 0
      ? err.offset
      : undefined
  const retryAfterSec =
    typeof err?.retryAfterSec === 'number' && Number.isFinite(err.retryAfterSec)
      ? err.retryAfterSec
      : undefined
  return new HubBlobClientError(code, res.status, offset, retryAfterSec)
}

function blobUrl(client: HubBlobClient, blobId: string): string {
  return `${client.baseUrl}/bz/v1/blobs/${blobId}`
}

function uploadsUrl(client: HubBlobClient, blobId: string): string {
  return `${blobUrl(client, blobId)}/uploads`
}

function uploadUrl(client: HubBlobClient, blobId: string, uploadId: string): string {
  return `${uploadsUrl(client, blobId)}/${uploadId}`
}

function authHeaders(client: HubBlobClient): Record<string, string> {
  return { authorization: `Bearer ${client.deviceToken}` }
}

function assertBlobId(blobId: unknown): asserts blobId is string {
  if (typeof blobId !== 'string' || !isHubBlobId(blobId)) throw new HubBlobClientError('bad-blob-id')
}

/**
 * 上传一段已经封好的 BZB1 envelope（opaque bytes；总大小 ≤ HUB_MAX_ENVELOPE_BYTES）。
 * - 先 HEAD：200 → 已存在，跳过上传（uploaded:false）。
 * - 否则 POST {size}：200 exists → 已完成；201 → uploadId/offset/chunkSize。
 * - 分块 PATCH；网络失败/404 会重新 POST（幂等）拿到当前 offset；409 offset-mismatch 按 error.offset 继续。
 * - 有界：maxAttempts 总循环、maxRetries 网络错误重试；服务端 offset 不前进（非末块）立即 no-progress。
 */
export async function uploadHubBlobEnvelope(
  client: HubBlobClient,
  envelope: Uint8Array,
): Promise<UploadHubBlobResult> {
  if (!(envelope instanceof Uint8Array)) throw new HubBlobClientError('bad-envelope')
  if (envelope.length > HUB_MAX_ENVELOPE_BYTES) throw new HubBlobClientError('blob-too-large')
  const total = envelope.length
  const blobId = hubBlobId(envelope)
  assertBlobId(blobId)
  const auth = authHeaders(client)
  let attempts = 0
  let retries = 0
  let uploadedAny = false
  const bump = (): void => {
    attempts += 1
    if (attempts > client.maxAttempts) throw new HubBlobClientError('too-many-attempts')
  }

  // 1) HEAD：已存在则直接返回；网络失败时跳过，靠 POST 的 exists 幂等结果（POST 在下面有重试）。
  bump()
  try {
    const head = await client.http({ method: 'HEAD', url: blobUrl(client, blobId), headers: { ...auth } })
    if (head.status === 200) return { blobId, uploaded: false, size: total }
    if (head.status !== 404) throw errorFromResponse(head)
  } catch (err) {
    if (!(err instanceof HubBlobClientError)) {
      retries += 1
      if (retries > client.maxRetries) throw new HubBlobClientError('network-error')
      // fall through to POST
    } else {
      throw err
    }
  }

  let uploadId: string | undefined
  let offset = 0
  let chunkSize = client.chunkSize

  while (true) {
    bump()
    if (uploadId === undefined) {
      // POST /uploads（幂等：同会话返回同一 uploadId 与当前 offset；已存在则 200 exists）
      let res: HubBlobHttpResponse
      try {
        res = await client.http({
          method: 'POST',
          url: uploadsUrl(client, blobId),
          headers: { ...auth, 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ size: total })),
        })
      } catch {
        retries += 1
        if (retries > client.maxRetries) throw new HubBlobClientError('network-error')
        continue
      }
      if (res.status === 200) {
        const json = decodeJson(res.body)
        if (isRecord(json) && json.exists === true) {
          return { blobId, uploaded: uploadedAny, size: total }
        }
        throw new HubBlobClientError('bad-response', res.status)
      }
      if (res.status !== 201) throw errorFromResponse(res)
      const json = decodeJson(res.body)
      if (!isRecord(json)) throw new HubBlobClientError('bad-response', res.status)
      const newUploadId = json.uploadId
      const newOffset = json.offset
      const newChunkSize = json.chunkSize
      if (typeof newUploadId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(newUploadId)) {
        throw new HubBlobClientError('bad-response', res.status)
      }
      if (
        typeof newOffset !== 'number' ||
        !Number.isSafeInteger(newOffset) ||
        newOffset < 0 ||
        newOffset > total
      ) {
        throw new HubBlobClientError('bad-response', res.status)
      }
      if (
        typeof newChunkSize !== 'number' ||
        !Number.isSafeInteger(newChunkSize) ||
        newChunkSize < 1 ||
        newChunkSize > MAX_CHUNK_BYTES
      ) {
        throw new HubBlobClientError('bad-response', res.status)
      }
      uploadId = newUploadId
      offset = newOffset
      chunkSize = Math.min(client.chunkSize, newChunkSize)
      continue
    }

    if (offset < 0 || offset > total) throw new HubBlobClientError('bad-response')
    const end = Math.min(total, offset + chunkSize)
    const chunk = envelope.subarray(offset, end)
    const complete = end === total
    const headers: Record<string, string> = {
      ...auth,
      'content-type': 'application/octet-stream',
      'upload-offset': String(offset),
    }
    if (complete) headers['upload-complete'] = '1'
    let res: HubBlobHttpResponse
    uploadedAny = true
    try {
      res = await client.http({
        method: 'PATCH',
        url: uploadUrl(client, blobId, uploadId),
        headers,
        body: chunk,
      })
    } catch {
      retries += 1
      if (retries > client.maxRetries) throw new HubBlobClientError('network-error')
      // 不知道服务端是否已收下这一块：重新 POST（幂等）取得当前 offset，不盲目重发。
      uploadId = undefined
      continue
    }

    if (res.status === 200) {
      const json = decodeJson(res.body)
      if (!isRecord(json)) throw new HubBlobClientError('bad-response', res.status)
      if (json.complete === true) {
        if (json.blobId !== blobId) throw new HubBlobClientError('bad-response', res.status)
        return { blobId, uploaded: true, size: total }
      }
      const next = json.offset
      if (
        typeof next !== 'number' ||
        !Number.isSafeInteger(next) ||
        next < offset ||
        next > total
      ) {
        throw new HubBlobClientError('bad-response', res.status)
      }
      if (next === offset && chunk.length > 0) throw new HubBlobClientError('no-progress')
      offset = next
      continue
    }
    if (res.status === 409) {
      const err = errorFromResponse(res)
      if (err.code !== 'offset-mismatch' || err.offset === undefined) throw err
      if (err.offset > total) throw new HubBlobClientError('bad-response', res.status)
      offset = err.offset
      continue
    }
    if (res.status === 404) {
      // 会话过期/被清理/服务端换了实例：重新 POST（幂等）——已存在则 exists，否则新会话 offset 0。
      uploadId = undefined
      continue
    }
    throw errorFromResponse(res)
  }
}

/** 封包 → 上传（不接引擎）：返回 blobId 与是否真的上传（HEAD 命中/别处已完成时为 false）。 */
export async function sealAndUploadHubBlob(
  client: HubBlobClient,
  vk: Uint8Array,
  plaintext: Uint8Array,
  options: { derived?: HubDerivedKeys } = {},
): Promise<{ blobId: string; uploaded: boolean }> {
  const sealed = await sealHubBlob(vk, client.vaultId, plaintext, options.derived)
  const uploaded = await uploadHubBlobEnvelope(client, sealed.bytes)
  if (uploaded.blobId !== sealed.blobId) throw new HubBlobClientError('bad-response')
  return { blobId: sealed.blobId, uploaded: uploaded.uploaded }
}

export interface DownloadHubBlobOptions {
  onProgress?: (received: number, total?: number) => void
}

function concatBytes(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/**
 * 下载原始密文 envelope（仅 magic 校验前的 bytes 级校验）：GET → 若响应被截断/断线，
 * 用 `Range: bytes=<received>-` 只取剩余部分；完整后校验 sha256(envelope) === blobId。
 * 不返回未通过 hash 校验的 bytes；错误只有 code/status。
 */
export async function fetchHubBlobEnvelope(
  client: HubBlobClient,
  blobId: string,
  options: DownloadHubBlobOptions = {},
): Promise<Uint8Array> {
  assertBlobId(blobId)
  const auth = authHeaders(client)
  let received = 0
  let total: number | undefined
  let attempts = 0
  let retries = 0
  const parts: Uint8Array[] = []
  const bump = (): void => {
    attempts += 1
    if (attempts > client.maxAttempts) throw new HubBlobClientError('too-many-attempts')
  }

  while (true) {
    bump()
    const headers: Record<string, string> = { ...auth }
    if (received > 0) headers.range = `bytes=${received}-`
    let res: HubBlobHttpResponse
    try {
      res = await client.http({ method: 'GET', url: blobUrl(client, blobId), headers })
    } catch {
      retries += 1
      if (retries > client.maxRetries) throw new HubBlobClientError('network-error')
      continue
    }
    if (res.status === 404) throw new HubBlobClientError('blob-missing', 404)
    if (res.status !== 200 && res.status !== 206) throw errorFromResponse(res)

    const contentLength = parseNonNegInt(getHeader(res, 'content-length'))
    if (res.status === 206) {
      const cr = getHeader(res, 'content-range') ?? ''
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr.trim())
      if (!match) throw new HubBlobClientError('bad-response', res.status)
      const start = Number(match[1])
      const end = Number(match[2])
      const size = Number(match[3])
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        !Number.isSafeInteger(size) ||
        start !== received ||
        end < start ||
        end >= size
      ) {
        throw new HubBlobClientError('bad-response', res.status)
      }
      if (total !== undefined && total !== size) throw new HubBlobClientError('bad-response', res.status)
      total = size
      const expected = end - start + 1
      if (contentLength !== undefined && contentLength !== expected) {
        throw new HubBlobClientError('bad-response', res.status)
      }
      if (res.body.length > expected) throw new HubBlobClientError('bad-response', res.status)
    } else {
      if (received > 0) {
        // 服务端忽略了 Range 并返回完整 200：长度必须自洽；丢弃已拼部分从 0 重新收（不做重复拼接）。
        if (contentLength !== undefined && total !== undefined && contentLength !== total) {
          throw new HubBlobClientError('bad-response', res.status)
        }
        parts.length = 0
        received = 0
      }
      if (contentLength !== undefined) {
        if (total !== undefined && total !== contentLength) {
          throw new HubBlobClientError('bad-response', res.status)
        }
        total = contentLength
      } else if (total === undefined) {
        total = res.body.length
      }
      if (res.body.length > total) throw new HubBlobClientError('bad-response', res.status)
    }

    if (res.body.length === 0) {
      if (total !== undefined && received === total) break
      throw new HubBlobClientError('bad-response', res.status)
    }
    parts.push(res.body)
    received += res.body.length
    options.onProgress?.(received, total)
    if (total !== undefined) {
      if (received > total) throw new HubBlobClientError('bad-response', res.status)
      if (received === total) break
    }
  }

  if (total === undefined || received !== total) throw new HubBlobClientError('bad-response')
  if (received > HUB_MAX_ENVELOPE_BYTES) throw new HubBlobClientError('blob-too-large')
  const envelope = concatBytes(parts, received)
  if (hubBlobId(envelope) !== blobId) throw new HubBlobClientError('blob-hash-mismatch')
  return envelope
}

/**
 * 下载 + 整段校验 + H0 解密。任何 hash 不符 / 截断 / 错 VK / 篡改 → HubBlobClientError
 * （blob-hash-mismatch / blob-missing / blob-decrypt-failed 等），绝不返回坏明文。
 */
export async function downloadHubBlob(
  client: HubBlobClient,
  vk: Uint8Array,
  blobId: string,
  options: DownloadHubBlobOptions & { derived?: HubDerivedKeys } = {},
): Promise<Uint8Array> {
  const envelope = await fetchHubBlobEnvelope(client, blobId, options)
  try {
    return await openHubBlob(vk, client.vaultId, envelope, options.derived)
  } catch {
    throw new HubBlobClientError('blob-decrypt-failed')
  }
}
