import { describe, expect, it } from 'vitest'

import { mergeTexts, resolveMerge } from '../src/core/merge3'

const text = (...rows: string[]): string => rows.join('\n') + '\n'

describe('mergeTexts', () => {
  it('takes remote when local unchanged', () => {
    const r = mergeTexts(text('a', 'b'), text('a', 'b'), text('a', 'B'))
    expect(r.clean).toBe(true)
    expect(r.text).toBe(text('a', 'B'))
  })

  it('merges non-overlapping edits', () => {
    const base = text('a', 'b', 'c', 'd')
    const local = text('A', 'b', 'c', 'd')
    const remote = text('a', 'b', 'c', 'D')
    const r = mergeTexts(base, local, remote)
    expect(r.clean).toBe(true)
    expect(r.text).toBe(text('A', 'b', 'c', 'D'))
  })

  it('conflicts when both edit the same line', () => {
    const base = text('a', 'b', 'c')
    const local = text('a', 'local', 'c')
    const remote = text('a', 'remote', 'c')
    const r = mergeTexts(base, local, remote)
    expect(r.clean).toBe(false)
    expect(r.conflicts).toHaveLength(1)
    expect(r.conflicts[0]!.local).toEqual(['local'])
    expect(r.conflicts[0]!.remote).toEqual(['remote'])
  })

  it('keeps both insertions at different places', () => {
    const base = text('a', 'b', 'c')
    const local = text('a', 'local', 'b', 'c')
    const remote = text('a', 'b', 'c', 'remote')
    const r = mergeTexts(base, local, remote)
    expect(r.clean).toBe(true)
    expect(r.text).toBe(text('a', 'local', 'b', 'c', 'remote'))
  })

  it('handles both deleting the same line', () => {
    const base = text('a', 'b', 'c')
    const local = text('a', 'c')
    const remote = text('a', 'c')
    const r = mergeTexts(base, local, remote)
    expect(r.clean).toBe(true)
    expect(r.text).toBe(text('a', 'c'))
  })

  it('handles empty base', () => {
    const r = mergeTexts('', text('a'), text('b'))
    expect(r.clean).toBe(false)
    expect(r.conflicts).toHaveLength(1)
  })

  it('resolves with explicit choices', () => {
    const base = text('a', 'b', 'c')
    const local = text('a', 'L', 'c')
    const remote = text('a', 'R', 'c')
    const r = mergeTexts(base, local, remote)
    expect(resolveMerge(r, ['remote'], '\n', true)).toBe(text('a', 'R', 'c'))
    expect(resolveMerge(r, ['local'], '\n', true)).toBe(text('a', 'L', 'c'))
  })

  it('preserves CRLF and missing trailing newline', () => {
    const base = 'a\r\nb'
    const local = 'a\r\nB'
    const remote = 'a\r\nb'
    const r = mergeTexts(base, local, remote)
    expect(r.text).toBe('a\r\nB')
  })
})
