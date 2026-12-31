import { createHash, randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  startHubServer,
  type HubLoggerEntry,
  type HubServer,
  type HubServerOptions,
} from '../hub/src/server'
import { HubStore } from '../hub/src/store'

const ADMIN = 'H2-admin-token-0123456789-abcdefghijklmnop'
const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')
const blobIdOf = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('base64url')
const newVaultId = (): string => b64url(randomBytes(16))

interface TestClock {
  now: () => number
  ref: { t: number }
  advance: (ms: number) => void
}

function makeClock(start = 1_800_000_000_000): TestClock {
  const ref = { t: start }
  return {
    ref,
    now: () => ref.t,
    advance: (ms: number) => {
      ref.t += ms
    },
  }
}

interface RunningHub {
  hub: HubServer
  baseUrl: string
  logs: HubLoggerEntry[]
}

const running: RunningHub[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const item of running.splice(0)) await item.hub.close().catch(() => undefined)
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function tempDataDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-blob-'))
  tempDirs.push(dir)
  return dir
}

async function startAt(
  dataDir: string,
  clock: TestClock,
  extra: Partial<HubServerOptions> = {},
): Promise<RunningHub> {
  const logs: HubLoggerEntry[] = []
  const hub = await startHubServer({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    now: clock.now,
    logger: (entry) => logs.push(entry),
    sweepIntervalMs: 0,
    ...extra,
  })
  const item: RunningHub = { hub, baseUrl: hub.baseUrl, logs }
  running.push(item)
  return item
}

interface FreshHub extends RunningHub {
  dataDir: string
  clock: TestClock
}

async function freshHub(extra: Partial<HubServerOptions> = {}): Promise<FreshHub> {
  const dataDir = await tempDataDir()
  const clock = makeClock()
  const started = await startAt(dataDir, clock, extra)
  return { ...started, dataDir, clock }
}

interface HttpResult {
  status: number
  headers: Headers
  // eslint 不在测试上跑；这里只为方便读 JSON 响应
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any
  text: string
  bytes: Uint8Array
}

async function api(
  h: RunningHub | string,
  method: string,
  pathname: string,
  opts: {
    token?: string
    admin?: boolean
    body?: unknown
    rawBody?: Uint8Array | string
    headers?: Record<string, string | undefined>
  } = {},
): Promise<HttpResult> {
  const base = typeof h === 'string' ? h : h.baseUrl
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(opts.headers ?? {})) {
    if (value !== undefined) headers[name] = value
  }
  if (opts.admin) headers.authorization = `Bearer ${ADMIN}`
  else if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`
  let body: string | Uint8Array | undefined
  if (opts.rawBody !== undefined) body = opts.rawBody
  else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body)
    headers['content-type'] ??= 'application/json'
  }
  const res = await fetch(`${base}${pathname}`, { method, headers, body: body as BodyInit | undefined })
  const arr = new Uint8Array(await res.arrayBuffer())
  const text = new TextDecoder().decode(arr)
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, headers: res.headers, json, text, bytes: arr }
}

async function createVault(
  h: RunningHub,
  deviceId = 'owner',
): Promise<{ vaultId: string; token: string }> {
  const vaultId = newVaultId()
  const res = await api(h, 'POST', '/bz/v1/admin/vaults', {
    admin: true,
    body: { vaultId, device: { deviceId, platform: 'desktop' } },
  })
  expect(res.status).toBe(201)
  return { vaultId, token: res.json.deviceToken as string }
}

async function registerDevice(h: RunningHub, vaultId: string, deviceId: string): Promise<string> {
  const res = await api(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices`, {
    admin: true,
    body: { deviceId, platform: 'mobile' },
  })
  expect(res.status).toBe(200)
  return res.json.deviceToken as string
}

const blobPath = (blobId: string): string => `/bz/v1/blobs/${blobId}`
const uploadsPath = (blobId: string): string => `/bz/v1/blobs/${blobId}/uploads`
const uploadPath = (blobId: string, uploadId: string): string =>
  `/bz/v1/blobs/${blobId}/uploads/${uploadId}`

async function postUpload(
  h: RunningHub,
  token: string,
  blobId: string,
  size: unknown,
): Promise<HttpResult> {
  return api(h, 'POST', uploadsPath(blobId), { token, body: { size } })
}

async function patchUpload(
  h: RunningHub,
  token: string,
  blobId: string,
  uploadId: string,
  offset: number | string,
  chunk: Uint8Array,
  complete = false,
): Promise<HttpResult> {
  return api(h, 'PATCH', uploadPath(blobId, uploadId), {
    token,
    rawBody: chunk,
    headers: {
      'content-type': 'application/octet-stream',
      'upload-offset': String(offset),
      ...(complete ? { 'upload-complete': '1' } : {}),
    },
  })
}

