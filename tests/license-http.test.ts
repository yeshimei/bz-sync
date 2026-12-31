/** HTTP 封装：超时 / 退避重试 / 通道不可达。obsidian 走别名替身，按需覆写 requestUrl。 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const requestUrlMock = vi.hoisted(() => vi.fn())
vi.mock('obsidian', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, requestUrl: requestUrlMock }
})

import { createTextHttp, httpGet, httpPost } from '../src/platform/license-http'

afterEach(() => requestUrlMock.mockReset())

describe('license-http 重试与超时', () => {
  it('前两次失败、第三次成功：退避后放行', async () => {
    requestUrlMock
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ status: 200, json: { ok: true }, text: '{}', headers: {} })
    const res = await httpGet('https://example.com/lic', 5000)
    expect(res?.status).toBe(200)
    expect(requestUrlMock).toHaveBeenCalledTimes(3)
  })

  it('三次都失败返回 null，不抛异常', async () => {
    requestUrlMock.mockRejectedValue(new Error('network down'))
    const res = await httpPost('https://example.com/lic', { code: 'x' }, 5000)
    expect(res).toBeNull()
    expect(requestUrlMock).toHaveBeenCalledTimes(3)
  })

  it('非 2xx 也把响应带回去，交给上层分类', async () => {
    requestUrlMock.mockResolvedValueOnce({ status: 403, json: { ok: false }, text: '{}', headers: {} })
    const res = await httpGet('https://example.com/lic', 5000)
    expect(res?.status).toBe(403)
  })

  it('纯文本通道返回正文；通道失败返回 null', async () => {
    requestUrlMock.mockResolvedValueOnce({ status: 200, json: null, text: '{"ok":true}', headers: {} })
    const text = await createTextHttp()('https://example.com/x.json', 5000)
    expect(text).toBe('{"ok":true}')
    requestUrlMock.mockRejectedValue(new Error('down'))
    expect(await createTextHttp()('https://example.com/y.json', 5000)).toBeNull()
  })
})
