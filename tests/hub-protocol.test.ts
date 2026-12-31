import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  buildHubInviteLink,
  canonicalHubVaultMetaJson,
  fromBase64Url,
  HUB_MAX_HUB_PATH_LENGTH,
  HUB_MAX_HUB_URL_LENGTH,
  HUB_MAX_INVITE_LINK_LENGTH,
  hubFileLogicalKey,
  hubRecordLogicalKey,
  hubVaultMetaEntryMeta,
  isHubBlobId,
  isHubEntryKey,
  isHubEntryMeta,
  isHubInviteId,
  isHubInviteSecret,
  isHubVaultId,
  isHubVaultKey,
  isHubVaultMeta,
  normalizeHubUrl,
  parseHubInviteLink,
  toBase64Url,
  type HubInvitePayload,
  type HubVaultMeta,
} from '../src/core/hub-protocol'

/** 独立的 base64url 期望值：用 Node 自带编码，不调用被测实现。 */
function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

const vaultId = b64url(Uint8Array.from({ length: 16 }, (_, i) => i))
const inviteSecret = b64url(Uint8Array.from({ length: 32 }, (_, i) => i + 1))
const vk = b64url(Uint8Array.from({ length: 32 }, (_, i) => 255 - i))
const NOW = 1_800_000_000_000

const invite: HubInvitePayload = {
  v: 1,
  hubUrl: 'https://sync.example.com/hub',
  vaultId,
  inviteId: 'inv_abc-123',
  inviteSecret,
  vk,
  expiresAt: NOW + 600_000,
}

describe('hub invite deep link', () => {
  it('round-trips obsidian://bz-sync-hub', () => {
    const link = buildHubInviteLink(invite)
    expect(link.startsWith('obsidian://bz-sync-hub?')).toBe(true)
    expect(parseHubInviteLink(link, { now: NOW })).toEqual({ ok: true, invite })
  })

  it('normalizes the hub url (trailing slash, host case, default port)', () => {
    const link = buildHubInviteLink({ ...invite, hubUrl: 'https://Sync.Example.com:443/hub/' })
    expect(parseHubInviteLink(link, { now: NOW })).toEqual({
      ok: true,
      invite: { ...invite, hubUrl: 'https://sync.example.com/hub' },
    })
  })
})

function linkWith(mutate: (params: URLSearchParams) => void): string {
  const url = new URL(buildHubInviteLink(invite))
  mutate(url.searchParams)
  return url.toString()
}

