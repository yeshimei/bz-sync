import { describe, expect, it } from 'vitest'

import type { RawHttpFn, RawHttpRequest, RawHttpResponse } from '../src/platform/raw-http'
import {
  classifyTransportError,
  headerValue,
  httpStatusError,
  isRetryableRemoteError,
  parseRetryAfter,
  RemoteError,
  remoteRetryDelay,
  withRetry,
  withTimeout,
  type RetryOptions,
  type TimeoutTimers,
} from '../src/platform/remote-store'

describe('raw HTTP 抽象', () => {
  it('把任意 method、请求头与二进制 body 原样交给注入的 RawHttpFn，并带回二进制响应', async () => {
    const seen: RawHttpRequest[] = []
    const http: RawHttpFn = async (request) => {
      seen.push(request)
      return { status: 207, headers: { 'Content-Type': 'application/xml' }, bytes: new Uint8Array([1, 2, 3]) }
    }
    const body = new Uint8Array([9, 8, 7])
    const response: RawHttpResponse = await http({
      url: 'https://dav.example.com/dav/x/',
      method: 'PROPFIND',
      headers: { Depth: '1', Authorization: 'Basic dGVzdDp0ZXN0' },
      body,
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.method).toBe('PROPFIND')
    expect(seen[0]!.url).toBe('https://dav.example.com/dav/x/')
    expect(seen[0]!.headers).toEqual({ Depth: '1', Authorization: 'Basic dGVzdDp0ZXN0' })
    expect(seen[0]!.body).toBe(body)
    expect(response.status).toBe(207)
    expect(response.bytes).toEqual(new Uint8Array([1, 2, 3]))
  })
})

describe('Retry-After 与响应头', () => {
  it('按大小写不敏感取头', () => {
    expect(headerValue({ 'Retry-After': '2', 'Content-Length': '12' }, 'retry-after')).toBe('2')
    expect(headerValue({ 'retry-after': '3' }, 'Retry-After')).toBe('3')
    expect(headerValue({}, 'retry-after')).toBeUndefined()
    expect(headerValue(undefined, 'x')).toBeUndefined()
  })

  it('解析秒数与 HTTP-date，过去的时间折算为 0', () => {
    expect(parseRetryAfter('2', 0)).toBe(2000)
    expect(parseRetryAfter(' 10 ', 0)).toBe(10_000)
    const now = Date.parse('Wed, 21 Oct 2015 07:27:00 GMT')
    expect(parseRetryAfter('Wed, 21 Oct 2015 07:28:00 GMT', now)).toBe(60_000)
    expect(parseRetryAfter('Wed, 21 Oct 2015 07:26:00 GMT', now)).toBe(0)
    expect(parseRetryAfter('soon', 0)).toBeUndefined()
    expect(parseRetryAfter('', 0)).toBeUndefined()
    expect(parseRetryAfter('-5', 0)).toBeUndefined()
    expect(parseRetryAfter(undefined, 0)).toBeUndefined()
  })
})

describe('HTTP 状态与传输错误分类', () => {
  it('2xx → null；401 凭据错不可重试', () => {
    expect(httpStatusError(200, {})).toBeNull()
    expect(httpStatusError(207, {})).toBeNull()
    const err = httpStatusError(401, {})
    expect(err).toBeInstanceOf(RemoteError)
    expect(err!.code).toBe('unauthorized')
    expect(err!.status).toBe(401)
    expect(isRetryableRemoteError(err)).toBe(false)
  })

  it('403 读=forbidden；写操作 403/405/409/507=not-writable；404=not-found', () => {
    expect(httpStatusError(403, {})!.code).toBe('forbidden')
    for (const status of [403, 405, 409, 507]) {
      const err = httpStatusError(status, {}, { write: true })
      expect(err!.code).toBe('not-writable')
      expect(err!.status).toBe(status)
      expect(isRetryableRemoteError(err)).toBe(false)
    }
    expect(httpStatusError(404, {})!.code).toBe('not-found')
    expect(httpStatusError(418, {})!.code).toBe('http-418')
    expect(httpStatusError(418, {})!.status).toBe(418)
  })

  it('429 读 Retry-After 且可重试；5xx 可重试', () => {
    const limited = httpStatusError(429, { 'Retry-After': '3' }, { now: 0 })!
    expect(limited.code).toBe('rate-limited')
    expect(limited.retryAfterMs).toBe(3000)
    expect(isRetryableRemoteError(limited)).toBe(true)
    const noHeader = httpStatusError(429, {})!
    expect(noHeader.retryAfterMs).toBeUndefined()
    expect(isRetryableRemoteError(noHeader)).toBe(true)
    for (const status of [500, 502, 503]) {
      const err = httpStatusError(status, {})!
      expect(err.code).toBe('server-error')
      expect(isRetryableRemoteError(err)).toBe(true)
    }
    const notImplemented = httpStatusError(501, {})!
    expect(notImplemented.code).toBe('http-501')
    expect(isRetryableRemoteError(notImplemented)).toBe(false)
  })

  it('传输异常按 timeout / tls / network 分类；已分类的原样返回', () => {
    expect(classifyTransportError(new Error('Request timed out after 5000ms')).code).toBe('timeout')
    expect(classifyTransportError(new Error('connect ETIMEDOUT 1.2.3.4:443')).code).toBe('timeout')
    expect(classifyTransportError(new Error('net::ERR_CERT_AUTHORITY_INVALID')).code).toBe('tls')
    expect(classifyTransportError(new Error('TLS handshake failed')).code).toBe('tls')
    expect(classifyTransportError(new Error('connect ECONNREFUSED')).code).toBe('network')
    expect(classifyTransportError('socket hang up').code).toBe('network')
    const classified = new RemoteError('server-error', 'x')
    expect(classifyTransportError(classified)).toBe(classified)
    const timeout = classifyTransportError(new Error('timeout'))
    expect(isRetryableRemoteError(timeout)).toBe(true)
    expect(isRetryableRemoteError(classifyTransportError(new Error('TLS handshake failed')))).toBe(false)
  })

  it('只有可重试的 RemoteError 才重试；普通错误与伪造对象不算', () => {
    expect(isRetryableRemoteError(new RemoteError('network'))).toBe(true)
    expect(isRetryableRemoteError(new RemoteError('xml-parse'))).toBe(false)
    expect(isRetryableRemoteError(new Error('network'))).toBe(false)
    expect(isRetryableRemoteError({ code: 'network' })).toBe(false)
    expect(isRetryableRemoteError(null)).toBe(false)
  })
})

describe('remoteRetryDelay', () => {
  const opts = (extra: Partial<RetryOptions> = {}): RetryOptions => ({ jitter: () => 0.5, ...extra })

  it('指数退避 500 → 1000 → 2000，封顶 maxDelayMs', () => {
    expect(remoteRetryDelay(new RemoteError('server-error'), 1, opts())).toBe(500)
    expect(remoteRetryDelay(new RemoteError('server-error'), 2, opts())).toBe(1000)
    expect(remoteRetryDelay(new RemoteError('server-error'), 3, opts())).toBe(2000)
    expect(remoteRetryDelay(new RemoteError('server-error'), 20, opts())).toBe(10_000)
    expect(remoteRetryDelay(new RemoteError('server-error'), 5, opts({ baseDelayMs: 100, maxDelayMs: 250 }))).toBe(250)
  })

  it('±20% 抖动并夹在 [0,1] 内', () => {
    expect(remoteRetryDelay(new RemoteError('network'), 1, opts({ jitter: () => 0 }))).toBe(400)
    expect(remoteRetryDelay(new RemoteError('network'), 1, opts({ jitter: () => 1 }))).toBe(600)
    expect(remoteRetryDelay(new RemoteError('network'), 1, opts({ jitter: () => -3 }))).toBe(400)
    expect(remoteRetryDelay(new RemoteError('network'), 1, opts({ jitter: () => Number.NaN }))).toBe(500)
    expect(remoteRetryDelay(new RemoteError('network'), 1, opts({ jitter: () => 0 }))).toBeLessThanOrEqual(10_000)
  })

  it('429 带 Retry-After 时优先用它，上限 60s；没有头时退回指数退避', () => {
    const limited = new RemoteError('rate-limited', 'http-429', { status: 429, retryAfterMs: 3000 })
    expect(remoteRetryDelay(limited, 1, opts())).toBe(3000)
    const huge = new RemoteError('rate-limited', 'http-429', { status: 429, retryAfterMs: 120_000 })
    expect(remoteRetryDelay(huge, 1, opts())).toBe(60_000)
    expect(remoteRetryDelay(new RemoteError('rate-limited'), 2, opts())).toBe(1000)
    const bogus = new RemoteError('rate-limited', 'http-429', { status: 429, retryAfterMs: Number.NaN })
    expect(remoteRetryDelay(bogus, 2, opts())).toBe(1000)
  })
})

describe('withTimeout', () => {
  function fakeTimers(): { timers: TimeoutTimers; fire: () => void; cleared: () => number; scheduled: () => number[] } {
    let callback: (() => void) | undefined
    let clearedCount = 0
    const scheduledMs: number[] = []
    return {
      timers: {
        setTimer: (fn, ms) => {
          callback = fn
          scheduledMs.push(ms)
          return 7
        },
        clearTimer: () => {
          clearedCount += 1
        },
      },
      fire: () => callback?.(),
      cleared: () => clearedCount,
      scheduled: () => scheduledMs,
    }
  }

  it('按时落定：返回结果并清掉定时器', async () => {
    const t = fakeTimers()
    const value = await withTimeout(Promise.resolve('done'), 1234, () => new RemoteError('timeout'), t.timers)
    expect(value).toBe('done')
    expect(t.scheduled()).toEqual([1234])
    expect(t.cleared()).toBe(1)
  })

  it('到点未落定 → 用 errorFor 产出 timeout；之后原 promise 才完成也不影响', async () => {
    const t = fakeTimers()
    let resolveLate: (value: string) => void = () => {}
    const late = new Promise<string>((resolve) => {
      resolveLate = resolve
    })
    const pending = withTimeout(late, 50, () => new RemoteError('timeout'), t.timers)
    t.fire()
    await expect(pending).rejects.toMatchObject({ code: 'timeout' })
    resolveLate('too late')
    await Promise.resolve()
  })

  it('原 promise 先被拒：原样抛出并清掉定时器', async () => {
    const t = fakeTimers()
    const failure = new RemoteError('network', 'boom')
    const pending = withTimeout(Promise.reject(failure), 50, () => new RemoteError('timeout'), t.timers)
    await expect(pending).rejects.toBe(failure)
    expect(t.cleared()).toBe(1)
  })
})

describe('withRetry', () => {
  function harness(overrides: Partial<RetryOptions> = {}): { opts: RetryOptions; sleeps: number[] } {
    const sleeps: number[] = []
    return {
      opts: {
        retries: 2,
        jitter: () => 0.5,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        ...overrides,
      },
      sleeps,
    }
  }

  it('可重试错误按指数退避重试，成功即返回；operation 收到 1 起始的尝试号', async () => {
    const { opts, sleeps } = harness()
    const attempts: number[] = []
    const result = await withRetry(async (attempt) => {
      attempts.push(attempt)
      if (attempt < 3) throw new RemoteError('server-error', 'http-503', { status: 503 })
      return 'ok'
    }, opts)
    expect(result).toBe('ok')
    expect(attempts).toEqual([1, 2, 3])
    expect(sleeps).toEqual([500, 1000])
  })

  it('超过 retries 抛最后一次错误；retries:0 只试一次', async () => {
    const { opts, sleeps } = harness({ retries: 1 })
    const attempts: number[] = []
    let last: RemoteError | undefined
    try {
      await withRetry(async (attempt) => {
        attempts.push(attempt)
        last = new RemoteError('network', `fail-${attempt}`)
        throw last
      }, opts)
      expect.unreachable('should throw')
    } catch (error) {
      expect(error).toBe(last)
      expect((error as RemoteError).code).toBe('network')
    }
    expect(attempts).toEqual([1, 2])
    expect(sleeps).toEqual([500])

    const once = harness({ retries: 0 })
    let count = 0
    await expect(
      withRetry(async () => {
        count += 1
        throw new RemoteError('network')
      }, once.opts),
    ).rejects.toMatchObject({ code: 'network' })
    expect(count).toBe(1)
    expect(once.sleeps).toEqual([])
  })

  it('401、XML 解析错、非 RemoteError 都不重试', async () => {
    for (const failure of [
      new RemoteError('unauthorized', 'http-401', { status: 401 }),
      new RemoteError('xml-parse', 'bad xml'),
      new Error('plain bug'),
      'string failure',
    ]) {
      const { opts, sleeps } = harness()
      let count = 0
      await expect(
        withRetry(async () => {
          count += 1
          throw failure
        }, opts),
      ).rejects.toBe(failure)
      expect(count).toBe(1)
      expect(sleeps).toEqual([])
    }
  })

  it('429 带 retryAfterMs 时按它退避（而不是基础退避）', async () => {
    const { opts, sleeps } = harness()
    let count = 0
    const result = await withRetry(async () => {
      count += 1
      if (count === 1) throw new RemoteError('rate-limited', 'http-429', { status: 429, retryAfterMs: 3000 })
      return 'ok'
    }, opts)
    expect(result).toBe('ok')
    expect(sleeps).toEqual([3000])
  })

  it('onRetry 报告失败序号、延迟与错误', async () => {
    const events: Array<{ attempt: number; delayMs: number; code: string }> = []
    const { opts } = harness({
      retries: 1,
      onRetry: (info) => {
        events.push({ attempt: info.attempt, delayMs: info.delayMs, code: (info.error as RemoteError).code })
      },
    })
    let count = 0
    await withRetry(async () => {
      count += 1
      if (count === 1) throw new RemoteError('timeout')
      return 1
    }, opts)
    expect(events).toEqual([{ attempt: 1, delayMs: 500, code: 'timeout' }])
  })
})
