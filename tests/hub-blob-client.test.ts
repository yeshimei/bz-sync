import { createHash, randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { hubBlobId, sealHubBlob } from '../src/core/hub-crypto'
import {
  HubBlobClientError,
  createFetchHubBlobHttp,
  createHubBlobClient,
  downloadHubBlob,
  fetchHubBlobEnvelope,
  sealAndUploadHubBlob,
  uploadHubBlobEnvelope,
  type HubBlobClient,
  type HubBlobHttpFn,
  type HubBlobHttpRequest,
  type HubBlobHttpResponse,
} from '../src/platform/hub-blob-client'
import { startHubServer, type HubServer } from '../hub/src/server'

const ADMIN = 'H2-client-admin-token-0123456789-abcdefgh'
const running: HubServer[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const hub of running.splice(0)) await hub.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bz-hub-client-'))
  dirs.push(dir)
  return dir
}

interface TestHub {
  hub: HubServer
  baseUrl: string
  dataDir: string
}

async function startHub(dataDir?: string): Promise<TestHub> {
  const dir = dataDir ?? (await tempDir())
  const hub = await startHubServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    sweepIntervalMs: 0,
  })
  running.push(hub)
  return { hub, baseUrl: hub.baseUrl, dataDir: dir }
}

async function createVault(h: TestHub): Promise<{ vaultId: string; token: string }> {
  const vaultId = randomBytes(16).toString('base64url')
  const res = await fetch(`${h.baseUrl}/bz/v1/admin/vaults`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ vaultId, device: { deviceId: 'owner', platform: 'desktop' } }),
  })
  expect(res.status).toBe(201)
  const json = (await res.json()) as { deviceToken: string }
  return { vaultId, token: json.deviceToken }
}

const baseHttp = createFetchHubBlobHttp(fetch)

interface RecordingHttp {
  http: HubBlobHttpFn
  calls: HubBlobHttpRequest[]
}

function recordingHttp(wrap?: (request: HubBlobHttpRequest, inner: HubBlobHttpFn) => Promise<HubBlobHttpResponse>): RecordingHttp {
  const calls: HubBlobHttpRequest[] = []
  const http: HubBlobHttpFn = async (request) => {
    calls.push(request)
    return wrap ? wrap(request, baseHttp) : baseHttp(request)
  }
  return { http, calls }
}

function makeClient(
  h: TestHub,
  vaultId: string,
  token: string,
  http: HubBlobHttpFn,
  extra: { chunkSize?: number; maxAttempts?: number; maxRetries?: number } = {},
): HubBlobClient {
  return createHubBlobClient({
    baseUrl: h.baseUrl,
    vaultId,
    deviceToken: token,
    http,
    chunkSize: 64 * 1024,
    ...extra,
  })
}

const SMALL_CHUNK = 64 * 1024

