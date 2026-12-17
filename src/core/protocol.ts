/** 局域网协议：一个 POST 入口，op 区分动作；请求/响应都是 JSON（可加密信封）。 */
import type { Manifest } from './types'

export const PROTOCOL = 1
export const DEFAULT_PORT = 8747

export interface HelloResponse {
  ok: true
  protocol: 1
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
  hasServer: true
}

export interface PairHelloRequest {
  op: 'pair-hello'
  protocol: 2
}

export interface PairHelloResponse {
  ok: true
  protocol: 2
  pairId: string
  publicKey: string
  salt: string
  expiresAt: number
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
}

export interface PairRequest {
  op: 'pair'
  pairId: string
  publicKey: string
  proof: string
  authMode: 'code' | 'qr'
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
  enc: boolean
}

export interface PairResponse {
  ok: true
  token: string
  peerId: string
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
}

export interface StateResponse {
  ok: true
  manifest: Manifest
}

export interface FileGetRequest {
  op: 'file-get'
  path: string
  offset: number
  length: number
}

export interface FileGetResponse {
  ok: true
  data: string
  total: number
  hash: string
}

export interface FilePutRequest {
  op: 'file-put'
  path: string
  offset: number
  total: number
  hash: string
  data: string
}

/** 断点续传：先问服务端已经收到多少字节，再从那里继续。 */
export interface UploadStatusRequest {
  op: 'upload-status'
  path: string
  total: number
  hash: string
}

export interface UploadStatusResponse {
  ok: true
  received: number
}

export interface DataGetRequest {
  op: 'data-get'
  collection: string
  ids: string[]
}

export interface DataGetResponse {
  ok: true
  records: Record<string, unknown>
}

export interface DataPutRequest {
  op: 'data-put'
  collection: string
  entries: Array<{ id: string; record: unknown }>
}

export interface CommitRequest {
  op: 'commit'
  peerId: string
  files: Record<string, string>
  data: Record<string, Record<string, string>>
  dataDeleted: Record<string, Record<string, number>>
}

export interface AckResponse {
  ok: true
}

export interface ErrorResponse {
  ok: false
  error: string
}

/**
 * S7 发现一键配对：确认码由目标本机生成并只显示在目标桌面弹层，请求端用户读取输入；
 * 请求体不含确认码，仅带 ECDH 公钥创建 pending，对端桌面用户允许后才可兑换。
 */
export interface PairLanRequest {
  op: 'pair-lan-request'
  protocol: 1
  requestId: string
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
  publicKey: string
}

export interface PairLanRequestResponse {
  ok: true
  requestId: string
  serverPublicKey: string
  salt: string
  expiresAt: number
}

export interface PairLanStatusRequest {
  op: 'pair-lan-status'
  protocol: 1
  requestId: string
}

export interface PairLanStatusResponse {
  ok: true
  /** missing 仅出现在 store 的 ok:false 错误路径，保留在联合中与 LanPairStatus/LanPairStatusResult 对齐 */
  status: 'pending' | 'allowed' | 'completing' | 'rejected' | 'expired' | 'cancelled' | 'completed' | 'missing'
  expiresAt?: number
}

export interface PairLanCompleteRequest {
  op: 'pair-lan-complete'
  protocol: 1
  requestId: string
  proof: string
}

/**
 * 新协议 complete 成功响应（domain-separated 应答方确认证明）：
 * - serverProof：HMAC(authKey, 'bz-sync/pair-lan-server-proof/v1/' + transcript)，证明应答方持有并校验了确认码；
 *   明文包装，不含确认码/authKey，客户端用用户输入码派生 authKey 恒定时间验证后才解密 sealed。
 * - sealed：sealValue(PairResponse, pairSessionKey(ECDH shared, transcript))；旧 pairSessionKey 语义不变。
 */
export interface PairLanCompleteResponse {
  ok: true
  serverProof: string
  sealed: string
}

export type PairLanCompleteReply = PairLanCompleteResponse | ErrorResponse

export interface PairLanCancelRequest {
  op: 'pair-lan-cancel'
  protocol: 1
  requestId: string
}

export type ApiRequest =
  | { op: 'hello'; protocol: 1 }
  | PairHelloRequest
  | PairRequest
  | PairLanRequest
  | PairLanStatusRequest
  | PairLanCompleteRequest
  | PairLanCancelRequest
  | { op: 'state' }
  | FileGetRequest
  | FilePutRequest
  | UploadStatusRequest
  | { op: 'file-del'; path: string }
  | DataGetRequest
  | DataPutRequest
  | CommitRequest
  | { op: 'lock' }
  | { op: 'unlock' }
  | { op: 'ping' }
