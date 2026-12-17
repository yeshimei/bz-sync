import { describe, expect, it } from 'vitest'

import { createSpace } from '../src/platform/storage-crypto'
import { en, zh } from '../src/i18n/strings'
import type { T } from '../src/ui/common'
import * as storageUi from '../src/ui/storage-ui'
import {
  isInsecureHttpEndpoint,
  maskSpaceCode,
  parseSpaceCodeInput,
  spaceFingerprint,
  storageErrorKey,
  storageErrorText,
  storageEndpointLabel,
  storageHostLabel,
  storageKindLabel,
  storageSpaceLink,
} from '../src/ui/storage-ui'

const t: T = (key) => key

describe('直连存储 UI 纯辅助：空间码/深链/掩码/指纹', () => {
  it('空间码深链往返；纯空间码、链接、c=/code= 参数串都能解析；非法输入 → null', () => {
    const { spaceCode } = createSpace()
    const link = storageSpaceLink(spaceCode)
    expect(link).toBe(`obsidian://bz-sync-space?c=${encodeURIComponent(spaceCode)}`)
    expect(parseSpaceCodeInput(spaceCode)).toBe(spaceCode)
    expect(parseSpaceCodeInput(`  ${spaceCode}\n`)).toBe(spaceCode)
    expect(parseSpaceCodeInput(link)).toBe(spaceCode)
    expect(parseSpaceCodeInput(`c=${encodeURIComponent(spaceCode)}`)).toBe(spaceCode)
    expect(parseSpaceCodeInput(`code=${encodeURIComponent(spaceCode)}`)).toBe(spaceCode)
    for (const bad of [
      '',
      '   ',
      'BZS1.bad',
      `obsidian://other?c=${encodeURIComponent(spaceCode)}`,
      'obsidian://bz-sync-space?x=1',
      `https://example.com/?c=${spaceCode}`,
      spaceCode + 'x',
      'c=%E0%A4%A',
    ]) {
      expect(parseSpaceCodeInput(bad), bad).toBeNull()
    }
  })

  it('指纹 = spaceId 前 6 位大写；掩码不暴露完整空间码/密钥', () => {
    const { spaceCode, spaceId } = createSpace()
    expect(spaceFingerprint(spaceCode)).toBe(spaceId.slice(0, 6).toUpperCase())
    expect(spaceFingerprint(spaceCode)).toMatch(/^[A-Z0-9_-]{6}$/)
    const masked = maskSpaceCode(spaceCode)
    expect(masked).not.toBe(spaceCode)
    expect(masked).not.toContain(spaceCode)
    expect(masked.startsWith('BZS1.')).toBe(true)
    expect(masked).toContain('…')
    expect(maskSpaceCode('nope')).toBe('••••••')
    expect(spaceFingerprint('nope')).toBe('------')
  })
})