describe('hub blob client upload and envelope wiring', () => {
  it('seals, uploads multi-chunk, matches independent sha256(envelope) and downloads/decrypts', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const plain = Buffer.from('TOP-SECRET-PLAINTEXT-' + randomBytes(100_000).toString('hex'))
    const rec = recordingHttp()
    const client = makeClient(h, vaultId, token, rec.http, { chunkSize: SMALL_CHUNK })

    const result = await sealAndUploadHubBlob(client, vk, plain)
    expect(result.uploaded).toBe(true)
    expect(result.blobId).toMatch(/^[A-Za-z0-9_-]{43}$/)

    // Independent expectation: deterministic H0 seal + Node sha256 over the actual envelope bytes.
    const sealed = await sealHubBlob(vk, vaultId, plain)
    const independentId = createHash('sha256').update(sealed.bytes).digest('base64url')
    expect(result.blobId).toBe(independentId)
    expect(result.blobId).toBe(hubBlobId(sealed.bytes))
    expect(sealed.bytes.length).toBe(plain.length + 33)

    // Request shape: HEAD → POST → four 64KiB-ish PATCHes (last chunk complete); creds only in headers.
    expect(rec.calls.map((c) => c.method)).toEqual(['HEAD', 'POST', 'PATCH', 'PATCH', 'PATCH', 'PATCH'])
    for (const call of rec.calls) {
      expect(call.headers.authorization).toBe(`Bearer ${token}`)
      expect(call.url).not.toContain(token)
    }
    const patches = rec.calls.filter((c) => c.method === 'PATCH')
    expect(patches.map((c) => c.headers['upload-offset'])).toEqual(['0', '65536', '131072', '196608'])
    expect(patches.at(-1)?.headers['upload-complete']).toBe('1')
    expect(patches.slice(0, -1).every((c) => c.headers['upload-complete'] === undefined)).toBe(true)

    // Server stored exactly the sealed envelope bytes (opaque; no server-side transform).
    const raw = await fetch(`${h.baseUrl}/bz/v1/blobs/${result.blobId}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(raw.status).toBe(200)
    const stored = new Uint8Array(await raw.arrayBuffer())
    expect(Buffer.from(stored).equals(Buffer.from(sealed.bytes))).toBe(true)

    // Download: hash check + H0 open → exact plaintext.
    const down = await downloadHubBlob(client, vk, result.blobId)
    expect(Buffer.from(down).equals(plain)).toBe(true)
    const envelope = await fetchHubBlobEnvelope(client, result.blobId)
    expect(Buffer.from(envelope).equals(Buffer.from(sealed.bytes))).toBe(true)
  })

  it('HEAD hit skips upload completely (no POST/PATCH)', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const plain = randomBytes(120_000)
    const first = recordingHttp()
    const client = makeClient(h, vaultId, token, first.http, { chunkSize: SMALL_CHUNK })
    const uploaded = await sealAndUploadHubBlob(client, vk, plain)
    expect(uploaded.uploaded).toBe(true)

    const sealed = await sealHubBlob(vk, vaultId, plain)
    const second = recordingHttp()
    const client2 = makeClient(h, vaultId, token, second.http, { chunkSize: SMALL_CHUNK })
    const again = await uploadHubBlobEnvelope(client2, sealed.bytes)
    expect(again).toEqual({ blobId: hubBlobId(sealed.bytes), uploaded: false, size: sealed.bytes.length })
    expect(second.calls.map((c) => c.method)).toEqual(['HEAD'])
    const again2 = await sealAndUploadHubBlob(client2, vk, plain)
    expect(again2).toEqual({ blobId: uploaded.blobId, uploaded: false })
    expect(second.calls.map((c) => c.method)).toEqual(['HEAD', 'HEAD'])
  })

  it('uploads to another vault copy: same envelope in a different vault gets its own blob record', async () => {
    const h = await startHub()
    const a = await createVault(h)
    const b = await createVault(h)
    const vkA = randomBytes(32)
    const vkB = randomBytes(32)
    const plain = randomBytes(30_000)
    const recA = recordingHttp()
    const recB = recordingHttp()
    const ca = makeClient(h, a.vaultId, a.token, recA.http)
    const cb = makeClient(h, b.vaultId, b.token, recB.http)
    const ua = await sealAndUploadHubBlob(ca, vkA, plain)
    const ub = await sealAndUploadHubBlob(cb, vkB, plain)
    expect(ua.uploaded).toBe(true)
    expect(ub.uploaded).toBe(true)
    // Same plaintext but different vault AAD → different envelope/blobId.
    expect(ua.blobId).not.toBe(ub.blobId)
    expect(Buffer.from(await downloadHubBlob(ca, vkA, ua.blobId)).equals(plain)).toBe(true)
    // B's token cannot read A's blob.
    await expect(downloadHubBlob(cb, vkB, ua.blobId)).rejects.toMatchObject({ code: 'blob-missing' })
  })
})

describe('hub blob client resume and offset handling', () => {
  it('after a network drop that the server already processed, re-POSTs and continues without resending received chunks', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const plain = randomBytes(200_000)
    const sealed = await sealHubBlob(vk, vaultId, plain)
    let patchSeen = 0
    let failed = false
    const offsets: string[] = []
    const rec = recordingHttp(async (request, inner) => {
      if (request.method === 'PATCH') offsets.push(request.headers['upload-offset'] ?? '')
      const res = await inner(request)
      if (request.method === 'PATCH') {
        patchSeen += 1
        if (patchSeen === 2 && !failed) {
          failed = true
          // The server has already appended this chunk; the client never sees the response.
          throw new Error('simulated network drop')
        }
      }
      return res
    })
    const client = makeClient(h, vaultId, token, rec.http, { chunkSize: SMALL_CHUNK })
    const up = await uploadHubBlobEnvelope(client, sealed.bytes)
    expect(up).toEqual({ blobId: hubBlobId(sealed.bytes), uploaded: true, size: sealed.bytes.length })
    // No chunk is resent: offsets stay [0, 65536, 131072, 196608] (4 PATCHes) and a POST resync happens in between.
    expect(offsets).toEqual(['0', '65536', '131072', '196608'])
    expect(rec.calls.filter((c) => c.method === 'PATCH')).toHaveLength(4)
    expect(rec.calls.filter((c) => c.method === 'POST')).toHaveLength(2) // initial POST + resync POST
    expect(Buffer.from(await downloadHubBlob(client, vk, up.blobId)).equals(plain)).toBe(true)
  })

  it('handles 409 offset-mismatch using the current offset from the error and continues', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const plain = randomBytes(200_000)
    const sealed = await sealHubBlob(vk, vaultId, plain)
    let patchSeen = 0
    let saw409 = false
    const intendedOffsets: string[] = []
    const rec = recordingHttp(async (request, inner) => {
      let send = request
      if (request.method === 'PATCH') {
        patchSeen += 1
        intendedOffsets.push(request.headers['upload-offset'] ?? '')
        if (patchSeen === 2) {
          // Pretend the client used a wrong/future offset once → server must reply 409 with its current offset.
          send = { ...request, headers: { ...request.headers, 'upload-offset': '200000' } }
        }
      }
      const res = await inner(send)
      if (request.method === 'PATCH' && res.status === 409) saw409 = true
      return res
    })
    const client = makeClient(h, vaultId, token, rec.http, { chunkSize: SMALL_CHUNK })
    const up = await uploadHubBlobEnvelope(client, sealed.bytes)
    expect(saw409).toBe(true)
    // Second chunk was first attempted at its correct offset, rejected (409 offset=65536), then retried at 65536.
    expect(intendedOffsets).toEqual(['0', '65536', '65536', '131072', '196608'])
    expect(up.uploaded).toBe(true)
    expect(Buffer.from(await downloadHubBlob(client, vk, up.blobId)).equals(plain)).toBe(true)
  })

  it('resumes an upload after a server restart at the persisted offset without resending received chunks', async () => {
    const dataDir = await tempDir()
    let h = await startHub(dataDir)
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const plain = randomBytes(200_000)
    const sealed = await sealHubBlob(vk, vaultId, plain)
    const blobId = hubBlobId(sealed.bytes)
    const total = sealed.bytes.length

    // Seed a partial upload through the raw HTTP API, then restart the hub on the same dataDir.
    const begin = await fetch(`${h.baseUrl}/bz/v1/blobs/${blobId}/uploads`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ size: total }),
    })
    expect(begin.status).toBe(201)
    const uploadId = ((await begin.json()) as { uploadId: string }).uploadId
    const first = await fetch(`${h.baseUrl}/bz/v1/blobs/${blobId}/uploads/${uploadId}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/octet-stream',
        'upload-offset': '0',
      },
      body: sealed.bytes.subarray(0, SMALL_CHUNK) as unknown as BodyInit,
    })
    expect(first.status).toBe(200)
    await h.hub.close()
    h = await startHub(dataDir)

    const rec = recordingHttp()
    const client = makeClient(h, vaultId, token, rec.http, { chunkSize: SMALL_CHUNK })
    const up = await uploadHubBlobEnvelope(client, sealed.bytes)
    expect(up.uploaded).toBe(true)
    expect(rec.calls[0]?.method).toBe('HEAD')
    expect(rec.calls[1]?.method).toBe('POST')
    const patchOffsets = rec.calls.filter((c) => c.method === 'PATCH').map((c) => c.headers['upload-offset'])
    expect(patchOffsets[0]).toBe('65536')
    expect(patchOffsets).toEqual(['65536', '131072', '196608'])
    expect(Buffer.from(await downloadHubBlob(client, vk, up.blobId)).equals(plain)).toBe(true)
  })
})

