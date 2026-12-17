/**
 * 同步客户端：手机 / 另一台电脑用它连服务端。
 * 传输走 Obsidian 的 requestUrl（不受 CORS 限制），请求体统一加密。
 */
import { fromBase64, toBase64, utf8Encode } from '../core/bytes'
import { keyFromToken, openValue, randomHex, sealValue } from '../core/crypto'
import {
  createPairKeyPair,
  derivePairSecret,
  makePairProof,
  pairAuthKeyForCode,
  pairAuthKeyForSecret,
  pairSessionKey,
  pairTranscript,
} from '../core/pair-crypto'
import { sha256 } from '../core/hash'
import { normalizeErrorCode } from '../core/diagnosis'
import { CHUNK_BYTES, type Manifest, type Platform } from '../core/types'
import type { PairHelloResponse, PairRequest, PairResponse } from '../core/protocol'

export interface HttpRequest {
  url: string
  method: 'POST'
  headers: Record<string, string>
  body: string
}

export interface HttpResponse {
  status: number
  text: string
}

export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>

export interface BaseClientOptions {
  address: string
  token: string
  deviceId: string
  deviceName: string
  platform: Platform
  encryption: boolean
  timeoutMs?: number
  maxChunk?: number
}

export interface ClientOptions extends BaseClientOptions {
  http: HttpFn
}

export class SyncHttpError extends Error {
  code: string
  status: number
  constructor(code: string, status = 0) {
    super(code)
    this.code = code
    this.status = status
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new SyncHttpError('timeout')), ms)
    promise.then(
      (value) => {
        window.clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        window.clearTimeout(timer)
        reject(error instanceof SyncHttpError ? error : new SyncHttpError('network'))
      },
    )
  })
}

async function postJson(
  http: HttpFn,
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  const res = await withTimeout(http({ url, method: 'POST', headers, body }), timeoutMs)
  return { status: res.status, text: res.text }
}

function endpoint(address: string): string {
  const base = address.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')
  return `http://${base}/api`
}

/** 非 2xx 响应优先保留对端 JSON 里的 error 码；没有错误体才退回 HTTP 状态。 */
function errorFromResponse(res: { status: number; text: string }, fallback: string): SyncHttpError {
  let code = ''
  try {
    const parsed = JSON.parse(res.text) as { error?: unknown }
    if (typeof parsed.error === 'string' && parsed.error) code = parsed.error
  } catch {
    /* 不是 JSON：按状态归类 */
  }
  if (!code) code = res.status === 403 ? fallback : `http-${res.status}`
  return new SyncHttpError(code, res.status)
}

/** 配对：ECDH 保护令牌，六位码/二维码秘密只做 HMAC 证明。 */
export async function pairWithPeer(opts: {
  address: string
  code: string
  /** 二维码里的高熵秘密；有它时不再用六位码 */
  secret?: string
  deviceId: string
  deviceName: string
  platform: Platform
  encryption: boolean
  http: HttpFn
  timeoutMs?: number
  expectedDeviceId?: string
}): Promise<{
  token: string
  peerId: string
  deviceId: string
  deviceName: string
  platform: Platform
}> {
  const timeout = opts.timeoutMs ?? 15_000
  const helloText = await postJson(
    opts.http,
    endpoint(opts.address),
    { 'Content-Type': 'text/plain; charset=utf-8' },
    JSON.stringify({ op: 'pair-hello', protocol: 2 }),
    timeout,
  )
  if (helloText.status !== 200) throw errorFromResponse(helloText, 'pair-failed')
  let hello: PairHelloResponse & { error?: string }
  try {
    hello = JSON.parse(helloText.text) as PairHelloResponse & { error?: string }
  } catch {
    throw new SyncHttpError('not-bz-sync', helloText.status)
  }
  if (!hello.ok) throw new SyncHttpError(hello.error || 'pair-hello-failed')
  if (hello.protocol !== 2) throw new SyncHttpError('protocol-mismatch')
  if (opts.expectedDeviceId && hello.deviceId && hello.deviceId !== opts.expectedDeviceId) {
    throw new SyncHttpError('pair-device-mismatch')
  }

  const authMode: 'code' | 'qr' = opts.secret ? 'qr' : 'code'
  const authKey = authMode === 'qr'
    ? await pairAuthKeyForSecret(opts.secret!)
    : await pairAuthKeyForCode(opts.code)
  const keys = await createPairKeyPair()
  const transcript = pairTranscript({
    pairId: hello.pairId,
    salt: hello.salt,
    serverPublicKey: hello.publicKey,
    clientPublicKey: keys.publicKey,
    authMode,
  })
  const request: PairRequest = {
    op: 'pair',
    pairId: hello.pairId,
    publicKey: keys.publicKey,
    proof: await makePairProof(authKey, transcript),
    authMode,
    deviceId: opts.deviceId,
    deviceName: opts.deviceName,
    platform: opts.platform,
    enc: opts.encryption,
  }
  const res = await postJson(
    opts.http,
    endpoint(opts.address),
    { 'Content-Type': 'text/plain; charset=utf-8' },
    JSON.stringify(request),
    timeout,
  )
  if (res.status !== 200) throw errorFromResponse(res, 'pair-failed')
  const shared = await derivePairSecret(keys.privateKey, hello.publicKey)
  const sessionKey = await pairSessionKey(shared, transcript)
  const parsed = await openValue<PairResponse>(res.text, sessionKey)
  if (!parsed.ok || !parsed.token) throw new SyncHttpError('pair-rejected')
  return {
    token: parsed.token,
    peerId: parsed.peerId,
    deviceId: parsed.deviceId,
    deviceName: parsed.deviceName,
    platform: parsed.platform,
  }
}