describe('hub invite rejection', () => {
  it('rejects non-https hub urls and urls with credentials/query/hash', () => {
    for (const hub of [
      'http://sync.example.com/hub',
      'https://user:pass@sync.example.com/hub',
      'https://sync.example.com/hub?x=1',
      'https://sync.example.com/hub#frag',
      'not a url',
    ]) {
      expect(parseHubInviteLink(linkWith((p) => p.set('hub', hub)), { now: NOW })).toEqual({
        ok: false,
        reason: 'hub-url',
      })
    }
  })

  it('rejects missing fields', () => {
    for (const name of ['v', 'hub', 'vaultId', 'inviteId', 'inviteSecret', 'vk', 'expiresAt']) {
      expect(parseHubInviteLink(linkWith((p) => p.delete(name)), { now: NOW })).toEqual({
        ok: false,
        reason: 'missing',
      })
    }
    expect(parseHubInviteLink(linkWith((p) => p.set('inviteId', '')), { now: NOW })).toEqual({
      ok: false,
      reason: 'missing',
    })
  })

  it('rejects expired invites; `now` equal to expiresAt is already expired', () => {
    const link = buildHubInviteLink(invite)
    expect(parseHubInviteLink(link, { now: invite.expiresAt - 1 })).toEqual({ ok: true, invite })
    expect(parseHubInviteLink(link, { now: invite.expiresAt })).toEqual({ ok: false, reason: 'expired' })
    expect(parseHubInviteLink(link, { now: invite.expiresAt + 1 })).toEqual({ ok: false, reason: 'expired' })
    // 不给 now 只做结构校验（由调用方决定何时判过期）。
    expect(parseHubInviteLink(link)).toEqual({ ok: true, invite })
  })

  it('fails closed when opts.now is not a finite number', () => {
    const link = buildHubInviteLink(invite)
    expect(parseHubInviteLink(link, { now: Number.NaN })).toEqual({ ok: false, reason: 'expired' })
    expect(parseHubInviteLink(link, { now: Number.POSITIVE_INFINITY })).toEqual({
      ok: false,
      reason: 'expired',
    })
  })

  it('does not throw on non-string input and rejects oversized links (H0 L-1)', () => {
    const link = buildHubInviteLink(invite)
    for (const bad of [null, undefined, 123, {}, []]) {
      expect(parseHubInviteLink(bad as unknown as string)).toEqual({
        ok: false,
        reason: 'malformed',
      })
    }
    const padded = `${link}&pad=${'x'.repeat(HUB_MAX_INVITE_LINK_LENGTH)}`
    expect(padded.length).toBeGreaterThan(HUB_MAX_INVITE_LINK_LENGTH)
    expect(parseHubInviteLink(padded, { now: NOW })).toEqual({ ok: false, reason: 'malformed' })
    // Exactly at the limit is still structurally parsed.
    const full = link + '&' + 'x'.repeat(HUB_MAX_INVITE_LINK_LENGTH - link.length - 1)
    expect(full.length).toBe(HUB_MAX_INVITE_LINK_LENGTH)
    expect(parseHubInviteLink(full, { now: NOW })).toEqual({ ok: true, invite })
  })

  it('rejects extra outer path, userinfo, port and fragment on the obsidian URL', () => {
    const link = buildHubInviteLink(invite)
    const query = link.slice(link.indexOf('?'))
    for (const bad of [
      `obsidian://bz-sync-hub/extra${query}`,
      `obsidian://bz-sync-hub//${query}`,
      `obsidian://user@bz-sync-hub${query}`,
      `obsidian://user:pw@bz-sync-hub${query}`,
      `obsidian://bz-sync-hub:123${query}`,
      `${link}#frag`,
      `${link}#`,
    ]) {
      expect(parseHubInviteLink(bad, { now: NOW })).toEqual({ ok: false, reason: 'malformed' })
    }
    // A single trailing slash on the action is tolerated.
    expect(parseHubInviteLink(`obsidian://bz-sync-hub/${query}`, { now: NOW })).toEqual({
      ok: true,
      invite,
    })
  })

  it('rejects wrong action, version, ids, secrets, expiry and duplicate params', () => {
    const link = buildHubInviteLink(invite)
    expect(parseHubInviteLink(link.replace('obsidian://bz-sync-hub?', 'obsidian://bz-sync-pair?'))).toEqual({
      ok: false,
      reason: 'action',
    })
    expect(parseHubInviteLink('https://sync.example.com/hub')).toEqual({ ok: false, reason: 'action' })
    expect(parseHubInviteLink('')).toEqual({ ok: false, reason: 'malformed' })
    expect(parseHubInviteLink('not a url')).toEqual({ ok: false, reason: 'malformed' })

    expect(parseHubInviteLink(linkWith((p) => p.set('v', '2')))).toEqual({ ok: false, reason: 'version' })
    expect(parseHubInviteLink(linkWith((p) => p.set('v', '1.0')))).toEqual({ ok: false, reason: 'version' })
    expect(parseHubInviteLink(linkWith((p) => p.set('vaultId', 'AAAA')))).toEqual({
      ok: false,
      reason: 'vault-id',
    })
    expect(parseHubInviteLink(linkWith((p) => p.set('vaultId', `${vaultId}A`)))).toEqual({
      ok: false,
      reason: 'vault-id',
    })
    expect(parseHubInviteLink(linkWith((p) => p.set('inviteSecret', 'AAAA')))).toEqual({
      ok: false,
      reason: 'invite-secret',
    })
    expect(parseHubInviteLink(linkWith((p) => p.set('vk', b64url(new Uint8Array(31)))))).toEqual({
      ok: false,
      reason: 'vk',
    })
    expect(parseHubInviteLink(linkWith((p) => p.set('inviteId', 'x'.repeat(129))))).toEqual({
      ok: false,
      reason: 'invite-id',
    })
    expect(parseHubInviteLink(linkWith((p) => p.set('inviteId', 'bad id')))).toEqual({
      ok: false,
      reason: 'invite-id',
    })
    expect(parseHubInviteLink(linkWith((p) => p.set('expiresAt', 'soon')))).toEqual({
      ok: false,
      reason: 'expires-at',
    })
    expect(parseHubInviteLink(linkWith((p) => p.set('expiresAt', '0')))).toEqual({
      ok: false,
      reason: 'expires-at',
    })
    expect(
      parseHubInviteLink(linkWith((p) => p.set('expiresAt', String(Number.MAX_SAFE_INTEGER + 1)))),
    ).toEqual({ ok: false, reason: 'expires-at' })
    expect(parseHubInviteLink(linkWith((p) => p.append('vk', vk)))).toEqual({
      ok: false,
      reason: 'malformed',
    })
  })

  it('ignores unknown params (forward compatible)', () => {
    expect(parseHubInviteLink(linkWith((p) => p.set('future', 'x')), { now: NOW })).toEqual({
      ok: true,
      invite,
    })
  })

  it('refuses to build invalid invites', () => {
    expect(() => buildHubInviteLink({ ...invite, hubUrl: 'http://sync.example.com' })).toThrow(
      'bad-hub-invite',
    )
    expect(() => buildHubInviteLink({ ...invite, vaultId: 'short' })).toThrow('bad-hub-invite')
    expect(() => buildHubInviteLink({ ...invite, expiresAt: 0 })).toThrow('bad-hub-invite')
    expect(() => buildHubInviteLink({ ...invite, v: 2 as 1 })).toThrow('bad-hub-invite')
  })
})

