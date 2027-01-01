// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TFn } from '../src/i18n'
import { t as i18nT } from '../src/i18n'
import type { PageCtx } from '../src/ui/contract'
import type { SyncHost } from '../src/ui/host'
import { PairQrModal } from '../src/ui/pair-qr'
import { AddDeviceModal } from '../src/ui/modals/add-device'
import { buildPairingLink } from '../src/core/pairing'
import { formatPairLanCode } from '../src/core/pair-crypto'
import { helloPeer, pairWithPeer } from '../src/platform/client'
import { pairWithPeerWs } from '../src/platform/ws-client'

vi.mock('../src/platform/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/client')>()
  return { ...actual, helloPeer: vi.fn(), pairWithPeer: vi.fn() }
})

vi.mock('../src/platform/ws-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/ws-client')>()
  return { ...actual, pairWithPeerWs: vi.fn() }
})

const uiT: TFn = (key, vars) => i18nT(key as never, vars as never)
const NOW = Date.now()
const cleanups: Array<() => void> = []

// jsdom 不自带 Obsidian 的 DOM 扩展方法，补齐 kit/PairQrModal 用到的最小集合
Object.assign(globalThis, {
  createEl: (tag: string) => document.createElement(tag),
})
const proto = HTMLElement.prototype as unknown as Record<string, unknown>
if (!proto.addClass) {
  proto.addClass = function (this: HTMLElement, ...cs: string[]) { this.classList.add(...cs) }
  proto.removeClass = function (this: HTMLElement, ...cs: string[]) { this.classList.remove(...cs) }
  proto.createDiv = function (this: HTMLElement, o?: string | { cls?: string; text?: string }) {
    const d = document.createElement('div')
    if (typeof o === 'string') d.className = o
    else if (o) { if (o.cls) d.className = o.cls; if (o.text) d.textContent = o.text }
    this.appendChild(d)
    return d
  }
  proto.createSpan = function (this: HTMLElement, o?: string | { cls?: string; text?: string }) {
    const d = document.createElement('span')
    if (typeof o === 'string') d.className = o
    else if (o) { if (o.cls) d.className = o.cls; if (o.text) d.textContent = o.text }
    this.appendChild(d)
    return d
  }
  proto.empty = function (this: HTMLElement) { this.replaceChildren() }
  proto.createEl = function (this: HTMLElement, tag: string, o?: string | { cls?: string; text?: string }) {
    const d = document.createElement(tag)
    if (typeof o === 'string') d.className = o
    else if (o) { if (o.cls) d.className = o.cls; if (o.text) d.textContent = o.text }
    this.appendChild(d)
    return d
  }
}

afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn()
    } catch {
      // 已关闭
    }
  }
  document.body.innerHTML = ''
  vi.useRealTimers()
})

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve()
}

function makeHost(overrides: Record<string, unknown> = {}): SyncHost {
  const base: Record<string, unknown> = {
    app: { vault: { getName: () => 'vault' } },
    t: uiT,
    isMobile: true,
    server: null,
    addresses: () => [],
    addressViews: () => [],
    settings: {
      peers: [],
      port: 8747,
      deviceName: '本手机',
      encryption: 'none',
    },
    discoveredPeers: vi.fn(() => []),
    pairFromLink: vi.fn(async () => ({ ok: true })),
    notify: vi.fn(),
    addPeer: vi.fn(async () => undefined),
    engine: {
      deps: {
        http: vi.fn(),
        state: { deviceId: 'self-mobile-1' },
      },
    },
  }
  return { ...base, ...overrides } as unknown as SyncHost
}

