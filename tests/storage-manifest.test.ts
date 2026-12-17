import { createCipheriv, hkdfSync, randomBytes as nodeRandom } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import type { FileMeta, Manifest } from '../src/core/types'
import {
  blobObjectKey,
  formatManifestName,
  isStorageDeviceId,
  isValidVaultPath,
  MANIFEST_ALG,
  MANIFEST_ENVELOPE_VERSION,
  DEFAULT_MANIFEST_LIMITS,
  MAX_MANIFEST_BYTES,
  manifestAad,
  manifestDirKey,
  manifestObjectKey,
  ManifestError,
  openManifest,
  parseManifestName,
  sealManifest,
  selectManifest,
  spaceObjectRoot,
  type ManifestCandidate,
  type ManifestWarning,
  type StorageManifestPayload,
} from '../src/platform/storage-manifest'
import { MAX_FILE_BYTES } from '../src/core/types'

const SPACE_ID = Buffer.from(Uint8Array.from({ length: 16 }, (_, i) => i + 1)).toString('base64url')
const SPACE_KEY = Uint8Array.from({ length: 32 }, (_, i) => i)
const DEVICE_ID = '0123456789abcdef'
const OTHER_DEVICE_ID = 'fedcba9876543210'
const OTHER_SPACE_ID = Buffer.from(new Uint8Array(16).fill(9)).toString('base64url')
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const decodeJson = (bytes: Uint8Array): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>

function baseManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    protocol: 1,
    deviceId: DEVICE_ID,
    deviceName: '我的电脑',
    platform: 'desktop',
    hasServer: true,
    rev: 7,
    files: {
      '笔记/a.md': { hash: HASH_A, size: 12, mtime: 1700000000000 },
      '图片/b.png': { hash: HASH_B, size: 2048, mtime: 1700000000100 },
    },
    data: { 'bz-bill:默认.jsonl': { 'rec-1': HASH_C } },
    dataDeleted: { 'bz-bill:默认.jsonl': { 'rec-2': 1700000000500 } },
    ...overrides,
  }
}

interface NodeSealOptions {
  payload: unknown
  rev?: number
  prev?: string
  suffix?: string
  name?: string
  spaceKey?: Uint8Array
  spaceId?: string
  deviceId?: string
  env?: Record<string, unknown>
}

/** 用 Node AES-256-GCM 独立造信封（不调用被测实现）。 */
function nodeSeal(opts: NodeSealOptions): { name: string; bytes: Uint8Array } {
  const rev = opts.rev ?? 7
  const prev = opts.prev ?? ''
  const spaceId = opts.spaceId ?? SPACE_ID
  const deviceId = opts.deviceId ?? DEVICE_ID
  const key = opts.spaceKey ?? SPACE_KEY
  const kMan = Buffer.from(hkdfSync('sha256', key, Buffer.from(spaceId, 'base64url'), Buffer.from('bz-sync/v1/manifest'), 32))
  const iv = nodeRandom(12)
  const cipher = createCipheriv('aes-256-gcm', kMan, iv)
  cipher.setAAD(Buffer.from(`bz-sync/v1/manifest|${spaceId}|${deviceId}|${rev}|${prev}`))
  const ct = Buffer.concat([cipher.update(JSON.stringify(opts.payload)), cipher.final(), cipher.getAuthTag()])
  const envelope: Record<string, unknown> = {
    v: 1,
    alg: 'A256GCM',
    rev,
    prev,
    n: iv.toString('base64'),
    d: ct.toString('base64'),
    ...(opts.env ?? {}),
  }
  return {
    name: opts.name ?? `m-${String(rev).padStart(12, '0')}-${opts.suffix ?? 'abcdef01'}.json`,
    bytes: utf8(JSON.stringify(envelope)),
  }
}

function nodePayload(manifest: Manifest, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...manifest,
    spaceId: SPACE_ID,
    storageDeviceId: DEVICE_ID,
    prev: '',
    publishedAt: 1700000009999,
    ...overrides,
  }
}

async function openRaw(overrides: Partial<Manifest> = {}): Promise<Awaited<ReturnType<typeof openManifest>>> {
  const payload = nodePayload(baseManifest(overrides))
  const sealed = nodeSeal({ payload, rev: 7 })
  return openManifest({ spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, name: sealed.name, bytes: sealed.bytes })
}

async function sealedGeneration(rev: number, prev: string, suffix: string, overrides: Partial<Manifest> = {}): Promise<ManifestCandidate> {
  const sealed = await sealManifest({
    spaceKey: SPACE_KEY,
    spaceId: SPACE_ID,
    storageDeviceId: DEVICE_ID,
    manifest: baseManifest({ rev, ...overrides }),
    prev,
    publishedAt: 1700000000000 + rev,
    suffix,
  })
  return { name: sealed.name, bytes: sealed.bytes }
}

