import { describe, expect, it } from 'vitest'

import { planFiles } from '../src/core/planner'
import type { FileMeta } from '../src/core/types'

const meta = (hash: string): FileMeta => ({ hash, size: 1, mtime: 1 })

describe('planFiles', () => {
  it('pulls when only remote changed', () => {
    const plan = planFiles({ 'a.md': meta('old') }, { 'a.md': meta('new') }, { 'a.md': 'old' })
    expect(plan[0]!.action).toBe('pull')
  })

  it('pushes when only local changed', () => {
    const plan = planFiles({ 'a.md': meta('new') }, { 'a.md': meta('old') }, { 'a.md': 'old' })
    expect(plan[0]!.action).toBe('push')
  })

  it('merges when both changed', () => {
    const plan = planFiles({ 'a.md': meta('l') }, { 'a.md': meta('r') }, { 'a.md': 'b' })
    expect(plan[0]!.action).toBe('merge')
  })

  it('flags delete vs modify', () => {
    const plan = planFiles({ 'a.md': meta('') }, { 'a.md': meta('r') }, { 'a.md': 'b' })
    expect(plan[0]!.action).toBe('conflict')
    expect(plan[0]!.reason).toBe('delete-modify')
  })

  it('propagates deletions', () => {
    expect(
      planFiles({ 'a.md': meta('') }, { 'a.md': meta('b') }, { 'a.md': 'b' })[0]!.action,
    ).toBe('delete-remote')
    expect(
      planFiles({ 'a.md': meta('b') }, { 'a.md': meta('') }, { 'a.md': 'b' })[0]!.action,
    ).toBe('delete-local')
  })

  it('treats two creations as add-add conflict', () => {
    const plan = planFiles({ 'a.md': meta('l') }, { 'a.md': meta('r') }, {})
    expect(plan[0]!.reason).toBe('add-add')
  })

  it('keeps identical sides out of the plan', () => {
    expect(planFiles({ 'a.md': meta('x') }, { 'a.md': meta('x') }, {})).toHaveLength(0)
  })
})
