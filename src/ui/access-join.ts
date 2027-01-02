/**
 * 接入码（v2）三步状态的共用控制器：口令清理 → 只读预览 → 确认加入。
 * 三个入口（接入弹窗、深链确认弹窗、添加设备向导）共用这一份，避免各自复制状态机。
 * 只做状态与异步调用；主机/文案/重绘由调用方注入，不碰 DOM、不写日志。
 */
import { isValidAccessPin, sanitizeAccessPin } from '../platform/storage-access'
import type { StorageAccessJoinResult, StorageAccessPreview } from './host'

export interface AccessJoinFlowOptions {
  previewStorageAccess?: (token: string, pin: string) => Promise<StorageAccessPreview>
  joinStorageAccess?: (token: string, pin: string) => Promise<StorageAccessJoinResult>
  /** 安全错误码 → 本地化文案（未知码回通用文案） */
  errorText: (code?: string) => string
  /** 口令未满 6 位时的提示文案 */
  needPinText: string
  /** 状态变化后通知界面刷新 */
  onChange: () => void
}

export type AccessJoinPhase = 'idle' | 'preview' | 'join'

export class AccessJoinFlow {
  pin = ''
  preview: StorageAccessPreview | null = null
  busy = false
  phase: AccessJoinPhase = 'idle'
  error = ''
  /** 最近一次成功加入落到的 storageId（由 host.joinStorageAccess 返回） */
  joinedStorageId = ''
  private previewToken = ''
  private previewPin = ''
  private readonly opts: AccessJoinFlowOptions

  constructor(opts: AccessJoinFlowOptions, prefillPin = '') {
    this.opts = opts
    this.pin = sanitizeAccessPin(prefillPin)
  }

  /** 口令输入：只留 6 位数字；任何改动都会让旧预览与旧错误失效 */
  setPin(raw: unknown): void {
    this.pin = sanitizeAccessPin(raw)
    this.clearPreview()
  }

  /** 清掉旧预览与错误（输入框改动/换一个口令时调用） */
  clearPreview(): void {
    this.preview = null
    this.previewToken = ''
    this.previewPin = ''
    this.error = ''
  }

  /** 当前预览是否对应这份 token 与当前口令 */
  isPreviewReady(token: string): boolean {
    return Boolean(this.preview?.ok && this.previewToken === token && this.previewPin === this.pin)
  }

  /** 只读预览：口令不满 6 位先提示；失败回安全文案；成功记录绑定关系 */
  async runPreview(token: string): Promise<boolean> {
    if (this.busy) return false
    this.error = ''
    if (!isValidAccessPin(this.pin)) {
      this.error = this.opts.needPinText
      this.opts.onChange()
      return false
    }
    const pin = this.pin
    this.preview = null
    this.previewToken = ''
    this.previewPin = ''
    this.busy = true
    this.phase = 'preview'
    this.opts.onChange()
    let result: StorageAccessPreview
    try {
      result = (await this.opts.previewStorageAccess?.(token, pin)) ?? { ok: false, code: 'raw-http-unavailable' }
    } catch {
      result = { ok: false, code: 'storage-error' }
    }
    this.busy = false
    this.phase = 'idle'
    if (result.ok) {
      this.preview = result
      this.previewToken = token
      this.previewPin = pin
      this.error = ''
    } else {
      this.error = this.opts.errorText(result.code)
    }
    this.opts.onChange()
    return result.ok
  }

  /** 确认加入：成功保留 preview 供调用方展示结果；失败回安全文案 */
  async runJoin(token: string): Promise<boolean> {
    if (this.busy) return false
    this.error = ''
    if (!isValidAccessPin(this.pin)) {
      this.error = this.opts.needPinText
      this.opts.onChange()
      return false
    }
    const pin = this.pin
    this.busy = true
    this.phase = 'join'
    this.opts.onChange()
    let res: StorageAccessJoinResult
    try {
      res = (await this.opts.joinStorageAccess?.(token, pin)) ?? { ok: false, code: 'raw-http-unavailable' }
    } catch {
      res = { ok: false, code: 'storage-error' }
    }
    this.busy = false
    this.phase = 'idle'
    if (res.ok) {
      this.error = ''
      this.joinedStorageId = res.storageId ?? ''
      return true
    }
    this.error = this.opts.errorText(res.code)
    this.opts.onChange()
    return false
  }
}