describe('命名、路径与目录', () => {
  it('manifest 文件名：m-<12 位 rev>-<8 位 hex>.json，严格解析', () => {
    expect(formatManifestName(42, '1a2b3c4d')).toBe('m-000000000042-1a2b3c4d.json')
    expect(parseManifestName('m-000000000042-1a2b3c4d.json')).toEqual({ rev: 42, suffix: '1a2b3c4d' })
    expect(MANIFEST_ENVELOPE_VERSION).toBe(1)
    expect(MANIFEST_ALG).toBe('A256GCM')
    for (const bad of [
      'm-000000000000-1a2b3c4d.json',
      'm-42-1a2b3c4d.json',
      'm-000000000042-1A2B3C4D.json',
      'm-000000000042-1a2b3c4.json',
      'x-000000000042-1a2b3c4d.json',
      'm-000000000042-1a2b3c4d.json.bak',
      'm-1000000000000-1a2b3c4d.json',
      'm-000000000042-1a2b3c4d.json\n',
      '',
    ]) {
      expect(parseManifestName(bad), bad).toBeNull()
    }
    for (const badRev of [0, -1, 1.5, 1e12, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => formatManifestName(badRev, '1a2b3c4d')).toThrowError(ManifestError)
    }
    expect(() => formatManifestName(1, 'XYZ')).toThrowError(ManifestError)
    expect(() => formatManifestName(1, '1234567')).toThrowError(ManifestError)
  })

  it('对象 key 布局：bz-sync/v1/<spaceId>/{blobs,devices/<id>/manifests}', () => {
    expect(spaceObjectRoot(SPACE_ID)).toBe(`bz-sync/v1/${SPACE_ID}`)
    expect(blobObjectKey(SPACE_ID, HASH_A)).toBe(`bz-sync/v1/${SPACE_ID}/blobs/${HASH_A}`)
    expect(manifestDirKey(SPACE_ID, DEVICE_ID)).toBe(`bz-sync/v1/${SPACE_ID}/devices/${DEVICE_ID}/manifests`)
    expect(manifestObjectKey(SPACE_ID, DEVICE_ID, 'm-000000000007-abcdef01.json')).toBe(
      `bz-sync/v1/${SPACE_ID}/devices/${DEVICE_ID}/manifests/m-000000000007-abcdef01.json`,
    )
    expect(() => spaceObjectRoot('bad')).toThrowError(ManifestError)
    expect(() => blobObjectKey(SPACE_ID, 'not-a-blob-id')).toThrowError(ManifestError)
    expect(() => manifestDirKey(SPACE_ID, 'bad-device')).toThrowError(ManifestError)
    expect(() => manifestObjectKey(SPACE_ID, DEVICE_ID, 'bad-name.json')).toThrowError(ManifestError)
  })

  it('isStorageDeviceId：16 位小写 hex', () => {
    expect(isStorageDeviceId(DEVICE_ID)).toBe(true)
    expect(isStorageDeviceId(DEVICE_ID.toUpperCase())).toBe(false)
    expect(isStorageDeviceId('0123456789abcde')).toBe(false)
    expect(isStorageDeviceId('0123456789abcdef0')).toBe(false)
    expect(isStorageDeviceId(42)).toBe(false)
    expect(isStorageDeviceId(null)).toBe(false)
  })

  it('isValidVaultPath：库相对路径，拒绝对/上跳/空段/反斜杠/控制字符', () => {
    for (const good of ['a.md', '笔记/a.md', 'a/b/c.txt', '.hidden/file', 'x y/z.md', '中文 目录/文件.md']) {
      expect(isValidVaultPath(good), good).toBe(true)
    }
    for (const bad of [
      '',
      '/abs.md',
      'a/',
      'a//b',
      'a/./b',
      './a',
      '../x',
      'a/../b',
      'a\\b',
      'a\u0001b',
      'a\u007fb',
      'a\nb',
    ]) {
      expect(isValidVaultPath(bad), JSON.stringify(bad)).toBe(false)
    }
    expect(isValidVaultPath(42)).toBe(false)
    expect(isValidVaultPath(null)).toBe(false)
  })

  it('AAD 口径固定：bz-sync/v1/manifest|spaceId|storageDeviceId|rev|prev', () => {
    expect(new TextDecoder().decode(manifestAad(SPACE_ID, DEVICE_ID, 7, 'm-000000000006-aaaaaaaa.json'))).toBe(
      `bz-sync/v1/manifest|${SPACE_ID}|${DEVICE_ID}|7|m-000000000006-aaaaaaaa.json`,
    )
  })
})