describe('直连存储 UI 纯辅助：地址/种类/错误码', () => {
  it('地址显示为 host+path（去尾斜杠）；明文 http 判断；种类标签', () => {
    expect(storageHostLabel('https://cloud.example.com/remote.php/dav/files/alice/')).toBe(
      'cloud.example.com/remote.php/dav/files/alice',
    )
    expect(storageHostLabel('https://dav.example.com/')).toBe('dav.example.com')
    expect(storageHostLabel('not a url')).toBe('not a url')
    expect(isInsecureHttpEndpoint('http://localhost:8080/dav')).toBe(true)
    expect(isInsecureHttpEndpoint('https://dav.example.com')).toBe(false)
    expect(isInsecureHttpEndpoint('nope')).toBe(false)
    expect(storageKindLabel(t, 'webdav')).toBe('storage.kindWebdav')
    expect(storageKindLabel(t, 's3')).toBe('storage.kindS3')
    expect(storageEndpointLabel({ kind: 'webdav', endpoint: 'https://dav.example.com/dav/' })).toBe('dav.example.com/dav')
    expect(storageEndpointLabel({ kind: 's3', endpoint: 'https://s3.example.com', bucket: 'mybucket' })).toBe('s3.example.com · mybucket')
    expect(storageEndpointLabel({ kind: 's3', endpoint: 'https://s3.example.com' })).toBe('s3.example.com')
  })

  it('错误码 → 文案键：HTTP 401/403/404/405/409/507/429/5xx、WebDAV、存储/加密/回滚/删除保护；未知码不显示原始 message', () => {
    expect(storageErrorKey('http-401')).toBe('storage.err.auth')
    expect(storageErrorKey('http-403')).toBe('storage.err.forbidden')
    expect(storageErrorKey('http-404')).toBe('storage.err.notFound')
    expect(storageErrorKey('http-405')).toBe('storage.err.notWritable')
    expect(storageErrorKey('http-409')).toBe('storage.err.notWritable')
    expect(storageErrorKey('http-507')).toBe('storage.err.notWritable')
    expect(storageErrorKey('http-429')).toBe('storage.err.rateLimited')
    expect(storageErrorKey('http-502')).toBe('storage.err.server')
    expect(storageErrorKey('http-418')).toBeNull()
    expect(storageErrorKey('unauthorized')).toBe('storage.err.auth')
    expect(storageErrorKey('not-writable')).toBe('storage.err.notWritable')
    expect(storageErrorKey('remote-too-large')).toBe('storage.err.tooLarge')
    expect(storageErrorKey('xml-parse')).toBe('storage.err.badResponse')
    expect(storageErrorKey('space-code-invalid')).toBe('storage.err.space')
    expect(storageErrorKey('crypto-unavailable')).toBe('storage.err.crypto')
    expect(storageErrorKey('blob-decrypt')).toBe('storage.err.corrupt')
    expect(storageErrorKey('manifest-too-large')).toBe('storage.err.corrupt')
    expect(storageErrorKey('raw-http-unavailable')).toBe('storage.err.rawHttp')
    expect(storageErrorKey('unsupported-kind')).toBe('storage.err.unsupported')
    expect(storageErrorKey('remote-rollback')).toBe('storage.err.rollback')
    expect(storageErrorKey('delete-guard')).toBe('storage.err.deleteGuard')
    expect(storageErrorKey('busy')).toBe('storage.err.busy')
    expect(storageErrorKey('storage-missing')).toBe('storage.err.storageMissing')
    expect(storageErrorKey('storage-error')).toBe('storage.err.unknown')
    expect(storageErrorKey('bad-config')).toBe('storage.err.invalidConfig')
    expect(storageErrorKey('signature-mismatch')).toBe('storage.err.signature')
    expect(storageErrorKey('access-denied')).toBe('storage.err.accessDenied')
    expect(storageErrorKey('clock-skew')).toBe('storage.err.clockSkew')
    expect(storageErrorKey('slow-down')).toBe('storage.err.slowDown')
    expect(storageErrorKey('s3-list-truncated')).toBe('storage.err.listTruncated')
    expect(storageErrorKey('bad-request')).toBe('storage.err.badRequest')
    expect(storageErrorKey('s3-bucket-missing')).toBe('storage.err.s3Bucket')
    expect(storageErrorKey('s3-credentials-missing')).toBe('storage.err.s3Credentials')
    expect(storageErrorKey('something else with secret')).toBeNull()
    expect(storageErrorKey(undefined)).toBeNull()
    expect(storageErrorText(t, 'http-401')).toBe('storage.err.auth')
    expect(storageErrorText(t, 'weird-code')).toBe('storage.err.unknown')
    expect(storageErrorText(t, undefined)).toBe('storage.err.unknown')
    // 未知码（可能夹带原始 message）一律落到通用文案，不回显原文
    expect(storageErrorText(t, 'secret-password-in-message')).toBe('storage.err.unknown')
  })
})

