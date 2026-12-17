/** 下载断点缓存：只保存连续收到的分块；TTL 10 分钟、纯内存，失败后由下一次 download 续传。 */

export const DOWNLOAD_SESSION_TTL_MS = 10 * 60_000

export interface DownloadSession {
  parts: Uint8Array[]
  received: number
  total: number
  /** 首次响应声明的整文件 SHA-256；用于续传时判断远端文件是否换版本 */
  hash: string
  at: number
}

export class DownloadResumeStore {
  private readonly sessions = new Map<string, DownloadSession>()
  private readonly ttlMs: number

  constructor(ttlMs = DOWNLOAD_SESSION_TTL_MS) {
    this.ttlMs = ttlMs
  }

  get(key: string, now: number): DownloadSession | undefined {
    const session = this.sessions.get(key)
    if (!session) return undefined
    if (now - session.at > this.ttlMs) {
      this.sessions.delete(key)
      return undefined
    }
    return session
  }

  set(key: string, session: DownloadSession): void {
    this.sessions.set(key, session)
  }

  delete(key: string): void {
    this.sessions.delete(key)
  }

  sweep(now: number): void {
    for (const [key, session] of this.sessions) {
      if (now - session.at > this.ttlMs) this.sessions.delete(key)
    }
  }

  size(): number {
    return this.sessions.size
  }
}