describe('hub protocol primitives', () => {
  it('base64url is unpadded and strict about canonical tails', () => {
    const bytes = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255])
    expect(toBase64Url(bytes)).toBe(b64url(bytes))
    expect(Array.from(fromBase64Url(b64url(bytes)) ?? [])).toEqual(Array.from(bytes))
    expect(fromBase64Url('AAAA=')).toBeNull()
    expect(fromBase64Url('AA+A')).toBeNull()
    expect(fromBase64Url('AA/A')).toBeNull()
    expect(fromBase64Url('A')).toBeNull()
    // 16 zero bytes end in two zero tail bits; flipping only those bits is non-canonical.
    expect(fromBase64Url('AAAAAAAAAAAAAAAAAAAAAA')).not.toBeNull()
    expect(fromBase64Url('AAAAAAAAAAAAAAAAAAAAAB')).toBeNull()
  })

  it('validates ids, keys and blob ids', () => {
    expect(isHubVaultId(vaultId)).toBe(true)
    expect(isHubVaultId(vaultId.slice(0, 21))).toBe(false)
    expect(isHubVaultId('A'.repeat(22))).toBe(true)
    expect(isHubVaultId(`${'A'.repeat(22)}B`)).toBe(false)
    expect(isHubVaultId(`${'A'.repeat(21)}+`)).toBe(false)

    expect(isHubVaultKey(vk)).toBe(true)
    expect(isHubVaultKey(b64url(new Uint8Array(31)))).toBe(false)
    expect(isHubVaultKey(b64url(new Uint8Array(33)))).toBe(false)

    expect(isHubInviteSecret(inviteSecret)).toBe(true)
    expect(isHubInviteSecret('short')).toBe(false)
    expect(isHubBlobId(vk)).toBe(true)
    expect(isHubBlobId(vaultId)).toBe(false)

    expect(isHubInviteId('abc_DEF-123')).toBe(true)
    expect(isHubInviteId('x'.repeat(128))).toBe(true)
    expect(isHubInviteId('x'.repeat(129))).toBe(false)
    expect(isHubInviteId('')).toBe(false)
    expect(isHubInviteId('a b')).toBe(false)
    expect(isHubInviteId('a+b')).toBe(false)

    expect(isHubEntryKey('_vaultmeta')).toBe(true)
    expect(isHubEntryKey('A'.repeat(22))).toBe(true)
    expect(isHubEntryKey('A'.repeat(21))).toBe(false)
    expect(isHubEntryKey('A'.repeat(23))).toBe(false)
    expect(isHubEntryKey('f\0notes/a.md')).toBe(false)
  })

  it('builds logical entry keys and rejects empty parts or embedded NUL (H0 L-2)', () => {
    expect(hubFileLogicalKey('notes/a.md')).toBe('f\0notes/a.md')
    expect(hubRecordLogicalKey('bz-bill:transactions', 'rec-1')).toBe(
      'd\0bz-bill:transactions\0rec-1',
    )
    for (const bad of ['', 'a\0b', '\0', null, undefined]) {
      expect(() => hubFileLogicalKey(bad as unknown as string)).toThrow('bad-logical-key')
    }
    expect(() => hubRecordLogicalKey('a\0b', 'c')).toThrow('bad-logical-key')
    expect(() => hubRecordLogicalKey('a', 'b\0c')).toThrow('bad-logical-key')
    expect(() => hubRecordLogicalKey('', 'c')).toThrow('bad-logical-key')
    expect(() => hubRecordLogicalKey('a', '')).toThrow('bad-logical-key')
    // NUL separator collisions are no longer constructible.
    expect(() => hubRecordLogicalKey('a\0b', 'c')).toThrow('bad-logical-key')
  })

  it('validates entry meta shapes', () => {
    const h = 'a'.repeat(64)
    expect(isHubEntryMeta({ k: 'f', p: 'notes/a.md', h, s: 12, m: NOW })).toBe(true)
    expect(isHubEntryMeta({ k: 'f', p: 'notes/a.md', h, s: 12, m: NOW, t: NOW })).toBe(true)
    expect(isHubEntryMeta({ k: 'd', c: 'bz-bill:transactions', i: 'rec-1', h })).toBe(true)
    expect(isHubEntryMeta({ k: 'd', c: 'bz-bill:transactions', i: 'rec-1', h, t: NOW })).toBe(true)
    expect(isHubEntryMeta(null)).toBe(false)
    expect(isHubEntryMeta([])).toBe(false)
    expect(isHubEntryMeta({ k: 'x', h })).toBe(false)
    expect(isHubEntryMeta({ k: 'f', p: '', h, s: 12, m: NOW })).toBe(false)
    expect(isHubEntryMeta({ k: 'f', p: 'a', h: 'xyz', s: 12, m: NOW })).toBe(false)
    expect(isHubEntryMeta({ k: 'f', p: 'a', h: h.toUpperCase(), s: 12, m: NOW })).toBe(false)
    expect(isHubEntryMeta({ k: 'f', p: 'a', h, s: -1, m: NOW })).toBe(false)
    expect(isHubEntryMeta({ k: 'f', p: 'a', h, s: 1.5, m: NOW })).toBe(false)
    expect(isHubEntryMeta({ k: 'd', c: 'c', i: '', h })).toBe(false)
    expect(isHubEntryMeta({ k: 'd', c: 'c', i: 'i', h, t: 'now' })).toBe(false)
    // k:'v' — the reserved _vaultmeta entry meta (H0 M-2).
    expect(isHubEntryMeta({ k: 'v', h, s: 123, m: NOW })).toBe(true)
    expect(isHubEntryMeta({ k: 'v', h, s: 0, m: NOW, t: NOW })).toBe(true)
    expect(isHubEntryMeta({ k: 'v', h, s: -1, m: NOW })).toBe(false)
    expect(isHubEntryMeta({ k: 'v', h, s: 1.5, m: NOW })).toBe(false)
    expect(isHubEntryMeta({ k: 'v', h: 'xyz', s: 1, m: NOW })).toBe(false)
    expect(isHubEntryMeta({ k: 'v', h: h.toUpperCase(), s: 1, m: NOW })).toBe(false)
    expect(isHubEntryMeta({ k: 'v', h, s: 1 })).toBe(false)
    expect(isHubEntryMeta({ k: 'v', h, s: 1, m: NOW, t: 'now' })).toBe(false)
  })

  it('hubVaultMetaEntryMeta binds the canonical vault meta JSON with sha256 + byte length', () => {
    const meta: HubVaultMeta = {
      name: '我的库',
      createdAt: 1_800_000_000_000,
      format: 'bz-hub/1',
      minClient: '0.2.0',
    }
    const canonical = JSON.stringify({
      name: '我的库',
      createdAt: 1_800_000_000_000,
      format: 'bz-hub/1',
      minClient: '0.2.0',
    })
    expect(canonicalHubVaultMetaJson(meta)).toBe(canonical)
    expect(hubVaultMetaEntryMeta(meta, NOW)).toEqual({
      k: 'v',
      h: createHash('sha256').update(canonical, 'utf8').digest('hex'),
      s: Buffer.byteLength(canonical, 'utf8'),
      m: NOW,
    })
    // Field order of the input object does not change the binding.
    const reordered: HubVaultMeta = {
      minClient: meta.minClient,
      format: meta.format,
      createdAt: meta.createdAt,
      name: meta.name,
    }
    expect(hubVaultMetaEntryMeta(reordered, NOW)).toEqual(hubVaultMetaEntryMeta(meta, NOW))
    expect(() => hubVaultMetaEntryMeta({ ...meta, name: '' }, NOW)).toThrow('bad-vault-meta')
    expect(() => hubVaultMetaEntryMeta(meta, Number.NaN)).toThrow('bad-entry-mtime')
  })

  it('validates vault meta shapes', () => {
    const meta = { name: '我的库', createdAt: NOW, format: 'bz-hub/1', minClient: '0.2.0' }
    expect(isHubVaultMeta(meta)).toBe(true)
    expect(isHubVaultMeta({ ...meta, format: 'bz-hub/2' })).toBe(false)
    expect(isHubVaultMeta({ ...meta, name: '' })).toBe(false)
    expect(isHubVaultMeta({ ...meta, createdAt: 0 })).toBe(false)
    expect(isHubVaultMeta({ ...meta, minClient: '' })).toBe(false)
    expect(isHubVaultMeta(null)).toBe(false)
  })

  it('fails closed when validators receive non-string runtime values', () => {
    // Server code validates untrusted JSON; wrong runtime types must be rejected, not throw.
    expect(fromBase64Url(123 as unknown as string)).toBeNull()
    expect(isHubVaultId(null as unknown as string)).toBe(false)
    expect(isHubInviteId(null as unknown as string)).toBe(false)
    expect(isHubEntryKey({} as unknown as string)).toBe(false)
    expect(normalizeHubUrl(null as unknown as string)).toBeNull()
    expect(isHubEntryMeta(null)).toBe(false)
    expect(isHubVaultMeta('x')).toBe(false)
  })

  it('normalizes hub urls and rejects non-https variants', () => {
    expect(normalizeHubUrl('https://Sync.Example.com:443/hub/')).toBe('https://sync.example.com/hub')
    expect(normalizeHubUrl('https://sync.example.com')).toBe('https://sync.example.com')
    expect(normalizeHubUrl('https://sync.example.com/')).toBe('https://sync.example.com')
    expect(normalizeHubUrl('https://sync.example.com:8443/')).toBe('https://sync.example.com:8443')
    for (const bad of [
      'http://sync.example.com',
      'ftp://sync.example.com',
      'https://u:p@sync.example.com',
      'https://sync.example.com/?a=1',
      'https://sync.example.com/#x',
      'not a url',
      '',
      'https://sync.example.com/a b',
      // H0 L-1 hardening: bare '@' authority, empty query/hash markers and size limits.
      'https://@sync.example.com',
      'https://@sync.example.com/hub',
      'https://sync.example.com/hub?',
      'https://sync.example.com/hub#',
      `https://sync.example.com/${'a'.repeat(HUB_MAX_HUB_PATH_LENGTH)}`,
      `https://${'a'.repeat(HUB_MAX_HUB_URL_LENGTH)}.example.com`,
    ]) {
      expect(normalizeHubUrl(bad)).toBeNull()
    }
    // Build refuses an overlong hub URL too.
    expect(() =>
      buildHubInviteLink({
        ...invite,
        hubUrl: `https://sync.example.com/${'a'.repeat(HUB_MAX_HUB_PATH_LENGTH)}`,
      }),
    ).toThrow('bad-hub-invite')
    // A path right at the limit is accepted (and still normalized).
    const atLimit = `https://sync.example.com/${'a'.repeat(HUB_MAX_HUB_PATH_LENGTH - 1)}`
    expect(normalizeHubUrl(atLimit)).toBe(atLimit)
  })
})