describe('blobIds（清单 SHA-256 → 远端 HMAC blobId 映射）', () => {
  const BLOB_A = 'd'.repeat(64)
  const BLOB_B = 'e'.repeat(64)

  it('seal/open 往返保留映射；不传则 payload 没有该字段', async () => {
    const manifest = baseManifest()
    const sealed = await sealManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      manifest,
      prev: '',
      publishedAt: 1700000009999,
      suffix: 'abcdef01',
      blobIds: { [HASH_A]: BLOB_A, [HASH_B]: BLOB_B },
    })
    const opened = await openManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      name: sealed.name,
      bytes: sealed.bytes,
    })
    expect(opened.payload.blobIds).toEqual({ [HASH_A]: BLOB_A, [HASH_B]: BLOB_B })
    expect(opened.warnings).toEqual([])
    // 映射在密文里：原始字节不含 sha256 / blobId 明文 hex
    const raw = Buffer.from(sealed.bytes)
    expect(raw.includes(Buffer.from(HASH_A))).toBe(false)
    expect(raw.includes(Buffer.from(BLOB_A))).toBe(false)

    const plain = await sealManifest({ spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, manifest, prev: '' })
    const openedPlain = await openManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      name: plain.name,
      bytes: plain.bytes,
    })
    expect('blobIds' in openedPlain.payload).toBe(false)
  })

  it('Node 独立信封里的 blobIds 能被读取', async () => {
    const payload = nodePayload(baseManifest(), { blobIds: { [HASH_A]: BLOB_A } })
    const sealed = nodeSeal({ payload, rev: 7, prev: '', suffix: 'deadbeef' })
    const opened = await openManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      name: sealed.name,
      bytes: sealed.bytes,
    })
    expect(opened.payload.blobIds).toEqual({ [HASH_A]: BLOB_A })
  })

  it('seal 拒绝非法 blobIds（键/值非 64 hex、非对象）', async () => {
    const input = { spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, manifest: baseManifest(), prev: '' }
    for (const blobIds of [
      { [HASH_A]: 'XYZ' },
      { 'not-a-hash': BLOB_A },
      { [HASH_A]: BLOB_A.toUpperCase() },
      [] as unknown as Record<string, string>,
      'nope' as unknown as Record<string, string>,
    ]) {
      await expect(sealManifest({ ...input, blobIds })).rejects.toMatchObject({ code: 'manifest-invalid' })
    }
  })

  it('open 逐条丢弃坏映射并告警 manifest-entry-rejected（target=blobIds）；非对象 → manifest-invalid', async () => {
    const payload = nodePayload(baseManifest(), {
      blobIds: { [HASH_A]: BLOB_A, bad: BLOB_B, [HASH_B]: 'not-hex', [HASH_C]: 'F'.repeat(64) },
    })
    const sealed = nodeSeal({ payload, rev: 7, prev: '', suffix: '11111111' })
    const opened = await openManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      name: sealed.name,
      bytes: sealed.bytes,
    })
    expect(opened.payload.blobIds).toEqual({ [HASH_A]: BLOB_A })
    const rejected = opened.warnings.filter((w) => w.target === 'blobIds')
    expect(rejected.map((w) => w.key).sort()).toEqual(['bad', HASH_B, HASH_C].sort())
    expect(rejected.every((w) => w.code === 'manifest-entry-rejected' && w.detail === 'bad-blob-id')).toBe(true)

    const badShape = nodeSeal({ payload: nodePayload(baseManifest(), { blobIds: [] }), rev: 7, prev: '', suffix: '22222222' })
    await expect(
      openManifest({ spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, name: badShape.name, bytes: badShape.bytes }),
    ).rejects.toMatchObject({ code: 'manifest-invalid' })
  })
})

