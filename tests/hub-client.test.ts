import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { startHubServer, type HubServer } from '../hub/src/server'
import { randomBytes } from '../src/core/crypto'
import { buildHubInviteLink, toBase64Url } from '../src/core/hub-protocol'
import { defaultSettings, normalizeSettings } from '../src/core/settings'
import { shouldIgnore } from '../src/core/path'
import { t as uiT } from '../src/i18n'
import { createT } from '../src/i18n/strings'
import { HubPeerTransport } from '../src/platform/hub-transport'
import { createFetchHubBlobHttp, type HubBlobHttpFn } from '../src/platform/hub-blob-client'
import {
  HubApiError,
  extractHubErrorCode,
  hubAdminCreateVault,
  hubEnrollFromLink,
  hubErrorI18nKey,
  hubHealth,
  hubRequestInviteLink,
} from '../src/platform/hub-client'

const ADMIN = 'hub-client-test-admin-token-0123456789abcdef'
const http = createFetchHubBlobHttp(fetch)
const servers: HubServer[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close().catch(() => undefined)
  for (const d of dirs.splice(0)) await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined)
})

async function startTestHub(): Promise<{ httpsUrl: string; http: HubBlobHttpFn }> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-client-it-'))
  dirs.push(dir)
  const hub = await startHubServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    sweepIntervalMs: 0,
  })
  servers.push(hub)
  const realHttpUrl = hub.baseUrl.replace(/\/bz\/v1$/, '')
  const port = new URL(realHttpUrl).port
  const httpsUrl = `https://127.0.0.1:${port}`
  const loopHttp: HubBlobHttpFn = (req) => http({ ...req, url: req.url.replace(httpsUrl, realHttpUrl) })
  return { httpsUrl, http: loopHttp }
}

