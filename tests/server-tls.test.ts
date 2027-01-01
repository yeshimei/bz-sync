import { describe, expect, it, vi } from 'vitest'

import { startSyncServer } from '../src/platform/server'

function fakeServer() {
  return {
    listen: vi.fn((port: number, _host: string, cb: () => void) => {
      cb()
    }),
    once: vi.fn(),
    removeListener: vi.fn(),
    address: vi.fn(() => ({ port: 8747 })),
    close: vi.fn((cb?: () => void) => cb?.()),
    closeAllConnections: vi.fn(),
  }
}

function deps() {
  return {
    deviceId: 'server',
    deviceName: () => 'server',
    platform: 'desktop' as const,
    encryption: false,
    getManifest: () => ({ protocol: 1 as const, deviceId: 'server', deviceName: 'server', platform: 'desktop' as const, hasServer: true, rev: 1, files: {}, data: {}, dataDeleted: {} }),
    readFile: async () => new Uint8Array(),
    writeFile: async () => undefined,
    deleteFile: async () => undefined,
    getData: async () => ({}),
    putData: async () => undefined,
    commit: async () => undefined,
    getPairCode: () => ({ code: '123456', expiresAt: Date.now() + 60_000 }),
    pair: async () => ({ token: 'ab'.repeat(32), peerId: 'peer' }),
    findPeerByKey: () => null,
  }
}

describe('server TLS wiring (audit 7)', () => {
  it('starts an https server when cert + key are ready and an https module is available', async () => {
    const httpServer = fakeServer()
    const httpsServer = fakeServer()
    const http = { createServer: vi.fn(() => httpServer) }
    const httpsModule = { createServer: vi.fn(() => httpsServer) }

    const server = await startSyncServer(
      {
        ...deps(),
        http,
        httpsModule,
        tls: { cert: 'CERT-BODY', key: 'KEY-BODY', passphrase: 'pw' },
      },
      0,
    )

    expect(httpsModule.createServer).toHaveBeenCalledTimes(1)
    const options = (httpsModule.createServer.mock.calls as Array<Array<unknown>>)[0]?.[0] as unknown as { cert: string; key: string; passphrase?: string }
    expect(options.cert).toBe('CERT-BODY')
    expect(options.key).toBe('KEY-BODY')
    expect(options.passphrase).toBe('pw')
    expect(http.createServer).not.toHaveBeenCalled()
    server.close()
  })

  it('falls back to plain http when TLS is half-configured (missing cert) even if https module exists', async () => {
    const httpServer = fakeServer()
    const http = { createServer: vi.fn(() => httpServer) }
    const httpsModule = { createServer: vi.fn(() => fakeServer()) }

    const server = await startSyncServer(
      {
        ...deps(),
        http,
        httpsModule,
        tls: { cert: '', key: 'KEY-BODY' },
      },
      0,
    )

    expect(http.createServer).toHaveBeenCalledTimes(1)
    expect(httpsModule.createServer).not.toHaveBeenCalled()
    server.close()
  })

  it('falls back to plain http when no https module is available (browser/test env does not crash)', async () => {
    const httpServer = fakeServer()
    const http = { createServer: vi.fn(() => httpServer) }

    const server = await startSyncServer(
      {
        ...deps(),
        http,
        tls: { cert: 'CERT-BODY', key: 'KEY-BODY' },
      },
      0,
    )

    expect(http.createServer).toHaveBeenCalledTimes(1)
    server.close()
  })
})