describe('sealManifest → openManifest', () => {
  it('往返：载荷是 Manifest 全字段 + spaceId/storageDeviceId/prev/publishedAt，密文里无路径/设备名', async () => {
    const manifest = baseManifest()
    const sealed = await sealManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      manifest,
      prev: '',
      publishedAt: 1700000009999,
      suffix: 'abcdef01',
    })
    expect(sealed.rev).toBe(7)
    expect(sealed.name).toBe('m-000000000007-abcdef01.json')
    const envelope = decodeJson(sealed.bytes)
    expect(Object.keys(envelope).sort()).toEqual(['alg', 'd', 'n', 'prev', 'rev', 'v'])
    expect(envelope.v).toBe(1)
    expect(envelope.alg).toBe('A256GCM')
    expect(envelope.rev).toBe(7)
    expect(envelope.prev).toBe('')
    const raw = Buffer.from(sealed.bytes)
    for (const secret of ['笔记/a.md', '图片/b.png', '我的电脑', 'bz-bill', 'rec-1']) {
      expect(raw.includes(Buffer.from(secret)), secret).toBe(false)
    }

    const opened = await openManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      name: sealed.name,
      bytes: sealed.bytes,
    })
    expect(opened.name).toBe(sealed.name)
    expect(opened.rev).toBe(7)
    expect(opened.prev).toBe('')
    expect(opened.warnings).toEqual([])
    expect(opened.payload).toEqual({
      ...manifest,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      prev: '',
      publishedAt: 1700000009999,
    })
  })

  it('默认 publishedAt 是当前时间、后缀随机；prev 必须是合法上一代名', async () => {
    const before = Date.now()
    const sealed = await sealManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      manifest: baseManifest(),
      prev: '',
    })
    const opened = await openManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      name: sealed.name,
      bytes: sealed.bytes,
    })
    expect(opened.payload.publishedAt).toBeGreaterThanOrEqual(before)
    expect(opened.payload.publishedAt).toBeLessThanOrEqual(Date.now())
    expect(sealed.name).toMatch(/^m-000000000007-[0-9a-f]{8}\.json$/)
    await expect(
      sealManifest({
        spaceKey: SPACE_KEY,
        spaceId: SPACE_ID,
        storageDeviceId: DEVICE_ID,
        manifest: baseManifest(),
        prev: 'not-a-manifest.json',
      }),
    ).rejects.toMatchObject({ code: 'manifest-invalid' })
  })

  it('Node 独立加密的信封能被 openManifest 解开（跨实现向量）', async () => {
    const payload = nodePayload(baseManifest())
    const sealed = nodeSeal({ payload, rev: 7, prev: '', suffix: 'deadbeef' })
    const opened = await openManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      name: sealed.name,
      bytes: sealed.bytes,
    })
    expect(opened.rev).toBe(7)
    expect(opened.payload).toEqual(payload as unknown as StorageManifestPayload)
    expect(opened.warnings).toEqual([])
  })

  it('sealManifest 拒绝不合法的 manifest（protocol/deviceId/rev/条目）', async () => {
    const input = { spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, prev: '' }
    const badCases: Array<Partial<Manifest>> = [
      { protocol: 2 as unknown as 1 },
      { deviceId: OTHER_DEVICE_ID },
      { rev: 0 },
      { rev: 1.5 },
      { rev: 1e12 },
      { files: { '../evil.md': { hash: HASH_A, size: 1, mtime: 1 } } },
      { files: { 'bad-hash.md': { hash: 'XYZ', size: 1, mtime: 1 } } },
      { files: { 'big.md': { hash: HASH_A, size: MAX_FILE_BYTES + 1, mtime: 1 } } },
      { data: { col: { id: 'not-hex' } } },
      { dataDeleted: { col: { id: -1 } } },
      { deviceName: 42 as unknown as string },
    ]
    for (const overrides of badCases) {
      await expect(
        sealManifest({ ...input, manifest: baseManifest(overrides) }),
        JSON.stringify(overrides).slice(0, 80),
      ).rejects.toMatchObject({ code: 'manifest-invalid' })
    }
    await expect(
      sealManifest({ ...input, spaceId: 'bad', manifest: baseManifest() }),
    ).rejects.toMatchObject({ code: 'manifest-invalid' })
    await expect(
      sealManifest({ ...input, storageDeviceId: 'bad', manifest: baseManifest() }),
    ).rejects.toMatchObject({ code: 'manifest-invalid' })
  })
})

