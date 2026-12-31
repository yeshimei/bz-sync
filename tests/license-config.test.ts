import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  _resetLicenseConfigForTests,
  currentLicenseApiBase,
  normalizeApiBase,
  parseLicenseConfig,
  refreshLicenseApiConfig,
  setLicenseApiBase,
  setLicenseConfigHttp,
} from '../src/license/license-config'

afterEach(() => _resetLicenseConfigForTests())

describe('apiBase 规整', () => {
  it('只收 https，去末尾斜杠', () => {
    expect(normalizeApiBase('https://baizai.xyz/lic/')).toBe('https://baizai.xyz/lic')
    expect(normalizeApiBase('https://baizai.xyz/lic')).toBe('https://baizai.xyz/lic')
  })

  it('http / 坏地址 / 空串 / 超长一律丢弃', () => {
    expect(normalizeApiBase('http://baizai.xyz')).toBe('')
    expect(normalizeApiBase('not a url')).toBe('')
    expect(normalizeApiBase('')).toBe('')
    expect(normalizeApiBase('https://' + 'a'.repeat(201))).toBe('')
    expect(normalizeApiBase(123)).toBe('')
  })

  it('setLicenseApiBase 不合法不生效', () => {
    expect(setLicenseApiBase('http://bad.example')).toBe(currentLicenseApiBase())
  })
})

describe('配置解析与拉取', () => {
  it('parseLicenseConfig 只认 JSON 里的合法 apiBase', () => {
    expect(parseLicenseConfig('{"apiBase":"https://a.example/lic/"}')).toBe('https://a.example/lic')
    expect(parseLicenseConfig('not json')).toBe('')
    expect(parseLicenseConfig('{"apiBase":"http://a.example"}')).toBe('')
    expect(parseLicenseConfig('')).toBe('')
  })

  it('拉到合法配置后切换生效地址', async () => {
    const http = vi.fn(async () => '{"apiBase":"https://lic.example.com/lic"}')
    setLicenseConfigHttp(http)
    const res = await refreshLicenseApiConfig({ now: 1_000 })
    expect(res.ok).toBe(true)
    expect(currentLicenseApiBase()).toBe('https://lic.example.com/lic')
    expect(http).toHaveBeenCalledTimes(1)
  })

  it('60s 内重复刷新不重复请求', async () => {
    const http = vi.fn(async () => '{"apiBase":"https://lic.example.com/"}')
    setLicenseConfigHttp(http)
    await refreshLicenseApiConfig({ now: 1_000 })
    await refreshLicenseApiConfig({ now: 2_000 })
    expect(http).toHaveBeenCalledTimes(1)
  })

  it('第一条源拿不到、第二条源兜底', async () => {
    const http = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('{"apiBase":"https://fallback.example.com/"}')
    setLicenseConfigHttp(http)
    const res = await refreshLicenseApiConfig({ now: 1_000 })
    expect(res.ok).toBe(true)
    expect(currentLicenseApiBase()).toBe('https://fallback.example.com')
    expect(http).toHaveBeenCalledTimes(2)
  })

  it('通道不可达保留当前地址，不报错', async () => {
    setLicenseConfigHttp(null)
    const res = await refreshLicenseApiConfig({ now: 1_000 })
    expect(res.ok).toBe(false)
    expect(currentLicenseApiBase()).toBeTruthy()
  })
})
