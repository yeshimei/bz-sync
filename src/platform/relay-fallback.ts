/**
 * P2P 多中继回退 + TURN（审计项 6）。
 *
 * - 中继候选按顺序回退：配置的信号 broker（ws/wss）在前，TURN 中继兜底在后；
 * - TURN 凭据（username / credential）随候选安全携带，只进入 ICE 配置，不进日志/错误/台账；
 * - 失败分类清晰：不可达 / 鉴权失败 / 超时 / 被拒 / 未知，便于上层选择回退策略与诊断展示。
 *
 * 纯逻辑，不依赖 Trystero / WebRTC 全局；接线方把候选转成信令配置或 iceServers。
 */

export type RelayKind = 'signal' | 'turn'
export type RelayFailureKind = 'unreachable' | 'auth' | 'timeout' | 'rejected' | 'unknown'

export interface RelayCandidate {
  url: string
  kind: RelayKind
  username?: string
  credential?: string
}

export interface TurnConfig {
  urls: string[]
  username?: string
  credential?: string
}

/** 信号 broker：只接受 ws/wss。 */
function isSignalUrl(url: string): boolean {
  return /^wss?:\/\/\S+$/i.test(url.trim())
}

/** TURN 地址：turn: / turns:（也容忍 https 形式的 TURN 入口由上层转换，这里只认 scheme）。 */
function isTurnUrl(url: string): boolean {
  return /^turns?:\/\/\S+$/i.test(url.trim())
}

/** 归一化信号 URL 列表：去空白、去重、丢弃非法 scheme。 */
export function normalizeSignalUrls(raw: readonly unknown[] | undefined): string[] {
  const out: string[] = []
  for (const entry of raw ?? []) {
    const url = typeof entry === 'string' ? entry.trim() : ''
    if (isSignalUrl(url) && !out.includes(url)) out.push(url)
  }
  return out
}

/** 归一化 TURN 地址列表：去重、丢弃非 turn scheme。 */
export function normalizeTurnUrls(raw: readonly unknown[] | undefined): string[] {
  const out: string[] = []
  for (const entry of raw ?? []) {
    const url = typeof entry === 'string' ? entry.trim() : ''
    if (isTurnUrl(url) && !out.includes(url)) out.push(url)
  }
  return out
}

/**
 * 规划候选顺序：信号 broker 在前，TURN 在后。
 * TURN 凭据只挂到 TURN 候选上；无凭据的 TURN 地址仍列出（匿名 TURN 少数场景），但接线方可知晓。
 */
export function planRelayCandidates(signalUrls: readonly string[], turn: TurnConfig | undefined): RelayCandidate[] {
  const candidates: RelayCandidate[] = signalUrls.map((url) => ({ url, kind: 'signal' as const }))
  const turnUrls = normalizeTurnUrls(turn?.urls)
  for (const url of turnUrls) {
    candidates.push({
      url,
      kind: 'turn' as const,
      ...(turn?.username ? { username: turn.username } : {}),
      ...(turn?.credential ? { credential: turn.credential } : {}),
    })
  }
  return candidates
}

/** 把错误分类到稳定失败码；不读取/回传错误文本里的敏感内容。 */
export function classifyRelayError(error: unknown): RelayFailureKind {
  const raw = error && typeof error === 'object' ? error as { code?: unknown; name?: unknown; kind?: unknown } : undefined
  const rawCode = raw?.code ?? raw?.name ?? raw?.kind
  const code = typeof rawCode === 'string' ? rawCode : ''
  const lower = code.toLowerCase()
  if (/timeout|timedout|etimedout/.test(lower)) return 'timeout'
  if (/auth|unauthorized|401|403|forbidden|credential/.test(lower)) return 'auth'
  if (/reject|rejected|406|policy/.test(lower)) return 'rejected'
  if (/network|unreachable|econnrefused|enotfound|dns|offline/.test(lower)) return 'unreachable'
  return 'unknown'
}

/**
 * 回退调度：维护候选下标与各候选失败记录。
 * - `next()` 返回当前应尝试的候选；到末尾返回 null（全部回退失败）；
 * - `recordFailure(idx, kind)` 记录失败并推进到下一个；
 * - `success(idx)` 标记成功（后续轮次可从该候选优先重试）。
 */
export class RelayFallback {
  private readonly candidates: RelayCandidate[]
  private failures = new Map<number, RelayFailureKind>()
  private cursor = 0
  private lastSuccess = -1
  private lastFailureKind: RelayFailureKind | null = null

  constructor(candidates: RelayCandidate[]) {
    this.candidates = [...candidates]
  }

  get count(): number {
    return this.candidates.length
  }

  /** 当前候选下标（越界为 -1）。 */
  get currentIndex(): number {
    return this.cursor < this.candidates.length ? this.cursor : -1
  }

  /** 最近一次失败分类（未失败为 null）。 */
  get lastFailure(): RelayFailureKind | null {
    return this.lastFailureKind
  }

  list(): RelayCandidate[] {
    return [...this.candidates]
  }

  current(): RelayCandidate | null {
    return this.candidates[this.cursor] ?? null
  }

  /** 下一个待尝试候选；越过末尾返回 null。 */
  next(): RelayCandidate | null {
    this.cursor += 1
    return this.current()
  }

  recordFailure(index: number, kind: RelayFailureKind): void {
    if (index < 0 || index >= this.candidates.length) return
    this.failures.set(index, kind)
    this.lastFailureKind = kind
  }

  recordCurrentFailure(kind: RelayFailureKind): RelayCandidate | null {
    const current = this.current()
    if (current) this.recordFailure(this.cursor, kind)
    return this.next()
  }

  success(index: number): void {
    if (index < 0 || index >= this.candidates.length) return
    this.failures.delete(index)
    this.lastSuccess = index
    this.cursor = index
  }

  failureOf(index: number): RelayFailureKind | undefined {
    return this.failures.get(index)
  }

  /** 全部候选都失败过 → true。 */
  allFailed(): boolean {
    return this.candidates.length > 0 && this.failures.size >= this.candidates.length
  }

  get lastSuccessIndex(): number {
    return this.lastSuccess
  }
}

/**
 * 转 ICE server 配置：只取 TURN 候选；信号 broker 不进 iceServers。
 * 凭据原样带入 RTCIceServer（WebRTC 栈内部使用），输出不含日志文案。
 */
export function toIceServers(candidates: readonly RelayCandidate[]): Array<{ urls: string | string[]; username?: string; credential?: string }> {
  const turns = candidates.filter((c) => c.kind === 'turn')
  return turns.map((c) => ({
    urls: c.url,
    ...(c.username ? { username: c.username } : {}),
    ...(c.credential ? { credential: c.credential } : {}),
  }))
}