describe('openManifest 的拒绝路径', () => {
  async function good(): Promise<{ name: string; bytes: Uint8Array }> {
    const sealed = await sealManifest({
      spaceKey: SPACE_KEY,
      spaceId: SPACE_ID,
      storageDeviceId: DEVICE_ID,
      manifest: baseManifest(),
      prev: '',
      publishedAt: 1700000009999,
      suffix: 'abcdef01',
    })
    return { name: sealed.name, bytes: sealed.bytes }
  }
  const open = (name: string, bytes: Uint8Array, extra: Partial<{ spaceKey: Uint8Array; spaceId: string; storageDeviceId: string }> = {}) =>
    openManifest({ spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, name, bytes, ...extra })

  it('错 key / 错 spaceId / 错 deviceId / 错 prev / 密文被改 → manifest-decrypt', async () => {
    const g = await good()
    const wrongKey = new Uint8Array(SPACE_KEY)
    wrongKey[0] = wrongKey[0]! ^ 1
    await expect(open(g.name, g.bytes, { spaceKey: wrongKey })).rejects.toMatchObject({ code: 'manifest-decrypt' })
    await expect(open(g.name, g.bytes, { spaceId: OTHER_SPACE_ID })).rejects.toMatchObject({ code: 'manifest-decrypt' })
    await expect(open(g.name, g.bytes, { storageDeviceId: OTHER_DEVICE_ID })).rejects.toMatchObject({
      code: 'manifest-decrypt',
    })
    // 改信封 prev：AAD 变 → 解不开
    const envPrev = decodeJson(g.bytes)
    envPrev.prev = 'm-000000000006-aaaaaaaa.json'
    await expect(open(g.name, utf8(JSON.stringify(envPrev)))).rejects.toMatchObject({ code: 'manifest-decrypt' })
    // 改密文
    const envCt = decodeJson(g.bytes)
    const ct = Buffer.from(String(envCt.d), 'base64')
    ct[ct.length - 1] = ct[ct.length - 1]! ^ 0x01
    envCt.d = ct.toString('base64')
    await expect(open(g.name, utf8(JSON.stringify(envCt)))).rejects.toMatchObject({ code: 'manifest-decrypt' })
    // 改 IV
    const envIv = decodeJson(g.bytes)
    const iv = Buffer.from(String(envIv.n), 'base64')
    iv[0] = iv[0]! ^ 0x01
    envIv.n = iv.toString('base64')
    await expect(open(g.name, utf8(JSON.stringify(envIv)))).rejects.toMatchObject({ code: 'manifest-decrypt' })
  })

  it('文件名 rev 与信封 rev 不一致 → manifest-rev-mismatch；文件名非法 → manifest-name-invalid', async () => {
    const g = await good()
    await expect(open(g.name.replace('000000000007', '000000000008'), g.bytes)).rejects.toMatchObject({
      code: 'manifest-rev-mismatch',
    })
    await expect(open('bad.json', g.bytes)).rejects.toMatchObject({ code: 'manifest-name-invalid' })
    await expect(open('m-000000000000-abcdef01.json', g.bytes)).rejects.toMatchObject({
      code: 'manifest-name-invalid',
    })
  })

  it('信封结构错（非 JSON/截断/空/v/alg/n/d/prev 非法）→ manifest-format', async () => {
    const g = await good()
    const baseEnv = decodeJson(g.bytes)
    await expect(open(g.name, new Uint8Array(0))).rejects.toMatchObject({ code: 'manifest-format' })
    await expect(open(g.name, utf8('not json'))).rejects.toMatchObject({ code: 'manifest-format' })
    await expect(open(g.name, utf8('{"v":1'))).rejects.toMatchObject({ code: 'manifest-format' })
    await expect(open(g.name, utf8('[]'))).rejects.toMatchObject({ code: 'manifest-format' })
    const variants: Array<Record<string, unknown>> = [
      { ...baseEnv, v: 2 },
      { ...baseEnv, alg: 'A128GCM' },
      { ...baseEnv, rev: '7' },
      { ...baseEnv, prev: 'bogus' },
      { ...baseEnv, prev: 7 },
      { ...baseEnv, n: '!!!' },
      { ...baseEnv, n: Buffer.alloc(11).toString('base64') },
      { ...baseEnv, n: '' },
      { ...baseEnv, d: '' },
      { ...baseEnv, d: 'not base64!' },
    ]
    for (const variant of variants) {
      await expect(open(g.name, utf8(JSON.stringify(variant))), JSON.stringify(variant).slice(0, 60)).rejects.toMatchObject({
        code: 'manifest-format',
      })
    }
    // 截断（丢掉末尾若干字节）
    await expect(open(g.name, g.bytes.subarray(0, g.bytes.length - 5))).rejects.toMatchObject({ code: 'manifest-format' })
  })

  it('超过 MAX_MANIFEST_BYTES → manifest-too-large', async () => {
    const g = await good()
    await expect(open(g.name, new Uint8Array(MAX_MANIFEST_BYTES + 1))).rejects.toMatchObject({
      code: 'manifest-too-large',
    })
    expect(MAX_MANIFEST_BYTES).toBe(32 * 1024 * 1024)
  })

  it('解密成功但载荷字段与信封/期望不符 → manifest-invalid', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['spaceId', { spaceId: OTHER_SPACE_ID }],
      ['storageDeviceId', { storageDeviceId: OTHER_DEVICE_ID }],
      ['rev', { rev: 8 }],
      ['prev', { prev: 'm-000000000006-aaaaaaaa.json' }],
      ['protocol', { protocol: 2 }],
      ['deviceId', { deviceId: OTHER_DEVICE_ID }],
      ['deviceName', { deviceName: 42 }],
      ['platform', { platform: 'web' }],
      ['hasServer', { hasServer: 'yes' }],
      ['publishedAt', { publishedAt: 'yesterday' }],
      ['publishedAt missing', { publishedAt: undefined }],
      ['files array', { files: [] }],
      ['data null', { data: null }],
      ['dataDeleted string', { dataDeleted: 'x' }],
    ]
    for (const [label, overrides] of cases) {
      const payload = nodePayload(baseManifest(), overrides)
      const sealed = nodeSeal({ payload, rev: 7 })
      await expect(
        openManifest({ spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, name: sealed.name, bytes: sealed.bytes }),
        label,
      ).rejects.toMatchObject({ code: 'manifest-invalid' })
    }
    const missing = nodePayload(baseManifest())
    delete missing.files
    const sealed = nodeSeal({ payload: missing, rev: 7 })
    await expect(
      openManifest({ spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, name: sealed.name, bytes: sealed.bytes }),
    ).rejects.toMatchObject({ code: 'manifest-invalid' })
  })
})