describe('存储编辑弹层按 kind 的文案映射（storageEditCopy）', () => {
  const kindOf = (kind: 'webdav' | 's3', editing: boolean): Record<string, string> => {
    // 先断言 helper 存在（TDD 红：实现前这里失败），再做类型转换调用
    expect(typeof (storageUi as unknown as Record<string, unknown>).storageEditCopy).toBe('function')
    return storageUi.storageEditCopy(kind, editing) as unknown as Record<string, string>
  }

  it('WebDAV：标题/说明/endpoint/name/prefix/insecure 沿用原文案 key；add 与 edit 标题区分', () => {
    const add = kindOf('webdav', false)
    const edit = kindOf('webdav', true)
    expect(add).toMatchObject({
      title: 'storage.addWebdav',
      desc: 'storage.descWebdav',
      endpointLabel: 'storage.field.endpoint',
      endpointDesc: 'storage.field.endpointDesc',
      nameDesc: 'storage.field.nameDesc',
      namePlaceholder: 'storage.field.namePlaceholder',
      prefixLabel: 'storage.field.prefix',
      prefixDesc: 'storage.field.prefixDesc',
      insecureDesc: 'storage.field.allowInsecureHttpDesc',
      insecureWarn: 'storage.field.allowInsecureHttpWarn',
    })
    expect(edit.title).toBe('storage.editWebdav')
    expect(edit.endpointLabel).toBe('storage.field.endpoint')
    expect(edit.endpointDesc).toBe('storage.field.endpointDesc')
  })

  it('S3：标题/说明/endpoint/name/prefix/insecure 全部用 S3 专用 key（与 WebDAV 不同）；add 与 edit 标题区分', () => {
    const add = kindOf('s3', false)
    const edit = kindOf('s3', true)
    expect(add).toMatchObject({
      title: 'storage.addS3',
      desc: 'storage.descS3',
      endpointLabel: 'storage.field.endpointS3',
      endpointDesc: 'storage.field.endpointDescS3',
      endpointPlaceholder: 'storage.field.endpointPlaceholderS3',
      nameDesc: 'storage.field.nameDescS3',
      namePlaceholder: 'storage.field.namePlaceholderS3',
      prefixLabel: 'storage.field.prefixS3',
      prefixDesc: 'storage.field.prefixDescS3',
      insecureDesc: 'storage.field.allowInsecureHttpDescS3',
      insecureWarn: 'storage.field.allowInsecureHttpWarnS3',
    })
    expect(edit.title).toBe('storage.editS3')
    expect(edit.desc).toBe('storage.descS3')
    const webdav = kindOf('webdav', false)
    for (const key of ['title', 'desc', 'endpointLabel', 'endpointDesc', 'endpointPlaceholder', 'nameDesc', 'namePlaceholder', 'prefixLabel', 'prefixDesc', 'insecureDesc', 'insecureWarn']) {
      expect(add[key], key).not.toBe(webdav[key])
    }
  })

  it('zh/en 文案：S3 的标题/说明/endpoint 不含 WebDAV/DAV 字样，含 S3/bucket 说明；WebDAV 原文案保留', () => {
    const add = kindOf('s3', false)
    const edit = kindOf('s3', true)
    for (const [lang, table] of [['zh', zh], ['en', en]] as const) {
      const text = (key: string): string => (table as Record<string, string>)[key] ?? ''
      for (const key of [
        'title', 'desc', 'endpointLabel', 'endpointDesc', 'endpointPlaceholder', 'nameDesc', 'namePlaceholder',
        'prefixLabel', 'prefixDesc', 'insecureDesc', 'insecureWarn',
      ]) {
        expect(text(add[key]!), `${lang}:${add[key]}`).toBeTruthy()
      }
      expect(text(edit.title!)).toMatch(/S3/)
      expect(text(add.title!)).toMatch(/S3/)
      expect(text(add.endpointLabel!)).toMatch(/S3/)
      expect(text(add.endpointLabel!)).not.toMatch(/WebDAV|DAV 根/)
      expect(text(add.endpointDesc!)).toMatch(/S3/)
      expect(text(add.endpointDesc!)).toMatch(/bucket/i)
      expect(text(add.endpointDesc!)).not.toMatch(/WebDAV|DAV 根|DAV root/)
      expect(text(add.endpointPlaceholder!)).toMatch(/^https:\/\//)
      expect(text(add.desc!)).toMatch(/S3/)
      expect(text(add.desc!)).not.toMatch(/WebDAV/)
      expect(text(add.nameDesc!)).not.toMatch(/Nextcloud|WebDAV/)
      expect(text(add.prefixDesc!)).not.toMatch(/DAV/)
      expect(text(add.insecureDesc!)).not.toMatch(/Basic/)
      expect(text(add.insecureWarn!)).not.toMatch(/Basic|用户名|password|Password/)
      // WebDAV 原文案保留
      expect(text('storage.field.endpoint')).toMatch(/WebDAV/)
      expect(text('storage.field.endpointDesc')).toMatch(/DAV 根|DAV root/)
      expect(text('storage.descWebdav')).toMatch(/WebDAV/)
      expect(text('storage.addWebdav')).toMatch(/WebDAV/)
    }
  })
})