describe('hub blob client download resume and integrity errors', () => {
  async function setupUploaded(h: TestHub, plain: Buffer): Promise<{ vk: Uint8Array; vaultId: string; token: string; blobId: string }> {
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const sealed = await sealHubBlob(vk, vaultId, plain)
    const rec = recordingHttp()
    const client = makeClient(h, vaultId, token, rec.http)
    const up = await uploadHubBlobEnvelope(client, sealed.bytes)
    expect(up.uploaded).toBe(true)
    return { vk, vaultId, token, blobId: up.blobId }
  }

  it('download resumes with Range from the received byte count after a truncated first response', async () => {
    const h = await startHub()
    const plain = randomBytes(150_000)
    const { vk, vaultId, token, blobId } = await setupUploaded(h, plain)
    let gets = 0
    const ranges: Array<string | undefined> = []
    const rec = recordingHttp(async (request, inner) => {
      const res = await inner(request)
      if (request.method === 'GET') {
        gets += 1
        ranges.push(request.headers.range)
        if (gets === 1) {
          // First GET drops after 40000 bytes, but the headers still advertise the full length.
          expect(request.headers.range).toBeUndefined()
          return { status: res.status, headers: res.headers, body: res.body.subarray(0, 40000) }
        }
      }
      return res
    })
    const client = makeClient(h, vaultId, token, rec.http)
    const progress: Array<[number, number | undefined]> = []
    const out = await downloadHubBlob(client, vk, blobId, { onProgress: (received, total) => progress.push([received, total]) })
    expect(Buffer.from(out).equals(plain)).toBe(true)
    expect(gets).toBe(2)
    expect(ranges).toEqual([undefined, 'bytes=40000-'])
    expect(progress).toEqual([
      [40000, Buffer.from(plain).length + 33],
      [Buffer.from(plain).length + 33, Buffer.from(plain).length + 33],
    ])
  })

  it('maps missing blobs, wrong keys, tampered and truncated bytes to explicit errors without leaking credentials or plaintext', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const secretMarker = 'TOP-SECRET-PLAINTEXT-MARKER'
    const plain = Buffer.from(secretMarker + randomBytes(200).toString('hex'))
    const vk = randomBytes(32)
    const rec = recordingHttp()
    const client = makeClient(h, vaultId, token, rec.http)
    const sealed = await sealHubBlob(vk, vaultId, plain)
    const up = await uploadHubBlobEnvelope(client, sealed.bytes)
    const file = path.join(h.dataDir, 'vaults', vaultId, 'blobs', up.blobId.slice(0, 2), up.blobId)

    // missing blob (valid 43-char blobId that was never uploaded)
    const missingId = createHash('sha256').update(randomBytes(33)).digest('base64url')
    const missing = await downloadHubBlob(client, vk, missingId).catch((e: unknown) => e)
    expect(missing).toBeInstanceOf(HubBlobClientError)
    expect(missing).toMatchObject({ code: 'blob-missing', status: 404 })
    expect(String((missing as Error).message)).not.toContain(token)

    // wrong VK: envelope hash is fine, decryption fails → no bad plaintext
    const wrongKey = await downloadHubBlob(client, randomBytes(32), up.blobId).catch((e: unknown) => e)
    expect(wrongKey).toBeInstanceOf(HubBlobClientError)
    expect(wrongKey).toMatchObject({ code: 'blob-decrypt-failed' })
    expect(String((wrongKey as Error).message)).not.toContain(token)
    expect(String((wrongKey as Error).message)).not.toContain(secretMarker)

    // tampered stored bytes: sha256 no longer equals blobId → hash error before decrypt
    const original = await fsp.readFile(file)
    const tampered = Buffer.from(original)
    tampered[20] = tampered[20]! ^ 0x01
    await fsp.writeFile(file, tampered)
    const tamperErr = await downloadHubBlob(client, vk, up.blobId).catch((e: unknown) => e)
    expect(tamperErr).toBeInstanceOf(HubBlobClientError)
    expect(tamperErr).toMatchObject({ code: 'blob-hash-mismatch' })
    expect(String((tamperErr as Error).message)).not.toContain(secretMarker)

    // truncated file: not returned as plaintext either
    await fsp.writeFile(file, original.subarray(0, 25))
    const truncErr = await downloadHubBlob(client, vk, up.blobId).catch((e: unknown) => e)
    expect(truncErr).toBeInstanceOf(HubBlobClientError)
    expect(truncErr).toMatchObject({ code: 'blob-hash-mismatch' })

    // wrong device token → 401; error only has code/status, never the token
    const badClient = makeClient(h, vaultId, 'definitely-not-a-valid-device-token', rec.http)
    const badToken = await downloadHubBlob(badClient, vk, up.blobId).catch((e: unknown) => e)
    expect(badToken).toBeInstanceOf(HubBlobClientError)
    expect(badToken).toMatchObject({ code: 'unauthorized', status: 401 })
    expect(String((badToken as Error).message)).not.toContain('definitely-not-a-valid-device-token')
  })

  it('bounds retries on network failure and stops no-progress/offset loops', async () => {
    const h = await startHub()
    const { vaultId, token } = await createVault(h)
    const vk = randomBytes(32)
    const sealed = await sealHubBlob(vk, vaultId, randomBytes(200_000))

    // Always failing PATCH: maxRetries=2 → 3 attempts, then network-error (no unbounded loop).
    let patchTries = 0
    const failingHttp: HubBlobHttpFn = async (request) => {
      if (request.method === 'PATCH') {
        patchTries += 1
        throw new Error('network down')
      }
      return baseHttp(request)
    }
    const c1 = makeClient(h, vaultId, token, failingHttp, { chunkSize: SMALL_CHUNK, maxRetries: 2, maxAttempts: 50 })
    const err = await uploadHubBlobEnvelope(c1, sealed.bytes).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HubBlobClientError)
    expect(err).toMatchObject({ code: 'network-error' })
    expect(patchTries).toBe(3)

    // Server claims success but offset never advances for a non-empty chunk → immediate no-progress.
    let fakePatchTries = 0
    const stagnantHttp: HubBlobHttpFn = async (request) => {
      if (request.method === 'PATCH') {
        fakePatchTries += 1
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":true,"offset":0}'),
        }
      }
      return baseHttp(request)
    }
    const c2 = makeClient(h, vaultId, token, stagnantHttp, { chunkSize: SMALL_CHUNK, maxAttempts: 50 })
    await expect(uploadHubBlobEnvelope(c2, sealed.bytes)).rejects.toMatchObject({ code: 'no-progress' })
    expect(fakePatchTries).toBe(1)

    // Server keeps answering 409 offset-mismatch with a non-advancing offset → bounded by maxAttempts.
    let mismatchTries = 0
    const loopHttp: HubBlobHttpFn = async (request) => {
      if (request.method === 'PATCH') {
        mismatchTries += 1
        return {
          status: 409,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"ok":false,"error":{"code":"offset-mismatch","offset":1}}'),
        }
      }
      return baseHttp(request)
    }
    const c3 = makeClient(h, vaultId, token, loopHttp, { chunkSize: SMALL_CHUNK, maxAttempts: 5 })
    await expect(uploadHubBlobEnvelope(c3, sealed.bytes)).rejects.toMatchObject({ code: 'too-many-attempts' })
    expect(mismatchTries).toBeLessThanOrEqual(5)
  })
})