function mountNative<T extends { onOpen(): void; onClose(): void }>(m: T): { el: HTMLElement; close: () => void } {
  const container = document.createElement('div')
  const modalEl = document.createElement('div')
  const contentEl = document.createElement('div')
  const titleEl = document.createElement('div')
  modalEl.append(titleEl, contentEl)
  container.append(modalEl)
  document.body.append(container)
  const o = m as unknown as Record<string, unknown> & { open: () => void; close: () => void }
  o.containerEl = container
  o.modalEl = modalEl
  o.contentEl = contentEl
  o.titleEl = titleEl
  o.open = () => {
    m.onOpen()
  }
  o.close = () => {
    m.onClose()
    container.remove()
  }
  m.onOpen()
  cleanups.push(() => {
    try {
      m.onClose()
    } catch {
      // ignore
    }
    container.remove()
  })
  return { el: container, close: () => o.close() }
}

function mountBzs<T extends { onOpen(): void; onClose(): void }>(m: T): { el: HTMLElement; close: () => void } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const o = m as unknown as Record<string, unknown> & { open: () => void; close: () => void }
  o.containerEl = container
  o.open = () => { m.onOpen() }
  o.close = () => { m.onClose(); container.remove() }
  m.onOpen()
  cleanups.push(() => {
    try {
      m.onClose()
    } catch {
      // ignore
    }
    container.remove()
  })
  return { el: container, close: () => o.close() }
}

function findButton(root: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll('button')).find((b) => (b.textContent || '').includes(text))
  if (!btn) throw new Error(`button not found: ${text}; all=${Array.from(root.querySelectorAll('button')).map((b) => b.textContent).join('|')}`)
  return btn
}

function makeValidLink(): string {
  return buildPairingLink({
    v: 2,
    address: '192.168.1.45:8747',
    code: '482910',
    deviceId: 'pc-1',
    deviceName: '书房电脑',
    platform: 'desktop',
    expiresAt: Date.now() + 600_000,
    secret: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
  })
}

describe('PairQrModal mobile client view', () => {
  it('renders connect-to-PC guidance instead of noAddresses dead-end on phone without server', async () => {
    const link = makeValidLink()
    const pairFromLink = vi.fn(async (): Promise<{ ok: boolean; error?: string }> => ({ ok: false, error: 'bad code' }))
    const host = makeHost({ server: null, pairFromLink, addressViews: () => [] })
    const m = new PairQrModal(host)
    const { el, close } = mountNative(m)
    await flush()

    expect(el.textContent).toContain(uiT('pair.qrClientHint' as never))
    expect(el.textContent).not.toContain(uiT('settings.server.noAddresses' as never))
    // 应用内扫码入口已删除：弹窗只保留粘贴配对链接
    expect(Array.from(el.querySelectorAll('button')).some((b) => (b.textContent || '').trim() === uiT('pair.qrTitle' as never))).toBe(false)

    // 空链接不调用 pairFromLink
    findButton(el, uiT('pair.qrLinkConnect' as never)).click()
    await flush()
    expect(pairFromLink).not.toHaveBeenCalled()

    const input = el.querySelector('input')!
    input.value = link
    input.dispatchEvent(new Event('input', { bubbles: true }))
    findButton(el, uiT('pair.qrLinkConnect' as never)).click()
    await flush()
    expect(pairFromLink).toHaveBeenCalledWith(link)
    expect(el.textContent).toContain('bad code')

    vi.mocked(pairFromLink).mockResolvedValueOnce({ ok: true })
    findButton(el, uiT('pair.qrLinkConnect' as never)).click()
    await flush()
    close()
  })
})

