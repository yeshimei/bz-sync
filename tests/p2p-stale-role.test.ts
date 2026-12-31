import { describe, expect, it } from 'vitest'
import { shouldInitiateForPeer } from '../src/platform/p2p-adapter'
import { defaultSettings } from '../src/core/settings'

describe('P2P shouldInitiate stale-role semantics (port of feat/webrtc d0a9cea)', () => {
  it('p2p client initiates even when cached remote hasServer is stale true or false', () => {
    for (const hasServer of [true, false]) {
      expect(shouldInitiateForPeer({ transport: 'p2p', address: 'p2p:room:node', hasServer }, 'client')).toBe(true)
      // Also handle legacy address tag without explicit transport field
      expect(shouldInitiateForPeer({ address: 'p2p:room:node', hasServer }, 'client')).toBe(true)
    }
  })

  it('host / unassigned role does not initiate P2P dial; non-P2P respects hasServer', () => {
    expect(shouldInitiateForPeer({ transport: 'p2p', address: 'p2p:r:n', hasServer: true }, 'host')).toBe(false)
    expect(shouldInitiateForPeer({ transport: 'p2p', address: 'p2p:r:n', hasServer: false }, null)).toBe(false)
    expect(shouldInitiateForPeer({ transport: 'ws', address: 'ws://192.168.1.2:8788', hasServer: true }, null)).toBe(true)
    expect(shouldInitiateForPeer({ transport: 'http', address: 'http://192.168.1.2:8788', hasServer: false }, 'client')).toBe(false)
    // defaultSettings sanity (hub fields never auto-populate)
    expect(defaultSettings().hub).toBeUndefined()
  })
})