describe('条目校验（逐条丢弃并告警）', () => {
  it('files：合法文件/墓碑保留，路径/哈希/大小/mtime/deleted 非法逐条拒收', async () => {
    const goodFile: FileMeta = { hash: HASH_A, size: 1, mtime: 1700000000000 }
    const files: Record<string, unknown> = {
      'good.md': goodFile,
      'tomb.md': { hash: '', size: 0, mtime: 1700000000001, deleted: true },
      'max.md': { hash: HASH_A, size: MAX_FILE_BYTES, mtime: 1700000000002 },
      'zero.md': { hash: HASH_B, size: 0, mtime: 1700000000003, deleted: false },
      '../evil.md': goodFile,
      '/abs.md': goodFile,
      'a\\b.md': goodFile,
      'a/../b.md': goodFile,
      'a//b.md': goodFile,
      'a/./b.md': goodFile,
      'ctl\u0001.md': goodFile,
      'dir/': goodFile,
      '': goodFile,
      'bad-hash.md': { hash: 'XYZ', size: 1, mtime: 1 },
      'upper-hash.md': { hash: HASH_A.toUpperCase(), size: 1, mtime: 1 },
      'neg-size.md': { hash: HASH_A, size: -1, mtime: 1 },
      'float-size.md': { hash: HASH_A, size: 1.5, mtime: 1 },
      'huge.md': { hash: HASH_A, size: MAX_FILE_BYTES + 1, mtime: 1 },
      'bad-mtime.md': { hash: HASH_A, size: 1, mtime: 'x' },
      'bad-deleted.md': { hash: HASH_A, size: 1, mtime: 1, deleted: 'yes' },
      'bad-tomb.md': { hash: HASH_A, size: 0, mtime: 1, deleted: true },
      'empty-hash.md': { hash: '', size: 0, mtime: 1 },
      'not-object.md': 'nope',
    }
    const opened = await openRaw({ files: files as unknown as Record<string, FileMeta> })
    expect(Object.keys(opened.payload.files).sort()).toEqual(['good.md', 'max.md', 'tomb.md', 'zero.md'])
    expect(opened.payload.files['good.md']).toEqual(goodFile)
    expect(opened.payload.files['tomb.md']).toEqual({ hash: '', size: 0, mtime: 1700000000001, deleted: true })
    expect(opened.payload.files['zero.md']).toEqual({ hash: HASH_B, size: 0, mtime: 1700000000003 })
    const rejected = opened.warnings.filter((w) => w.code === 'manifest-entry-rejected')
    expect(rejected.every((w) => w.target === 'files' && w.detail)).toBe(true)
    expect(rejected).toHaveLength(Object.keys(files).length - 4)
    for (const key of ['../evil.md', '/abs.md', 'a\\b.md', 'bad-hash.md', 'huge.md', 'bad-tomb.md', 'not-object.md', '']) {
      expect(rejected.some((w) => w.key === key), key).toBe(true)
    }
  })

  it('data / dataDeleted：逐条校验集合名、记录 id、哈希、时间戳；保留合法的', async () => {
    const opened = await openRaw({
      data: {
        col: { ok: HASH_A, bad: 'ZZZ', '': HASH_B, upper: HASH_A.toUpperCase() },
        'badcol-string': 'not-object',
        'badcol-array': [],
        '': { x: HASH_A },
        'empty-after': { bad: 'x' },
      } as unknown as Manifest['data'],
      dataDeleted: {
        col: { ok: 1700000000000, bad: 'later', neg: -1, inf: null },
        'badcol': [] as unknown as Record<string, number>,
      } as unknown as Manifest['dataDeleted'],
    })
    expect(opened.payload.data).toEqual({ col: { ok: HASH_A } })
    expect(opened.payload.dataDeleted).toEqual({ col: { ok: 1700000000000 } })
    const rejected = opened.warnings.filter((w) => w.code === 'manifest-entry-rejected')
    const dataKeys = rejected.filter((w) => w.target === 'data').map((w) => w.key).sort()
    expect(dataKeys).toEqual(['', 'badcol-array', 'badcol-string', 'col#', 'col#bad', 'col#upper', 'empty-after#bad'].sort())
    const deletedKeys = rejected.filter((w) => w.target === 'dataDeleted').map((w) => w.key).sort()
    expect(deletedKeys).toEqual(['badcol', 'col#bad', 'col#inf', 'col#neg'].sort())
    // 所有告警都带 detail
    expect(rejected.every((w) => typeof w.detail === 'string' && w.detail.length > 0)).toBe(true)
  })

  it('保留的 data 记录不会被 __proto__ 之类的 key 污染原型', async () => {
    const opened = await openRaw({
      data: JSON.parse('{"col":{"__proto__":"' + HASH_A + '","constructor":"' + HASH_B + '"}}') as Manifest['data'],
    })
    expect(Object.keys(opened.payload.data['col']!).sort()).toEqual(['__proto__', 'constructor'])
    expect(opened.payload.data['col']!['__proto__']).toBe(HASH_A)
    expect(Object.getPrototypeOf(opened.payload.data['col']!)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).__proto__).toBe(Object.prototype)
  })
})