async function uploadBlob(
  h: RunningHub,
  token: string,
  data: Uint8Array,
  chunkSize = 1024 * 1024,
): Promise<string> {
  const blobId = blobIdOf(data)
  const begin = await postUpload(h, token, blobId, data.length)
  expect(begin.status).toBe(201)
  const uploadId = begin.json.uploadId as string
  let offset = begin.json.offset as number
  const size = begin.json.chunkSize as number
  const step = Math.min(chunkSize, size)
  while (offset < data.length) {
    const end = Math.min(data.length, offset + step)
    const res = await patchUpload(h, token, blobId, uploadId, offset, data.subarray(offset, end), end === data.length)
    expect(res.status).toBe(200)
    offset = end
  }
  if (data.length === 0) {
    const res = await patchUpload(h, token, blobId, uploadId, 0, new Uint8Array(0), true)
    expect(res.status).toBe(200)
  }
  return blobId
}

describe('hub blob upload and download', () => {
  it('supports HEAD→POST→multi-chunk PATCH→complete→GET with correct bytes and status accounting', async () => {
    const h = await freshHub()
    const { vaultId, token } = await createVault(h)
    const data = randomBytes(1024 * 1024 + 7)
    const blobId = blobIdOf(data)

    const head0 = await api(h, 'HEAD', blobPath(blobId), { token })
    expect(head0.status).toBe(404)

    const begin = await postUpload(h, token, blobId, data.length)
    expect(begin.status).toBe(201)
    expect(begin.json).toEqual({
      ok: true,
      uploadId: expect.any(String),
      offset: 0,
      chunkSize: 1024 * 1024,
    })
    const uploadId = begin.json.uploadId as string
    expect(uploadId).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(begin.json.chunkSize).toBeLessThanOrEqual(1024 * 1024)

    const first = data.subarray(0, 1024 * 1024)
    const second = data.subarray(1024 * 1024)
    const p1 = await patchUpload(h, token, blobId, uploadId, 0, first)
    expect(p1.status).toBe(200)
    expect(p1.json).toEqual({ ok: true, offset: first.length })

    // Not complete yet: upload status is exposed via headers on HEAD.
    const midHead = await api(h, 'HEAD', uploadPath(blobId, uploadId), { token })
    expect(midHead.status).toBe(200)
    expect(midHead.headers.get('upload-offset')).toBe(String(first.length))
    expect(midHead.headers.get('upload-size')).toBe(String(data.length))
    // Blob itself is not visible before completion.
    expect((await api(h, 'HEAD', blobPath(blobId), { token })).status).toBe(404)
    const earlyGet = await api(h, 'GET', blobPath(blobId), { token })
    expect(earlyGet.status).toBe(404)
    expect(earlyGet.json).toEqual({ ok: false, error: { code: 'blob-missing', message: 'blob not found' } })

    const p2 = await patchUpload(h, token, blobId, uploadId, first.length, second, true)
    expect(p2.status).toBe(200)
    expect(p2.json).toEqual({ ok: true, complete: true, blobId })

    const head = await api(h, 'HEAD', blobPath(blobId), { token })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(data.length))
    expect(head.headers.get('accept-ranges')).toBe('bytes')
    expect(head.headers.get('content-type')).toBe('application/octet-stream')
    expect(head.bytes.length).toBe(0)

    const got = await api(h, 'GET', blobPath(blobId), { token })
    expect(got.status).toBe(200)
    expect(got.headers.get('content-type')).toBe('application/octet-stream')
    expect(got.headers.get('content-length')).toBe(String(data.length))
    expect(got.headers.get('accept-ranges')).toBe('bytes')
    expect(Buffer.from(got.bytes).equals(Buffer.from(data))).toBe(true)
    expect(blobIdOf(got.bytes)).toBe(blobId)

    const status = await api(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(status.status).toBe(200)
    expect(status.json.bytes).toBe(data.length)
    expect(status.json.seq).toBe(0)
  })

  it('handles 1-byte and 0-byte blobs, and completes an empty final chunk at offset==size', async () => {
    const h = await freshHub()
    const { token } = await createVault(h)

    const one = Uint8Array.from([42])
    const id1 = await uploadBlob(h, token, one)
    expect(id1).toBe(blobIdOf(one))
    expect((await api(h, 'GET', blobPath(id1), { token })).bytes).toEqual(one)

    const empty = new Uint8Array(0)
    const id0 = blobIdOf(empty)
    const begin = await postUpload(h, token, id0, 0)
    expect(begin.status).toBe(201)
    expect(begin.json.offset).toBe(0)
    const done = await patchUpload(h, token, id0, begin.json.uploadId as string, 0, empty, true)
    expect(done.status).toBe(200)
    expect(done.json).toEqual({ ok: true, complete: true, blobId: id0 })
    const head = await api(h, 'HEAD', blobPath(id0), { token })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe('0')
    expect((await api(h, 'GET', blobPath(id0), { token })).bytes.length).toBe(0)

    // A final empty PATCH at offset==size also completes a non-empty blob after its data was already sent.
    const payload = randomBytes(10)
    const id2 = blobIdOf(payload)
    const b2 = await postUpload(h, token, id2, payload.length)
    const uid = b2.json.uploadId as string
    expect((await patchUpload(h, token, id2, uid, 0, payload, false)).status).toBe(200)
    const emptyComplete = await patchUpload(h, token, id2, uid, payload.length, empty, true)
    expect(emptyComplete.status).toBe(200)
    expect(emptyComplete.json).toEqual({ ok: true, complete: true, blobId: id2 })
    expect(Buffer.from((await api(h, 'GET', blobPath(id2), { token })).bytes).equals(Buffer.from(payload))).toBe(true)
  })

  it('serves single byte ranges (206) and rejects invalid/unsatisfiable/multi ranges with 416', async () => {
    const h = await freshHub()
    const { token } = await createVault(h)
    const data = randomBytes(100_000)
    const blobId = await uploadBlob(h, token, data)

    const cases: Array<[string, number, number]> = [
      ['bytes=0-9', 0, 9],
      ['bytes=99000-', 99000, 99_999],
      ['bytes=50000-50099', 50000, 50099],
      ['bytes=99999-99999', 99999, 99999],
    ]
    for (const [range, start, end] of cases) {
      const res = await api(h, 'GET', blobPath(blobId), { token, headers: { range } })
      expect(res.status).toBe(206)
      expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/${data.length}`)
      expect(res.headers.get('content-length')).toBe(String(end - start + 1))
      expect(res.headers.get('accept-ranges')).toBe('bytes')
      expect(res.headers.get('content-type')).toBe('application/octet-stream')
      expect(Buffer.from(res.bytes).equals(Buffer.from(data.subarray(start, end + 1)))).toBe(true)
    }

    for (const range of [
      'bytes=100000-',
      'bytes=0-100000',
      'bytes=10-5',
      'bytes=0-1,5-6',
      'items=0-1',
      'bytes=',
      'bytes=a-b',
      'bytes=999999999999-',
    ]) {
      const res = await api(h, 'GET', blobPath(blobId), { token, headers: { range } })
      expect(res.status).toBe(416)
      expect(res.headers.get('content-range')).toBe(`bytes */${data.length}`)
      expect(res.json.ok).toBe(false)
    }

    const missing = await api(h, 'GET', blobPath(blobIdOf(randomBytes(8))), { token })
    expect(missing.status).toBe(404)
    expect(missing.json.error.code).toBe('blob-missing')
  })

  it('rejects unknown/wrong/revoked tokens and admin token on blob routes', async () => {
    const h = await freshHub()
    const { vaultId, token } = await createVault(h)
    const data = randomBytes(32)
    const blobId = await uploadBlob(h, token, data)

    for (const [method, pathname] of [
      ['HEAD', blobPath(blobId)],
      ['GET', blobPath(blobId)],
      ['POST', uploadsPath(blobId)],
      ['HEAD', uploadPath(blobId, 'A'.repeat(22))],
      ['PATCH', uploadPath(blobId, 'A'.repeat(22))],
    ] as const) {
      const missing = await api(h, method, pathname)
      expect(missing.status).toBe(401)
      const wrong = await api(h, method, pathname, { token: 'wrong-token' })
      expect(wrong.status).toBe(401)
      const asAdmin = await api(h, method, pathname, { token: ADMIN })
      expect(asAdmin.status).toBe(401)
    }
    await api(h, 'POST', `/bz/v1/admin/vaults/${vaultId}/devices/owner/revoke`, { admin: true })
    const revoked = await api(h, 'GET', blobPath(blobId), { token })
    expect(revoked.status).toBe(401)
    expect(revoked.json).toEqual({ ok: false, error: { code: 'device-revoked' } })
  })

  it('isolates vaults: a token from another vault cannot read, patch or see upload state', async () => {
    const h = await freshHub()
    const a = await createVault(h, 'owner')
    const b = await createVault(h, 'owner')
    const data = randomBytes(500)
    const blobId = blobIdOf(data)
    const beginA = await postUpload(h, a.token, blobId, data.length)
    expect(beginA.status).toBe(201)
    const uploadId = beginA.json.uploadId as string
    expect((await patchUpload(h, a.token, blobId, uploadId, 0, data.subarray(0, 100))).status).toBe(200)

    // B sees neither A's partial upload nor A's upload session.
    expect((await api(h, 'HEAD', blobPath(blobId), { token: b.token })).status).toBe(404)
    expect((await api(h, 'GET', blobPath(blobId), { token: b.token })).json.error.code).toBe('blob-missing')
    expect((await api(h, 'HEAD', uploadPath(blobId, uploadId), { token: b.token })).status).toBe(404)
    const crossPatch = await patchUpload(h, b.token, blobId, uploadId, 100, data.subarray(100))
    expect(crossPatch.status).toBe(404)
    expect(crossPatch.json.error.code).toBe('not-found')

    // B may start its own upload of the same content (not affected by A's session).
    const beginB = await postUpload(h, b.token, blobId, data.length)
    expect(beginB.status).toBe(201)
    expect(beginB.json.uploadId).not.toBe(uploadId)
    expect(beginB.json.offset).toBe(0)

    // A completes; then B cannot read A's blob with B's token? Actually same vault content exists only in A.
    const rest = await patchUpload(h, a.token, blobId, uploadId, 100, data.subarray(100))
    // total was data.length; offset 100 + rest length covers the rest, but not marked complete in helper call.
    expect([200, 400]).toContain(rest.status)
  })

  it('handles idempotent POST, offset mismatches with current offset, invalid headers/chunks and size mismatch', async () => {
    const h = await freshHub()
    const { token } = await createVault(h)
    const data = randomBytes(10)
    const blobId = blobIdOf(data)

    // Invalid sizes → 400; too-large → 413.
    for (const bad of [undefined, -1, 1.5, '10', null]) {
      const res = await postUpload(h, token, blobId, bad)
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('bad-request')
    }
    const tooBig = await postUpload(h, token, blobId, 64 * 1024 * 1024 + 34)
    expect(tooBig.status).toBe(413)
    expect(tooBig.json.error.code).toBe('too-large')

    const begin = await postUpload(h, token, blobId, data.length)
    expect(begin.status).toBe(201)
    const uploadId = begin.json.uploadId as string

    // Same size re-POST → same uploadId & current offset; different size → 409 size-mismatch.
    const again = await postUpload(h, token, blobId, data.length)
    expect(again.status).toBe(201)
    expect(again.json.uploadId).toBe(uploadId)
    expect(again.json.offset).toBe(0)
    const diff = await postUpload(h, token, blobId, data.length + 1)
    expect(diff.status).toBe(409)
    expect(diff.json.error.code).toBe('size-mismatch')

    expect((await patchUpload(h, token, blobId, uploadId, 0, data.subarray(0, 3))).json).toEqual({
      ok: true,
      offset: 3,
    })
    const resumed = await postUpload(h, token, blobId, data.length)
    expect(resumed.json.uploadId).toBe(uploadId)
    expect(resumed.json.offset).toBe(3)

    // Stale / future offset → 409 with parseable current offset; nothing appended.
    for (const offset of [2, 4]) {
      const stale = await patchUpload(h, token, blobId, uploadId, offset, data.subarray(3, 5))
      expect(stale.status).toBe(409)
      expect(stale.json.ok).toBe(false)
      expect(stale.json.error.code).toBe('offset-mismatch')
      expect(stale.json.error.offset).toBe(3)
    }
    const mid = await api(h, 'HEAD', uploadPath(blobId, uploadId), { token })
    expect(mid.headers.get('upload-offset')).toBe('3')

    // Invalid headers → 400.
    for (const headers of [
      { 'content-type': 'application/octet-stream' },
      { 'content-type': 'application/octet-stream', 'upload-offset': 'abc' },
      { 'content-type': 'application/octet-stream', 'upload-offset': '-1' },
      { 'content-type': 'application/octet-stream', 'upload-offset': '3', 'upload-complete': 'yes' },
      { 'content-type': 'application/octet-stream', 'upload-offset': '3', 'upload-complete': '2' },
    ]) {
      const res = await api(h, 'PATCH', uploadPath(blobId, uploadId), {
        token,
        rawBody: data.subarray(3, 5),
        headers,
      })
      expect(res.status).toBe(400)
    }

    // Malformed upload ids / blob ids → 400.
    expect((await api(h, 'PATCH', `/bz/v1/blobs/${blobId}/uploads/short`, {
      token,
      rawBody: data.subarray(3),
      headers: { 'upload-offset': '3' },
    })).status).toBe(400)
    expect((await api(h, 'HEAD', '/bz/v1/blobs/not-a-blob-id', { token })).status).toBe(400)
    expect((await api(h, 'POST', '/bz/v1/blobs/not-a-blob-id/uploads', { token, body: { size: 1 } })).status).toBe(400)

    // Chunk larger than 1 MiB → 413 and nothing appended.
    const tooLong = await patchUpload(h, token, blobId, uploadId, 3, new Uint8Array(1024 * 1024 + 1))
    expect(tooLong.status).toBe(413)
    expect(tooLong.json.error.code).toBe('too-large')
    // Chunk that would exceed the declared total → 400 and nothing appended.
    const exceeding = await patchUpload(h, token, blobId, uploadId, 3, new Uint8Array(8))
    expect(exceeding.status).toBe(400)
    const stillMid = await api(h, 'HEAD', uploadPath(blobId, uploadId), { token })
    expect(stillMid.headers.get('upload-offset')).toBe('3')

    // Still resumable at offset 3 and completes correctly.
    const done = await patchUpload(h, token, blobId, uploadId, 3, data.subarray(3), true)
    expect(done.status).toBe(200)
    expect(done.json).toEqual({ ok: true, complete: true, blobId })
  })

  it('after completion POST returns exists:true without creating a new upload; repeated final PATCH is 404', async () => {
    const h = await freshHub()
    const { token } = await createVault(h)
    const data = randomBytes(1234)
    const blobId = await uploadBlob(h, token, data)
    const exists = await postUpload(h, token, blobId, data.length)
    expect(exists.status).toBe(200)
    expect(exists.json).toEqual({ ok: true, exists: true, blobId })
    // A different size still reports exists (no new session is created for an existing blob).
    const exists2 = await postUpload(h, token, blobId, 5)
    expect(exists2.status).toBe(200)
    expect(exists2.json.exists).toBe(true)
    // Non-existent upload id is 404.
    const late = await patchUpload(h, token, blobId, 'A'.repeat(22), 0, data, true)
    expect(late.status).toBe(404)
  })
})

describe('hub blob failure paths', () => {
  it('rejects hash or total-length mismatch on completion, does not publish the blob, and cleans the session', async () => {
    const h = await freshHub()
    const { token } = await createVault(h)
    // Hash mismatch: blobId belongs to different content.
    const expected = randomBytes(5)
    const wrongBlobId = blobIdOf(expected)
    const begin = await postUpload(h, token, wrongBlobId, 5)
    const uploadId = begin.json.uploadId as string
    const bad = await patchUpload(h, token, wrongBlobId, uploadId, 0, Uint8Array.from([1, 2, 3, 4, 5]), true)
    expect(bad.status).toBe(400)
    expect(bad.json.error.code).toBe('blob-mismatch')
    expect((await api(h, 'HEAD', blobPath(wrongBlobId), { token })).status).toBe(404)
    expect((await api(h, 'HEAD', uploadPath(wrongBlobId, uploadId), { token })).status).toBe(404)
    // Session is gone: POST again creates a fresh upload with offset 0.
    const restarted = await postUpload(h, token, wrongBlobId, 5)
    expect(restarted.status).toBe(201)
    expect(restarted.json.uploadId).not.toBe(uploadId)
    expect(restarted.json.offset).toBe(0)
    // Complete it with the right bytes this time.
    const uid2 = restarted.json.uploadId as string
    const ok = await patchUpload(h, token, wrongBlobId, uid2, 0, expected, true)
    expect(ok.status).toBe(200)

    // Total-length mismatch: declare 6, send 5 and mark complete.
    const data2 = randomBytes(5)
    const id2 = blobIdOf(data2)
    const b2 = await postUpload(h, token, id2, 6)
    const uid3 = b2.json.uploadId as string
    const short = await patchUpload(h, token, id2, uid3, 0, data2, true)
    expect(short.status).toBe(400)
    expect(short.json.error.code).toBe('blob-mismatch')
    expect((await api(h, 'HEAD', blobPath(id2), { token })).status).toBe(404)
    expect((await api(h, 'HEAD', uploadPath(id2, uid3), { token })).status).toBe(404)
  })

  it('rejects premature completion (offset != received) with offset-mismatch and keeps the session', async () => {
    const h = await freshHub()
    const { token } = await createVault(h)
    const data = randomBytes(10)
    const blobId = blobIdOf(data)
    const begin = await postUpload(h, token, blobId, data.length)
    const uploadId = begin.json.uploadId as string
    const premature = await patchUpload(h, token, blobId, uploadId, 3, data, true)
    expect(premature.status).toBe(409)
    expect(premature.json.error.code).toBe('offset-mismatch')
    expect(premature.json.error.offset).toBe(0)
    expect((await patchUpload(h, token, blobId, uploadId, 0, data, true)).status).toBe(200)
  })

  it('serializes concurrent PATCHes to one upload: one appends, the other gets offset-mismatch', async () => {
    const h = await freshHub()
    const { token } = await createVault(h)
    const data = randomBytes(20)
    const blobId = blobIdOf(data)
    const begin = await postUpload(h, token, blobId, data.length)
    const uploadId = begin.json.uploadId as string
    const [a, b] = await Promise.all([
      patchUpload(h, token, blobId, uploadId, 0, data.subarray(0, 10)),
      patchUpload(h, token, blobId, uploadId, 0, data.subarray(10, 20)),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const winner = a.status === 200 ? a : b
    expect(winner.json.offset).toBe(10)
    const loser = a.status === 200 ? b : a
    expect(loser.json.error.code).toBe('offset-mismatch')
    expect(loser.json.error.offset).toBe(10)

    // The surviving bytes must be exactly the first ten (no interleaving); finish and verify hash.
    const rest = await patchUpload(h, token, blobId, uploadId, 10, data.subarray(10), true)
    if (rest.status === 200) {
      expect(Buffer.from((await api(h, 'GET', blobPath(blobId), { token })).bytes).equals(Buffer.from(data))).toBe(true)
    } else {
      // If the winning chunk was the second half, the hash check fails and the upload is discarded.
      expect(rest.status).toBe(400)
      expect(rest.json.error.code).toBe('blob-mismatch')
      expect((await api(h, 'HEAD', blobPath(blobId), { token })).status).toBe(404)
    }
  })

  it('never publishes a corrupt .part (tampered bytes fail the completion hash check)', async () => {
    const h = await freshHub()
    const { vaultId, token } = await createVault(h)
    const data = randomBytes(12)
    const blobId = blobIdOf(data)
    const begin = await postUpload(h, token, blobId, data.length)
    const uploadId = begin.json.uploadId as string
    expect((await patchUpload(h, token, blobId, uploadId, 0, data.subarray(0, 6))).status).toBe(200)
    const partPath = path.join(h.dataDir, 'vaults', vaultId, 'uploads', `${uploadId}.part`)
    const tampered = await fsp.readFile(partPath)
    tampered[0] = tampered[0]! ^ 1
    await fsp.writeFile(partPath, tampered)
    const done = await patchUpload(h, token, blobId, uploadId, 6, data.subarray(6), true)
    expect(done.status).toBe(400)
    expect(done.json.error.code).toBe('blob-mismatch')
    expect((await api(h, 'HEAD', blobPath(blobId), { token })).status).toBe(404)
  })
})

describe('hub blob quota and upload rate limiting', () => {
  it('enforces quota with finalized bytes + full reservations of active uploads', async () => {
    const h = await freshHub({ defaultQuotaBytes: 100 })
    const { vaultId, token } = await createVault(h)
    const d1 = randomBytes(60)
    const id1 = blobIdOf(d1)
    const b1 = await postUpload(h, token, id1, 60)
    expect(b1.status).toBe(201)

    // 60 reserved by the active upload + 50 > 100 → rejected before creating a session.
    const d2 = randomBytes(40)
    const id2 = blobIdOf(d2)
    const rejected = await postUpload(h, token, id2, 50)
    expect(rejected.status).toBe(413)
    expect(rejected.json.error.code).toBe('quota-exceeded')
    const uploadsDir = path.join(h.dataDir, 'vaults', vaultId, 'uploads')
    expect((await fsp.readdir(uploadsDir)).filter((n) => n.endsWith('.json'))).toHaveLength(1)

    // Completing the first blob releases its reservation and makes it finalized bytes.
    expect((await patchUpload(h, token, id1, b1.json.uploadId as string, 0, d1, true)).status).toBe(200)
    let status = await api(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(status.json.bytes).toBe(60)

    // 60 used + 41 > 100 → still rejected; 60 used + 40 = 100 → allowed (boundary).
    const tooMuch = await postUpload(h, token, id2, 41)
    expect(tooMuch.status).toBe(413)
    expect(tooMuch.json.error.code).toBe('quota-exceeded')
    const ok2 = await postUpload(h, token, id2, 40)
    expect(ok2.status).toBe(201)
    expect((await patchUpload(h, token, id2, ok2.json.uploadId as string, 0, d2, true)).status).toBe(200)
    status = await api(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(status.json.bytes).toBe(100)

    // Existing blob still reports exists even when quota is full (no new bytes).
    expect((await postUpload(h, token, id1, 60)).json).toEqual({ ok: true, exists: true, blobId: id1 })
    // Any new upload is now over quota.
    const d3 = randomBytes(1)
    const over = await postUpload(h, token, blobIdOf(d3), 1)
    expect(over.status).toBe(413)
    expect(over.json.error.code).toBe('quota-exceeded')
  })

  it('rate-limits PATCH upload bytes per device, keeps offset, and resets with Retry-After clock', async () => {
    const h = await freshHub({ uploadRateLimit: { bytes: 600_000, windowMs: 60_000 } })
    const { vaultId, token } = await createVault(h)
    const data = randomBytes(900_000)
    const blobId = blobIdOf(data)
    const begin = await postUpload(h, token, blobId, data.length)
    const uploadId = begin.json.uploadId as string

    expect((await patchUpload(h, token, blobId, uploadId, 0, data.subarray(0, 300_000))).status).toBe(200)
    expect((await patchUpload(h, token, blobId, uploadId, 300_000, data.subarray(300_000, 600_000))).status).toBe(200)

    const other = await createVault(h, 'other-device')
    const tiny = Uint8Array.from([7])
    const otherBegin = await postUpload(h, other.token, blobIdOf(tiny), 1)
    expect(otherBegin.status).toBe(201)

    const limited = await patchUpload(h, token, blobId, uploadId, 600_000, data.subarray(600_000))
    expect(limited.status).toBe(429)
    expect(limited.json.error).toMatchObject({ code: 'rate-limited', retryAfterSec: 60 })
    expect(limited.headers.get('retry-after')).toBe('60')
    // Nothing was appended and no rate budget consumed by the rejected attempt.
    const mid = await api(h, 'HEAD', uploadPath(blobId, uploadId), { token })
    expect(mid.headers.get('upload-offset')).toBe('600000')

    // A different device has its own byte bucket.
    expect((await patchUpload(h, other.token, blobIdOf(tiny), otherBegin.json.uploadId as string, 0, tiny, true)).status).toBe(200)

    h.clock.advance(59_000)
    const almost = await patchUpload(h, token, blobId, uploadId, 600_000, data.subarray(600_000))
    expect(almost.status).toBe(429)
    expect(almost.json.error.retryAfterSec).toBe(1)
    expect(almost.headers.get('retry-after')).toBe('1')
    h.clock.advance(1_000)
    const done = await patchUpload(h, token, blobId, uploadId, 600_000, data.subarray(600_000), true)
    expect(done.status).toBe(200)
    expect(done.json).toEqual({ ok: true, complete: true, blobId })
    expect(Buffer.from((await api(h, 'GET', blobPath(blobId), { token })).bytes).equals(Buffer.from(data))).toBe(true)
  })
})

describe('hub blob session cleanup and GC', () => {
  const uploadsDirOf = (h: FreshHub, vaultId: string): string =>
    path.join(h.dataDir, 'vaults', vaultId, 'uploads')

  it('cleans idle upload sessions after 1h (json + part) and lets POST start a fresh session', async () => {
    const h = await freshHub({ uploadRateLimit: { bytes: 10 * 1024 * 1024, windowMs: 60_000 } })
    const { vaultId, token } = await createVault(h)
    const data = randomBytes(100)
    const blobId = blobIdOf(data)
    const begin = await postUpload(h, token, blobId, data.length)
    const uploadId = begin.json.uploadId as string
    expect((await patchUpload(h, token, blobId, uploadId, 0, data.subarray(0, 10))).status).toBe(200)
    const dir = uploadsDirOf(h, vaultId)
    expect((await fsp.readdir(dir)).sort()).toEqual([`${uploadId}.json`, `${uploadId}.part`].sort())

    h.clock.advance(60 * 60 * 1000 - 1)
    await h.hub.sweepStorage()
    expect((await api(h, 'HEAD', uploadPath(blobId, uploadId), { token })).status).toBe(200)

    h.clock.advance(1)
    await h.hub.sweepStorage()
    expect((await api(h, 'HEAD', uploadPath(blobId, uploadId), { token })).status).toBe(404)
    expect(await fsp.readdir(dir)).toEqual([])
    // Same device+size POST starts a brand-new upload (no stale session/bytes).
    const again = await postUpload(h, token, blobId, data.length)
    expect(again.status).toBe(201)
    expect(again.json.uploadId).not.toBe(uploadId)
    expect(again.json.offset).toBe(0)
  })

  it('enforces the 24h total TTL even when the session was touched recently', async () => {
    const h = await freshHub()
    const { vaultId, token } = await createVault(h)
    const data = randomBytes(50)
    const blobId = blobIdOf(data)
    const begin = await postUpload(h, token, blobId, data.length)
    const uploadId = begin.json.uploadId as string
    // Keep it alive with a zero-byte touch every 59m so idle never reaches 1h; createdAt still caps it at 24h.
    for (let i = 0; i < 24; i++) {
      h.clock.advance(59 * 60 * 1000)
      const touch = await patchUpload(h, token, blobId, uploadId, 0, new Uint8Array(0))
      expect(touch.status).toBe(200)
    }
    // t = 23h36m; one more touch at 23h58m (still inside total TTL and idle 22m).
    h.clock.advance(22 * 60 * 1000)
    expect((await patchUpload(h, token, blobId, uploadId, 0, new Uint8Array(0))).status).toBe(200)
    // Now exactly 24h since creation, only 2m since last touch → total TTL must delete it.
    h.clock.advance(2 * 60 * 1000)
    await h.hub.sweepStorage()
    expect((await api(h, 'HEAD', uploadPath(blobId, uploadId), { token })).status).toBe(404)
    expect(await fsp.readdir(uploadsDirOf(h, vaultId))).toEqual([])
  })

  it('GC keeps unreferenced blobs during the 24h grace, honors persistent/external refs, and protects active upload sessions', async () => {
    const h = await freshHub()
    const { vaultId, token } = await createVault(h)
    const a = randomBytes(100)
    const idA = await uploadBlob(h, token, a)
    h.clock.advance(1000)
    const b = randomBytes(120)
    const idB = await uploadBlob(h, token, b)
    const t0 = h.clock.ref.t - 1000
    await h.hub.store.setBlobRefs(vaultId, idB, ['head:test'])

    // Not yet 24h for A → grace keeps it.
    let result = await h.hub.store.gcBlobs(vaultId, { now: t0 + 24 * 3600 * 1000 - 1 })
    expect(result.deleted).toEqual([])
    expect((await api(h, 'HEAD', blobPath(idA), { token })).status).toBe(200)

    // Later: A is unreferenced & past grace → deleted; B has a persistent ref → kept.
    h.clock.advance(24 * 3600 * 1000 + 2000 - 1000)
    const sweep = await h.hub.sweepStorage()
    expect(sweep.deletedBlobs).toBe(1)
    expect(sweep.keptBlobs).toBe(1)
    expect((await api(h, 'HEAD', blobPath(idA), { token })).status).toBe(404)
    expect((await api(h, 'HEAD', blobPath(idB), { token })).status).toBe(200)
    const status = await api(h, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(status.json.bytes).toBe(120)

    // External referencedBlobIds argument protects a blob without a persistent ref; clearing refs then deletes.
    const c = randomBytes(80)
    const idC = await uploadBlob(h, token, c)
    const nowC = h.clock.ref.t
    expect((await h.hub.store.gcBlobs(vaultId, { now: nowC + 24 * 3600 * 1000 - 1 })).deleted).toEqual([])
    expect(
      (await h.hub.store.gcBlobs(vaultId, { now: nowC + 24 * 3600 * 1000 + 1, referencedBlobIds: [idC] })).deleted,
    ).toEqual([])
    expect((await api(h, 'HEAD', blobPath(idC), { token })).status).toBe(200)
    expect((await h.hub.store.gcBlobs(vaultId, { now: nowC + 24 * 3600 * 1000 + 1 })).deleted).toEqual([idC])
    expect((await api(h, 'HEAD', blobPath(idC), { token })).status).toBe(404)
    await h.hub.store.setBlobRefs(vaultId, idC, [])

    // Active upload session referencing an already-finalized blob protects it from GC (store-level: simulated on disk).
    const d = randomBytes(90)
    const idD = await uploadBlob(h, token, d)
    const tD = h.clock.ref.t
    await h.hub.close()
    const fakeUploadId = 'U'.repeat(22)
    const dir = uploadsDirOf(h, vaultId)
    await fsp.mkdir(dir, { recursive: true })
    const fakeSession = {
      uploadId: fakeUploadId,
      vaultId,
      blobId: idD,
      deviceId: 'owner',
      size: d.length,
      chunkSize: 1024 * 1024,
      createdAt: tD + 2 * 3600 * 1000,
      updatedAt: tD + 25 * 3600 * 1000,
    }
    await fsp.writeFile(path.join(dir, `${fakeUploadId}.json`), JSON.stringify(fakeSession), 'utf8')
    await fsp.writeFile(path.join(dir, `${fakeUploadId}.part`), d.subarray(0, 10))
    const store2 = await HubStore.open({ dataDir: h.dataDir, adminToken: ADMIN, now: h.clock.now })
    const gc = await store2.gcBlobs(vaultId, { now: tD + 25 * 3600 * 1000 })
    expect(gc.deleted).toEqual([])
    expect(await fsp.stat(path.join(h.dataDir, 'vaults', vaultId, 'blobs', idD.slice(0, 2), idD)).then(() => true)).toBe(true)
    // Active upload's .part is never touched by blob GC.
    expect((await fsp.stat(path.join(dir, `${fakeUploadId}.part`))).size).toBe(10)
  })
})

describe('hub blob restart and corrupt session recovery', () => {
  it('resumes an upload across restart and serves completed blobs/status after further restarts', async () => {
    const dataDir = await tempDataDir()
    const clock = makeClock()
    const first = await startAt(dataDir, clock)
    const { vaultId, token } = await createVault(first)
    const data = randomBytes(1_048_576 + 10)
    const blobId = blobIdOf(data)
    const begin = await postUpload(first, token, blobId, data.length)
    const uploadId = begin.json.uploadId as string
    expect((await patchUpload(first, token, blobId, uploadId, 0, data.subarray(0, 1_048_576))).status).toBe(200)
    await first.hub.close()

    const second = await startAt(dataDir, clock)
    const head = await api(second, 'HEAD', uploadPath(blobId, uploadId), { token })
    expect(head.status).toBe(200)
    expect(head.headers.get('upload-offset')).toBe('1048576')
    expect(head.headers.get('upload-size')).toBe(String(data.length))
    // Resuming POST returns the same session & offset after restart.
    const resume = await postUpload(second, token, blobId, data.length)
    expect(resume.status).toBe(201)
    expect(resume.json.uploadId).toBe(uploadId)
    expect(resume.json.offset).toBe(1048576)
    const done = await patchUpload(second, token, blobId, uploadId, 1_048_576, data.subarray(1_048_576), true)
    expect(done.status).toBe(200)
    await second.hub.close()

    const third = await startAt(dataDir, clock)
    const got = await api(third, 'GET', blobPath(blobId), { token })
    expect(got.status).toBe(200)
    expect(Buffer.from(got.bytes).equals(Buffer.from(data))).toBe(true)
    const headBlob = await api(third, 'HEAD', blobPath(blobId), { token })
    expect(headBlob.status).toBe(200)
    expect(headBlob.headers.get('content-length')).toBe(String(data.length))
    const status = await api(third, 'GET', `/bz/v1/admin/vaults/${vaultId}/status`, { admin: true })
    expect(status.json.bytes).toBe(data.length)
    const exists = await postUpload(third, token, blobId, data.length)
    expect(exists.status).toBe(200)
    expect(exists.json.exists).toBe(true)
  })

  it('discards corrupt/oversized session files and orphan parts at startup without touching blobs', async () => {
    const dataDir = await tempDataDir()
    const clock = makeClock()
    const started = await startAt(dataDir, clock)
    const { vaultId, token } = await createVault(started)
    const data = randomBytes(70)
    const blobId = await uploadBlob(started, token, data)
    await started.hub.close()

    const dir = path.join(dataDir, 'vaults', vaultId, 'uploads')
    await fsp.mkdir(dir, { recursive: true })
    const badJson = 'C'.repeat(22)
    const orphanPart = 'D'.repeat(22)
    const overPart = 'E'.repeat(22)
    await fsp.writeFile(path.join(dir, `${badJson}.json`), '{not json', 'utf8')
    await fsp.writeFile(path.join(dir, `${badJson}.part`), randomBytes(5))
    await fsp.writeFile(path.join(dir, `${orphanPart}.part`), randomBytes(3))
    await fsp.writeFile(
      path.join(dir, `${overPart}.json`),
      JSON.stringify({
        uploadId: overPart,
        vaultId,
        blobId: blobIdOf(randomBytes(4)),
        deviceId: 'owner',
        size: 2,
        chunkSize: 1024 * 1024,
        createdAt: clock.ref.t,
        updatedAt: clock.ref.t,
      }),
      'utf8',
    )
    await fsp.writeFile(path.join(dir, `${overPart}.part`), randomBytes(10)) // part longer than declared size

    // Reopen directly through the store: startup must succeed, discard bad sessions/parts, and keep the blob.
    const store = await HubStore.open({ dataDir, adminToken: ADMIN, now: clock.now })
    expect(await fsp.readdir(dir)).toEqual([])
    expect(store.getVault(vaultId)?.blobs?.[blobId]?.ctSize).toBe(70)
    expect(store.usedBlobBytes(vaultId)).toBe(70)
    // The completed blob file is still present and readable only through a running server; store metadata survived.
    expect(await fsp.stat(path.join(dataDir, 'vaults', vaultId, 'blobs', blobId.slice(0, 2), blobId))).toBeTruthy()
  })
})
