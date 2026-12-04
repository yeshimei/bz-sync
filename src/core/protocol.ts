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

export type ApiRequest =
  | { op: 'hello'; protocol: 1 }
  | PairHelloRequest
  | PairRequest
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