describe('AddDeviceModal 3-step wizard', () => {
  function makeCtx(host: SyncHost): PageCtx {
    return { host, app: host.app, t: uiT, wide: false, openModal: vi.fn(), go: vi.fn() } as unknown as PageCtx
  }

  it('step 1 renders four ways (no in-app scan), local client bar and view-my-QR footer; methods switch and change back', async () => {
    const showPairQr = vi.fn()
    const host = makeHost({ server: null, showPairQr })
    const m = new AddDeviceModal(makeCtx(host))
    const { el, close } = mountBzs(m)
    await flush()

    expect(el.querySelectorAll('.bz-sync-add-way').length).toBe(4)
    expect(el.textContent).toContain(uiT('addWizard.way.nearby' as never))
    expect(el.textContent).toContain(uiT('addWizard.way.storage' as never))
    expect(el.textContent).not.toContain(uiT('addWizard.way.scan' as never))
    expect(el.textContent).toContain(uiT('addWizard.localClient' as never))

    findButton(el, uiT('addWizard.viewMyQr' as never)).click()
    expect(showPairQr).toHaveBeenCalledTimes(1)

    ;(Array.from(el.querySelectorAll<HTMLButtonElement>('.bz-sync-add-way'))[1]!).click()
    await flush()
    expect(el.textContent).toContain(uiT('addWizard.codeLead' as never))
    expect(el.querySelector('.bz-sync-add-otp')).toBeTruthy()

    findButton(el, uiT('addWizard.changeMethod' as never)).click()
    await flush()
    expect(el.querySelectorAll('.bz-sync-add-way').length).toBe(4)
    close()
  })

  it('step 1 with a local server shows the real pair code and address', async () => {
    const host = makeHost({
      server: { port: 8748 },
      ensurePairCode: vi.fn(() => ({ code: '482916', expiresAt: NOW + 300000 })),
      addressViews: () => [{ name: 'Wi-Fi', address: '192.168.1.12', kind: 'wifi', excluded: false, usable: true }],
    })
    const m = new AddDeviceModal(makeCtx(host))
    const { el, close } = mountBzs(m)
    await flush()
    expect(el.textContent).toContain(formatPairLanCode('482916'))
    expect(el.textContent).toContain('192.168.1.12:8748')
    close()
  })

  it('mobile code step shows local-network hint after a connection error', async () => {
    const host = makeHost({ server: null })
    const m = new AddDeviceModal(makeCtx(host), { initialMethod: 'code' })
    const { el, close } = mountBzs(m)
    await flush()
    const inner = m as unknown as { address: string; pairCode: string; connectByAddress(): Promise<void> }
    inner.address = '192.168.1.45:8747'
    inner.pairCode = ''
    await inner.connectByAddress()
    await flush()
    expect(el.textContent).toContain(uiT('lanPair.localNetworkHint' as never))
    close()
  })

  it('accepts bare IP without port by probing preferred/default ports and pairing over WS/HTTP fallback', async () => {
    const host = makeHost({ server: null })
    const m = new AddDeviceModal(makeCtx(host), { initialMethod: 'code' })
    mountBzs(m)
    await flush()

    vi.mocked(helloPeer).mockReset()
    vi.mocked(pairWithPeerWs).mockReset()
    vi.mocked(pairWithPeer).mockReset()
    // 8747 不响应，8748 响应 → 应顺延探测到 8748
    vi.mocked(helloPeer).mockImplementation(async ({ address }) => {
      if (address === '192.168.1.45:8748') {
        return { deviceId: 'pc-bare-1', deviceName: '书房电脑', platform: 'desktop' }
      }
      throw new Error('ECONNREFUSED')
    })
    vi.mocked(pairWithPeerWs).mockRejectedValue(new (await import('../src/platform/client')).SyncHttpError('ws-unavailable'))
    vi.mocked(pairWithPeer).mockResolvedValue({ token: 'tok-http', peerId: 'pc-bare-1', deviceId: 'pc-bare-1', deviceName: '书房电脑', platform: 'desktop' })

    const inner = m as unknown as { address: string; pairCode: string; connectByAddress(): Promise<void>; step: number }
    inner.address = '192.168.1.45'
    inner.pairCode = '482910'
    await inner.connectByAddress()
    await flush()

    expect(helloPeer).toHaveBeenCalledWith(expect.objectContaining({ address: '192.168.1.45:8748' }))
    expect(pairWithPeer).toHaveBeenCalledWith(expect.objectContaining({ address: '192.168.1.45:8748', code: '482910' }))
    expect(host.addPeer).toHaveBeenCalledWith(expect.objectContaining({ id: 'pc-bare-1', address: '192.168.1.45:8748', transport: 'http' }))
    expect(inner.step).toBe(3)
  })
})
