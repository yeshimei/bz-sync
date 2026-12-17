import { describe, expect, it } from 'vitest'

import { LocalWriteGate } from '../src/core/local-write-gate'

describe('G3 LocalWriteGate dispose/cancel', () => {
  it('serializes outbound waiters and rejects inbound while owned, then reopens after leave', async () => {
    const gate = new LocalWriteGate()
    expect(await gate.enterOutbound()).toBe(true)
    expect(gate.tryEnterInbound()).toBe(false)
    let second: boolean | null = null
    const waiting = gate.enterOutbound().then((value) => {
      second = value
      return value
    })
    await Promise.resolve()
    expect(second).toBeNull()
    gate.leave('outbound')
    expect(await waiting).toBe(true)
    expect(second).toBe(true)
    expect(gate.tryEnterInbound()).toBe(false)
    gate.leave('outbound')
    expect(gate.tryEnterInbound()).toBe(true)
    gate.leave('inbound')
    expect(await gate.enterOutbound()).toBe(true)
    gate.leave('outbound')
  })

  it('dispose wakes queued outbound waiters with false and refuses new inbound/outbound entries', async () => {
    const gate = new LocalWriteGate()
    expect(await gate.enterOutbound()).toBe(true)
    let resolved: boolean | null = null
    const queued = gate.enterOutbound().then((value) => {
      resolved = value
      return value
    })
    await Promise.resolve()
    expect(resolved).toBeNull()
    gate.dispose()
    expect(await queued).toBe(false)
    gate.leave('outbound')
    expect(gate.tryEnterInbound()).toBe(false)
    expect(await gate.enterOutbound()).toBe(false)
    gate.dispose()
    expect(await gate.enterOutbound()).toBe(false)
  })
})
