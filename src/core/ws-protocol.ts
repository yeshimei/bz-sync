/**
 * WebSocket 帧（同步时优先使用，按轮建立/关闭）。纯数据，不含 Obsidian 与 Node 依赖，可在测试里直接跑。
 *
 * 设计取舍：
 * - 只有握手/配对/鉴权三类帧是明文；鉴权成功后，业务请求与响应都走与 HTTP 相同的
 *   加密信封（sealValue/openValue），所以密钥、内容不会在帧里裸奔。
 * - 一帧一个 JSON，不做二进制分帧；大文件仍按 HTTP 那套 chunk 逻辑切成多次 req。
 */
export const WS_PATH = '/ws'
export const WS_PROTOCOL = 1

export interface WsHello {
  t: 'hello'
}

export interface WsHelloReply {
  t: 'hello'
  ok: true
  protocol: number
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
  hasServer: true
}

export interface WsPairHello {
  t: 'pair-hello'
  id: string
}

export interface WsPairHelloReply {
  t: 'pair-hello'
  id: string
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

export interface WsPairHelloError {
  t: 'pair-hello'
  id: string
  ok: false
  error: string
}

export interface WsPair {
  t: 'pair'
  op: 'pair'
  id: string
  pairId: string
  publicKey: string
  proof: string
  authMode: 'code' | 'qr'
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
  enc: boolean
}

export interface WsPairReply {
  t: 'pair'
  id: string
  ok: true
  body: string
}

export interface WsPairError {
  t: 'pair'
  id: string
  ok: false
  error: string
}

export interface WsAuth {
  t: 'auth'
  key: string
  enc: boolean
  deviceId: string
}

export interface WsReady {
  t: 'ready'
  peerId: string
  deviceId: string
  deviceName: string
  platform: 'desktop' | 'mobile'
}

export interface WsError {
  t: 'error'
  code: string
}

export interface WsRequest {
  t: 'req'
  id: string
  nonce: string
  ts: number
  body: string
}

export interface WsResponse {
  t: 'res'
  id: string
  ok: true
  body: string
}

export interface WsResponseError {
  t: 'res'
  id: string
  ok: false
  error: string
}

export interface WsPing {
  t: 'ping'
  id?: string
}

export interface WsPong {
  t: 'pong'
  id?: string
}

/** 服务端主动推送（审计项 1）：长连接保持期间由服务端通知对端有变更，触发下一轮同步。 */
export type WsNotifyKind = 'changed' | 'peers' | 'conflicts'

export interface WsNotify {
  t: 'notify'
  kind: WsNotifyKind
  at: number
}

/** 客户端订阅通知（常驻通道建立后发送；旧端忽略未知帧）。 */
export interface WsSubscribe {
  t: 'subscribe'
}

export type WsFrame =
  | WsHello
  | WsHelloReply
  | WsPairHello
  | WsPairHelloReply
  | WsPairHelloError
  | WsPair
  | WsPairReply
  | WsPairError
  | WsAuth
  | WsReady
  | WsError
  | WsRequest
  | WsResponse
  | WsResponseError
  | WsPing
  | WsPong
  | WsNotify
  | WsSubscribe

export function encodeWsFrame(frame: WsFrame): string {
  return JSON.stringify(frame)
}

/** 容错解析：坏帧返回 null，由调用方决定关闭连接还是忽略。 */
export function parseWsFrame(text: string): WsFrame | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > 32 * 1024 * 1024) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const t = (value as { t?: unknown }).t
  if (typeof t !== 'string') return null
  return value as WsFrame
}
