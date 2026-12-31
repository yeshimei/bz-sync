import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  _resetRevokedForTests,
  builtinRevokedHit,
  checkRevoked,
  clearRevoked,
  markRevoked,
  refreshRevokedList,
  revokedCode,
  setRevokedBackend,
  setRevokedHttp,
  type RevokedBackend,
} from '../src/license/revoked'
import { setVerifyPublicKeysForTest, resetVerifyPublicKeysForTest } from '../src/license/verify'

const b64url = (buf: Buffer): string =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function issue(payload: object, key: KeyObject): string {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
  const signer = createSign('sha256')
  signer.update(bytes)
  const sig = signer.sign({ key, dsaEncoding: 'ieee-p1363' })
  return `BZS2.${b64url(bytes)}.${b64url(sig)}`
}

function signDoc(ids: string[], hashes: string[], updatedAt: number, key: KeyObject): string {
  const text = ['bzs-revoked', '1', String(updatedAt), ids.join(','), hashes.join(',')].join('\n')
  const signer = createSign('sha256')
  signer.update(Buffer.from(text, 'utf8'))
  const sig = signer.sign({ key, dsaEncoding: 'ieee-p1363' })
  return JSON.stringify({ v: 1, updatedAt, ids, hashes, sig: b64url(sig) })
}

const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const pub = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')

class MemoryBackend implements RevokedBackend {
  data: Record<string, unknown> = {}
  read(): unknown {
    return this.data
  }
  write(patch: Record<string, unknown>): void {
    Object.assign(this.data, patch)
  }
}

const NOW = 1_700_000_000_000

afterEach(() => {
  _resetRevokedForTests()
  resetVerifyPublicKeysForTest()
})

describe('停用名单三源拉取与验签', () => {
  it('验签通过的名单按 id 命中', async () => {
    const backend = new MemoryBackend()
    setRevokedBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    setRevokedHttp(async () => signDoc(['S-9'], [], NOW, pair.privateKey))

    const code = issue({ v: 2, id: 'S-9', exp: 0 }, pair.privateKey)
    expect(await checkRevoked(code, { now: NOW })).toBe('hit')
    expect(revokedCode()).toBe(code)
  })

  it('不在名单内返回 clear', async () => {
    const backend = new MemoryBackend()
    setRevokedBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    setRevokedHttp(async () => signDoc(['S-9'], [], NOW, pair.privateKey))
    const code = issue({ v: 2, id: 'S-10', exp: 0 }, pair.privateKey)
    expect(await checkRevoked(code, { now: NOW })).toBe('clear')
  })

  it('验不过的名单整条丢弃，保留旧缓存', async () => {
    const backend = new MemoryBackend()
    backend.data.revokedCache = { fetchedAt: NOW, ids: ['OLD-1'], hashes: [], sig: 'old' }
    setRevokedBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    setRevokedHttp(async () => signDoc(['NEW-1'], [], NOW, other.privateKey))
    const code = issue({ v: 2, id: 'X-1', exp: 0 }, pair.privateKey)
    const verdict = await checkRevoked(code, { now: NOW })
    expect(verdict).toBe('clear')
    expect((backend.data.revokedCache as { ids: string[] }).ids).toEqual(['OLD-1'])
  })

  it('没有任何本地依据返回 unknown；内置空快照不拦码', async () => {
    const backend = new MemoryBackend()
    setRevokedBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    setRevokedHttp(async () => null)
    const code = issue({ v: 2, id: 'S-11', exp: 0 }, pair.privateKey)
    expect(await checkRevoked(code, { now: NOW })).toBe('unknown')
    expect(await builtinRevokedHit(code)).toBe(false)
  })

  it('首源失败二源兜底', async () => {
    const backend = new MemoryBackend()
    setRevokedBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    const http = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(signDoc(['S-7'], [], NOW, pair.privateKey))
    setRevokedHttp(http)
    const code = issue({ v: 2, id: 'S-7', exp: 0 }, pair.privateKey)
    expect(await checkRevoked(code, { now: NOW })).toBe('hit')
  })
})

describe('缓存节奏与强制复核', () => {
  it('24h 内不重复拉新；force 跳过节奏', async () => {
    const backend = new MemoryBackend()
    setRevokedBackend(backend)
    setVerifyPublicKeysForTest(pub, null)
    const http = vi.fn(async () => signDoc(['C-1'], [], NOW, pair.privateKey))
    setRevokedHttp(http)

    await refreshRevokedList({ now: NOW })
    expect(http).toHaveBeenCalledTimes(1)
    await refreshRevokedList({ now: NOW + 1000 })
    expect(http).toHaveBeenCalledTimes(1)
    await refreshRevokedList({ force: true, now: NOW + 1000 })
    expect(http).toHaveBeenCalledTimes(2)
  })

  it('服务端明确停用：markRevoked 记命中码，clearRevoked 清掉', () => {
    const backend = new MemoryBackend()
    setRevokedBackend(backend)
    markRevoked(issue({ v: 2, id: 'DEAD', exp: 0 }, pair.privateKey), NOW)
    expect(revokedCode()).toBeTruthy()
    clearRevoked()
    expect(revokedCode()).toBe('')
  })
})
