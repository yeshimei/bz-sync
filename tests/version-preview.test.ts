import { describe, expect, it } from 'vitest'

import {
  VERSION_PREVIEW_MAX_BYTES,
  VERSION_PREVIEW_MAX_LINES,
  previewVersionContent,
} from '../src/core/version-preview'

const enc = (text: string) => new TextEncoder().encode(text)

describe('S8 version preview pure function', () => {
  it('handles null/empty/binary without decoding binary as text', () => {
    expect(previewVersionContent(null)).toMatchObject({ kind: 'missing', text: '', bytes: 0 })
    expect(previewVersionContent(new Uint8Array())).toMatchObject({ kind: 'empty', text: '', bytes: 0 })
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])
    expect(previewVersionContent(png)).toMatchObject({ kind: 'binary', text: '', bytes: png.length, truncated: false })
  })

  it('truncates text at 4KB on a UTF-8 boundary', () => {
    const prefix = 'a'.repeat(VERSION_PREVIEW_MAX_BYTES - 2)
    const bytes = enc(prefix + '汉字')
    const preview = previewVersionContent(bytes)
    expect(preview.kind).toBe('text')
    expect(preview.truncated).toBe(true)
    expect(preview.reason).toBe('bytes')
    expect(new TextEncoder().encode(preview.text).length).toBeLessThanOrEqual(VERSION_PREVIEW_MAX_BYTES)
    expect(preview.text).toBe(prefix)
    expect(preview.bytes).toBe(bytes.length)
  })

  it('truncates at 200 lines and treats CRLF as one line ending', () => {
    const crlf = Array.from({ length: 199 }, (_, i) => `line-${i + 1}`).join('\r\n') + '\r\n'
    expect(previewVersionContent(enc(crlf))).toMatchObject({ kind: 'text', truncated: false })
    const many = Array.from({ length: 201 }, (_, i) => `L${i + 1}`).join('\r\n')
    const preview = previewVersionContent(enc(many))
    expect(preview.kind).toBe('text')
    expect(preview.truncated).toBe(true)
    expect(preview.reason).toBe('lines')
    expect(preview.text.split('\n')).toHaveLength(VERSION_PREVIEW_MAX_LINES)
    expect(preview.text).toContain('L200')
    expect(preview.text).not.toContain('L201')
  })

  it('reports both limits when both exceeded', () => {
    const preview = previewVersionContent(enc('x\n'.repeat(2050)))
    expect(preview.kind).toBe('text')
    expect(preview.truncated).toBe(true)
    expect(preview.reason).toBe('bytes-and-lines')
    expect(preview.text.split('\n').length).toBeLessThanOrEqual(VERSION_PREVIEW_MAX_LINES)
  })
})