describe('Hub client control plane & integration', () => {
  it('healthz -> admin create vault -> invite link -> enroll -> HubPeerTransport authenticated state()', async () => {
    const { httpsUrl: hubUrl, http: loopHttp } = await startTestHub()
    const health = await hubHealth(loopHttp, hubUrl)
    expect(health.ok).toBe(true)
    expect(health.protocol).toBe(1)

    const vaultId = toBase64Url(randomBytes(16))
    const vk = toBase64Url(randomBytes(32))
    const created = await hubAdminCreateVault(loopHttp, {
      hubUrl,
      adminToken: ADMIN,
      vaultId,
      deviceId: 'desktop-owner-a',
      platform: 'desktop',
    })
    expect(created.deviceToken.length).toBeGreaterThan(20)

    const inv = await hubRequestInviteLink(loopHttp, {
      hubUrl,
      deviceToken: created.deviceToken,
      vaultId,
      vk,
      ttlSec: 600,
    })
    expect(inv.link.startsWith('obsidian://bz-sync-hub?')).toBe(true)
    expect(inv.expiresAt).toBeGreaterThan(Date.now() + 500_000)

    const enrolled = await hubEnrollFromLink(loopHttp, {
      link: inv.link,
      deviceId: 'phone-member-b',
      platform: 'mobile',
      now: Date.now(),
    })
    expect(enrolled.ok).toBe(true)
    if (!enrolled.ok) return
    expect(enrolled.config.vaultId).toBe(vaultId)
    expect(enrolled.config.hubUrl).toBe(health.hubUrl)

    const transport = new HubPeerTransport({
      hubUrl: enrolled.config.hubUrl,
      vaultId: enrolled.config.vaultId,
      token: enrolled.config.token,
      vk: Buffer.from(enrolled.config.vk, 'base64url'),
      deviceName: 'Phone B',
      platform: 'mobile',
      http: loopHttp,
    })
    try {
      const state = await transport.state()
      expect(state.protocol).toBe(1)
    } finally {
      transport.close()
    }

    // 一次性邀请再次兑换 → invite-used（不同 deviceId 避免先撞 device-exists）
    const second = await hubEnrollFromLink(loopHttp, {
      link: inv.link,
      deviceId: 'phone-member-c',
      platform: 'mobile',
      now: Date.now(),
    })
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.code).toBe('invite-used')
      expect(hubErrorI18nKey(second.code)).toBe('hub.err.inviteUsed')
    }

    // 本地过期邀请 → invite-expired（不发请求即拦截）
    const expiredLink = buildHubInviteLink({
      v: 1,
      hubUrl: health.hubUrl,
      vaultId,
      inviteId: 'inv-expired-local-1',
      inviteSecret: toBase64Url(randomBytes(32)),
      vk,
      expiresAt: Date.now() - 10_000,
    })
    const expRes = await hubEnrollFromLink(loopHttp, {
      link: expiredLink,
      deviceId: 'phone-late-d',
      platform: 'mobile',
      now: Date.now(),
    })
    expect(expRes).toEqual({ ok: false, code: 'invite-expired' })
  })

  it('maps quota / rate-limit / revoked errors with zh+en localized copy, and HTTP Retry-After header', async () => {
    const rateHttp: HubBlobHttpFn = async () => ({
      status: 429,
      headers: { 'retry-after': '17' },
      body: new TextEncoder().encode(JSON.stringify({ ok: false, error: { code: 'rate-limited', retryAfterSec: 17 } })),
    })
    let err: unknown
    try {
      await hubRequestInviteLink(rateHttp, {
        hubUrl: 'https://hub.example.com',
        deviceToken: 'tok',
        vaultId: toBase64Url(randomBytes(16)),
        vk: toBase64Url(randomBytes(32)),
      })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(HubApiError)
    expect((err as HubApiError).code).toBe('rate-limited')
    expect((err as HubApiError).retryAfterSec).toBe(17)
    expect(hubErrorI18nKey(extractHubErrorCode(err))).toBe('hub.err.rate')

    const cases: Array<[string, import('../src/i18n/strings').I18nKey]> = [
      ['quota-exceeded', 'hub.err.quota'],
      ['rate-limited', 'hub.err.rate'],
      ['device-revoked', 'hub.err.revoked'],
      ['unauthorized', 'hub.err.unauthorized'],
      ['invite-expired', 'hub.err.inviteExpired'],
    ]
    for (const [code, key] of cases) {
      expect(hubErrorI18nKey(code)).toBe(key)
      for (const lang of ['zh', 'en'] as const) {
        const text = createT(lang)(key, { code })
        expect(text).toBeTruthy()
        expect(text).not.toBe(key)
      }
      expect(uiT(key)).toBeTruthy()
    }
  })

  it('normalizes settings.hub safely, omits invalid entries, and keeps credentials out of sync scope', () => {
    const base = defaultSettings()
    const validHub = {
      hubUrl: 'https://hub.example.com/prefix/',
      vaultId: toBase64Url(randomBytes(16)),
      token: 'device-token-secret-abc',
      vk: toBase64Url(randomBytes(32)),
      deviceId: 'phone-a',
      autoSync: true,
    }
    const s1 = normalizeSettings({ ...base, hub: validHub, hubServerUrl: validHub.hubUrl }, 'dev-1')
    expect(s1.hub?.hubUrl).toBe('https://hub.example.com/prefix')
    expect(s1.hub?.vaultId).toBe(validHub.vaultId)
    expect(s1.hubServerUrl).toBe('https://hub.example.com/prefix')
    expect(s1.storages).toEqual([])

    // bad hubUrl / bad vk dropped without leaking
    const s2 = normalizeSettings({ ...base, hub: { ...validHub, hubUrl: 'not a url' } }, 'dev-1')
    expect(s2.hub).toBeUndefined()
    expect('hub' in s2).toBe(false)
    const s3 = normalizeSettings({ ...base, hub: { ...validHub, vk: 'bad-key' } }, 'dev-1')
    expect(s3.hub).toBeUndefined()

    // Hub secrets live in plugin data.json, never in vault sync paths
    expect(shouldIgnore('.obsidian/plugins/bz-sync/data.json', { configDir: '.obsidian' })).toBe(true)
    expect(shouldIgnore('bz-sync/hub.json', { dataRoot: 'bz-sync' })).toBe(true)
  })
})