/** 先确认对面是不是 bz sync（不鉴权）；协议版本与期望设备身份也在这里判。 */
export async function helloPeer(opts: {
  address: string
  http: HttpFn
  timeoutMs?: number
  /** 传了就要求 hello 回来的 deviceId 一致（配对预检 / 已配对设备测试用） */
  expectedDeviceId?: string
}): Promise<{ deviceId: string; deviceName: string; platform: Platform }> {
  const body = JSON.stringify({ op: 'hello', protocol: 1 })
  const res = await postJson(
    opts.http,
    endpoint(opts.address),
    { 'Content-Type': 'text/plain; charset=utf-8' },
    body,
    opts.timeoutMs ?? 5_000,
  )
  if (res.status !== 200) {
    let code = ''
    try {
      const parsed = JSON.parse(res.text) as { error?: unknown }
      if (typeof parsed.error === 'string') code = parsed.error
    } catch {
      /* 不是 JSON：按 HTTP 状态归类 */
    }
    const mapped = code ? normalizeErrorCode(code) : 'unknown'
    throw new SyncHttpError(mapped === 'unknown' ? `http-${res.status}` : mapped, res.status)
  }
  let parsed: { ok?: unknown; protocol?: unknown; deviceId?: unknown; deviceName?: unknown; platform?: unknown }
  try {
    parsed = JSON.parse(res.text) as typeof parsed
  } catch {
    throw new SyncHttpError('not-bz-sync', res.status)
  }
  if (!parsed || parsed.ok !== true) throw new SyncHttpError('not-bz-sync', res.status)
  if (parsed.protocol !== 1) throw new SyncHttpError('protocol-mismatch', res.status)
  if (typeof parsed.deviceId !== 'string' || !parsed.deviceId) throw new SyncHttpError('not-bz-sync', res.status)
  if (opts.expectedDeviceId && parsed.deviceId !== opts.expectedDeviceId) {
    throw new SyncHttpError('device-mismatch', res.status)
  }
  return {
    deviceId: parsed.deviceId,
    deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : '',
    platform: parsed.platform === 'mobile' ? 'mobile' : 'desktop',
  }
}

export interface CommitPayload {
  peerId: string
  files: Record<string, string>
  data: Record<string, Record<string, string>>
  dataDeleted: Record<string, Record<string, number>>
}

/** 引擎只依赖这组方法；HTTP 与 WebSocket 各自实现。 */
export interface PeerTransport {
  state(): Promise<Manifest>
  ping(): Promise<void>
  lock(): Promise<boolean>
  unlock(): Promise<void>
  getFile(path: string, offset: number, length: number): Promise<{ data: Uint8Array; total: number; hash: string }>
  download(path: string, expectedHash?: string): Promise<Uint8Array>
  putFile(path: string, bytes: Uint8Array): Promise<void>
  deleteFile(path: string): Promise<void>
  getData(collection: string, ids: string[]): Promise<Record<string, unknown>>
  putData(collection: string, entries: Array<{ id: string; record: unknown }>): Promise<void>
  commit(payload: CommitPayload): Promise<void>
  close?(): void
}

export abstract class BasePeerClient<O extends BaseClientOptions = BaseClientOptions> implements PeerTransport {
  protected readonly opts: O

  constructor(opts: O) {
    this.opts = opts
  }

  protected abstract call<T>(payload: Record<string, unknown>): Promise<T>

  async state(): Promise<Manifest> {
    const res = await this.call<{ manifest: Manifest }>({ op: 'state' })
    return res.manifest
  }

  async ping(): Promise<void> {
    await this.call({ op: 'ping' })
  }

  async lock(): Promise<boolean> {
    try {
      await this.call({ op: 'lock' })
      return true
    } catch (error) {
      if (error instanceof SyncHttpError && error.code === 'busy') return false
      throw error
    }
  }

  async unlock(): Promise<void> {
    try {
      await this.call({ op: 'unlock' })
    } catch {
      /* 锁会过期 */
    }
  }