describe('selectManifest：按 rev 降序取第一个能解密校验的代，坏代回退并告警', () => {
  const select = (candidates: ManifestCandidate[]) =>
    selectManifest({ spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, candidates })

  it('多代乱序：选 rev 最大的合法代；更老的坏代不产生告警', async () => {
    const g1 = await sealedGeneration(1, '', '11111111')
    const g2 = await sealedGeneration(2, g1.name, '22222222')
    const g3 = await sealedGeneration(3, g2.name, '33333333')
    const result = await select([g2, g1, g3])
    expect(result.selected?.rev).toBe(3)
    expect(result.selected?.name).toBe(g3.name)
    expect(result.selected?.prev).toBe(g2.name)
    expect(result.warnings).toEqual([])
    const withOldCorrupt = await select([{ name: g1.name, bytes: utf8('garbage') }, g2])
    expect(withOldCorrupt.selected?.rev).toBe(2)
    expect(withOldCorrupt.warnings).toEqual([])
  })

  it('最新代损坏/半截 → 回退上一代并记 manifest-corrupt（带 detail）', async () => {
    const g1 = await sealedGeneration(1, '', '11111111')
    const g2 = await sealedGeneration(2, g1.name, '22222222')
    const g3 = await sealedGeneration(3, g2.name, '33333333')
    for (const [label, bytes] of [
      ['not json', utf8('garbage')],
      ['half', g3.bytes.subarray(0, Math.floor(g3.bytes.length / 2))],
      ['empty', new Uint8Array(0)],
    ] as const) {
      const result = await select([g1, g2, { name: g3.name, bytes }])
      expect(result.selected?.rev, label).toBe(2)
      expect(result.selected?.name, label).toBe(g2.name)
      const corrupt = result.warnings.filter((w) => w.code === 'manifest-corrupt')
      expect(corrupt, label).toHaveLength(1)
      expect(corrupt[0]!.name).toBe(g3.name)
      expect(corrupt[0]!.detail).toBe('manifest-format')
    }
  })

  it('最新代名字合法但 rev 与内容不符 → 回退；错误详情为底层码', async () => {
    const g1 = await sealedGeneration(1, '', '11111111')
    const payload = nodePayload(baseManifest({ rev: 2 }), { prev: g1.name })
    const sealed = nodeSeal({ payload, rev: 3, prev: g1.name, suffix: '22222222' })
    // 信封/文件名/AAD 都按 rev=3；解密后载荷 rev=2 → manifest-invalid
    const result = await select([g1, { name: sealed.name, bytes: sealed.bytes }])
    expect(result.selected?.rev).toBe(1)
    expect(result.warnings.some((w) => w.code === 'manifest-corrupt' && w.detail === 'manifest-invalid')).toBe(true)
  })

  it('文件名不合法的候选被跳过并告警 manifest-name-invalid', async () => {
    const g1 = await sealedGeneration(1, '', '11111111')
    const g2 = await sealedGeneration(2, g1.name, '22222222')
    const result = await select([g1, { name: 'notes.json', bytes: g2.bytes }])
    expect(result.selected?.rev).toBe(1)
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'manifest-name-invalid', name: 'notes.json' }),
    ])
  })

  it('同 rev 多个合法代：按文件名字典序降序取第一个；载荷不同告警 manifest-fork，载荷相同不告警', async () => {
    const prev = 'm-000000000003-33333333.json'
    const a = await sealedGeneration(4, prev, '11111111', { deviceName: 'A' })
    const b = await sealedGeneration(4, prev, '22222222', { deviceName: 'B' })
    const fork = await select([a, b])
    expect(fork.selected?.name).toBe(b.name)
    expect(fork.selected?.payload.deviceName).toBe('B')
    expect(fork.warnings).toEqual([
      expect.objectContaining({ code: 'manifest-fork', name: a.name, detail: 'same-rev-different-payload' }),
    ])

    const sameA = await sealedGeneration(4, prev, '11111111', { deviceName: 'A' })
    const sameB = await sealedGeneration(4, prev, '22222222', { deviceName: 'A' })
    const duplicate = await select([sameA, sameB])
    expect(duplicate.selected?.name).toBe(sameB.name)
    expect(duplicate.warnings).toEqual([])

    // 字典序最大但损坏 → 取次大合法者，并记 corrupt + fork
    const brokenB = { name: b.name, bytes: utf8('broken') }
    const fallback = await select([brokenB, a])
    expect(fallback.selected?.name).toBe(a.name)
    expect(fallback.warnings.some((w) => w.code === 'manifest-corrupt' && w.name === b.name)).toBe(true)
  })

  it('空候选 → selected null；全部坏 → selected null 且逐个 manifest-corrupt', async () => {
    const empty = await select([])
    expect(empty.selected).toBeNull()
    expect(empty.warnings).toEqual([])
    const g1 = await sealedGeneration(1, '', '11111111')
    const bad = await select([
      { name: g1.name, bytes: utf8('x') },
      { name: 'm-000000000002-22222222.json', bytes: utf8('y') },
    ])
    expect(bad.selected).toBeNull()
    expect(bad.warnings.filter((w) => w.code === 'manifest-corrupt')).toHaveLength(2)
    expect(bad.warnings.map((w) => w.name).sort()).toEqual([g1.name, 'm-000000000002-22222222.json'].sort())
  })

  it('被选中的 manifest 的条目拒收告警会一并返回', async () => {
    const payload = nodePayload(
      baseManifest({ rev: 1, files: { 'ok.md': { hash: HASH_A, size: 1, mtime: 1 }, '../bad.md': { hash: HASH_A, size: 1, mtime: 1 } } }),
    )
    const sealed = nodeSeal({ payload, rev: 1, prev: '', suffix: '11111111' })
    const result = await select([{ name: sealed.name, bytes: sealed.bytes }])
    expect(result.selected?.rev).toBe(1)
    expect(Object.keys(result.selected!.payload.files)).toEqual(['ok.md'])
    const entryWarnings: ManifestWarning[] = result.warnings.filter((w) => w.code === 'manifest-entry-rejected')
    expect(entryWarnings).toHaveLength(1)
    expect(entryWarnings[0]).toMatchObject({ target: 'files', key: '../bad.md' })
  })
})