  async getFile(path: string, offset: number, length: number): Promise<{ data: Uint8Array; total: number; hash: string }> {
    const res = await this.call<{ data: string; total: number; hash: string }>({
      op: 'file-get',
      path,
      offset,
      length,
    })
    return { data: fromBase64(res.data), total: res.total, hash: res.hash }
  }

  /** 整文件下载（分块校验，最后再核一次全量哈希） */
  async download(path: string, expectedHash?: string): Promise<Uint8Array> {
    const first = await this.getFile(path, 0, CHUNK_BYTES)
    const parts: Uint8Array[] = [first.data]
    let received = first.data.length
    while (received < first.total) {
      const next = await this.getFile(path, received, CHUNK_BYTES)
      if (next.data.length === 0) break
      parts.push(next.data)
      received += next.data.length
    }
    const all = new Uint8Array(received)
    let off = 0
    for (const p of parts) {
      all.set(p, off)
      off += p.length
    }
    const hash = sha256(all)
    if (expectedHash && hash !== expectedHash) throw new SyncHttpError('hash-mismatch')
    return all
  }

  async putFile(path: string, bytes: Uint8Array): Promise<void> {
    const hash = sha256(bytes)
    const chunk = this.opts.maxChunk ?? CHUNK_BYTES
    if (bytes.length === 0) {
      await this.call({ op: 'file-put', path, offset: 0, total: 0, hash, data: '' })
      return
    }
    // 断点续传：服务端还留着同 hash 的半截上传就从那里接着发，避免整本重传。
    let start = 0
    try {
      const status = await this.call<{ received: number }>({
        op: 'upload-status',
        path,
        total: bytes.length,
        hash,
      })
      const received = Number(status.received) || 0
      if (received > 0 && received < bytes.length && received % chunk === 0) start = received
    } catch {
      /* 老服务端没有这个 op，退回整本上传 */
    }
    for (let offset = start; offset < bytes.length; offset += chunk) {
      const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunk))
      await this.call({
        op: 'file-put',
        path,
        offset,
        total: bytes.length,
        hash,
        data: toBase64(slice),
      })
    }
  }

  async deleteFile(path: string): Promise<void> {
    await this.call({ op: 'file-del', path })
  }

  async getData(collection: string, ids: string[]): Promise<Record<string, unknown>> {
    const res = await this.call<{ records: Record<string, unknown> }>({
      op: 'data-get',
      collection,
      ids,
    })
    return res.records
  }

  async putData(collection: string, entries: Array<{ id: string; record: unknown }>): Promise<void> {
    if (entries.length === 0) return
    await this.call({ op: 'data-put', collection, entries })
  }

  async commit(payload: CommitPayload): Promise<void> {
    await this.call({ op: 'commit', ...payload })
  }
}

/** HTTP 传输：一次请求一条消息，手机走 Obsidian 的 requestUrl。 */
export class PeerClient extends BasePeerClient<ClientOptions> {
  protected async call<T>(payload: Record<string, unknown>): Promise<T> {
    const key = this.opts.encryption ? keyFromToken(this.opts.token) : null
    const body = await sealValue(payload, key)
    const keyHeader = this.opts.encryption
      ? sha256(utf8Encode(this.opts.token)).slice(0, 16)
      : this.opts.token
    const nonce = randomHex(16)
    const timestamp = String(Date.now())
    const res = await postJson(
      this.opts.http,
      endpoint(this.opts.address),
      {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-BZ-Key': keyHeader,
        'X-BZ-Device': this.opts.deviceId,
        'X-BZ-Nonce': nonce,
        'X-BZ-Timestamp': timestamp,
      },
      body,
      this.opts.timeoutMs ?? 30_000,
    )
    if (res.status === 401) {
      // 401 的响应体仍是明文错误码：区分令牌失效（unauthorized）与加密信封打不开（bad-envelope）
      let code = 'unauthorized'
      try {
        const parsed = JSON.parse(res.text) as { error?: unknown }
        if (parsed.error === 'bad-envelope' || parsed.error === 'encryption-mismatch') code = parsed.error
      } catch {
        /* 非 JSON 就按令牌失效 */
      }
      throw new SyncHttpError(code, 401)
    }
    if (res.status === 429) {
      // 429 的响应体是明文错误码；读不到也按限流不可恢复处理，不能丢成可重试的 http-429
      let code = 'too-many-attempts'
      try {
        const parsed = JSON.parse(res.text) as { error?: unknown }
        if (parsed.error === 'too-many-attempts') code = parsed.error
      } catch {
        /* 非 JSON 仍按限流 */
      }
      throw new SyncHttpError(code, 429)
    }
    if (res.status !== 200) throw new SyncHttpError(`http-${res.status}`, res.status)
    const parsed = await openValue<{ ok: boolean; error?: string } & Record<string, unknown>>(res.text, key)
    if (!parsed.ok) throw new SyncHttpError(parsed.error || 'server-error')
    return parsed as T
  }
}