describe('manifest 资源上限（M2）', () => {
  const blobMap = { [HASH_A]: 'd'.repeat(64) }

  it('默认上限常量；seal 拒绝超条目/超文件/超载荷/超信封，边界内通过', async () => {
    expect(DEFAULT_MANIFEST_LIMITS).toEqual({
      maxBytes: MAX_MANIFEST_BYTES,
      maxPayloadBytes: 16 * 1024 * 1024,
      maxEntries: 200_000,
      maxFiles: 100_000,
    })
    const input = { spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, manifest: baseManifest(), prev: '', publishedAt: 1700000009999 }
    // baseManifest：2 files + 1 data + 1 dataDeleted = 4 条
    await expect(sealManifest(input, { maxEntries: 3 })).rejects.toMatchObject({ code: 'manifest-too-large' })
    await expect(sealManifest(input, { maxEntries: 4 })).resolves.toBeTruthy()
    await expect(sealManifest(input, { maxFiles: 1 })).rejects.toMatchObject({ code: 'manifest-too-large' })
    await expect(sealManifest(input, { maxFiles: 2 })).resolves.toBeTruthy()
    await expect(sealManifest(input, { maxPayloadBytes: 100 })).rejects.toMatchObject({ code: 'manifest-too-large' })
    await expect(sealManifest(input, { maxBytes: 100 })).rejects.toMatchObject({ code: 'manifest-too-large' })
    // blobIds 也计入总条目：4 + 1 = 5
    await expect(sealManifest({ ...input, blobIds: blobMap }, { maxEntries: 4 })).rejects.toMatchObject({
      code: 'manifest-too-large',
    })
    await expect(sealManifest({ ...input, blobIds: blobMap }, { maxEntries: 5 })).resolves.toBeTruthy()
    // 只允许把上限调小：传超大值仍被默认值约束（不因调用方传大值而放开）
    await expect(sealManifest(input, { maxBytes: Number.MAX_SAFE_INTEGER })).resolves.toBeTruthy()
  })

  it('open 限制：条目/文件数/外层字节/解密载荷字节（JSON.parse 之前）', async () => {
    const payload = nodePayload(baseManifest())
    const sealed = nodeSeal({ payload, rev: 7, prev: '', suffix: '11111111' })
    const open = (limits: Record<string, number>) =>
      openManifest({ spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, name: sealed.name, bytes: sealed.bytes }, limits)
    await expect(open({ maxEntries: 3 })).rejects.toMatchObject({ code: 'manifest-too-large' })
    await expect(open({ maxEntries: 4 })).resolves.toBeTruthy()
    await expect(open({ maxFiles: 1 })).rejects.toMatchObject({ code: 'manifest-too-large' })
    await expect(open({ maxBytes: 10 })).rejects.toMatchObject({ code: 'manifest-too-large' })

    const big = nodeSeal({ payload: nodePayload(baseManifest(), { deviceName: 'x'.repeat(2000) }), rev: 7, prev: '', suffix: '22222222' })
    await expect(
      openManifest(
        { spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, name: big.name, bytes: big.bytes },
        { maxPayloadBytes: 500 },
      ),
    ).rejects.toMatchObject({ code: 'manifest-too-large' })

    // 默认 16MiB 载荷上限：17MiB 的 JSON 在 JSON.parse 之前按字节拒绝
    const huge = nodeSeal({
      payload: nodePayload(baseManifest(), { deviceName: 'x'.repeat(17 * 1024 * 1024) }),
      rev: 7,
      prev: '',
      suffix: '33333333',
    })
    await expect(
      openManifest({ spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, name: huge.name, bytes: huge.bytes }),
    ).rejects.toMatchObject({ code: 'manifest-too-large' })
  })

  it('selectManifest 透传 limits：超限代按 manifest-corrupt(manifest-too-large) 回退', async () => {
    const payload = nodePayload(baseManifest())
    const sealed = nodeSeal({ payload, rev: 7, prev: '', suffix: '11111111' })
    const result = await selectManifest(
      { spaceKey: SPACE_KEY, spaceId: SPACE_ID, storageDeviceId: DEVICE_ID, candidates: [{ name: sealed.name, bytes: sealed.bytes }] },
      { maxEntries: 1 },
    )
    expect(result.selected).toBeNull()
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'manifest-corrupt', detail: 'manifest-too-large' })])
  })
})
