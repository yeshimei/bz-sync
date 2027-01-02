// @vitest-environment jsdom
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import { t as i18nT, setLocale } from '../src/i18n'
import { retentionQuotaModel } from '../src/ui/shell-mode'
import { StorageEditModal } from '../src/ui/modals/storage'
import type { SyncHost } from '../src/ui/host'
import type { TFn } from '../src/i18n'

const uiT = ((key: string, vars?: Record<string, string | number>) => i18nT(key as never, vars as never)) as unknown as TFn

beforeAll(() => {
  setLocale('zh')
  if (!(globalThis as unknown as Record<string, unknown>).createEl) {
    ;(globalThis as unknown as Record<string, unknown>).createEl = (tag: string) => document.createElement(tag)
  }
  for (const m of ['createEl', 'createDiv', 'createSpan', 'addClass', 'removeClass', 'empty', 'setText']) {
    if (!(HTMLElement.prototype as unknown as Record<string, unknown>)[m]) {
      ;(HTMLElement.prototype as unknown as Record<string, unknown>)[m] = function (...args: unknown[]) {
        if (m === 'empty') { (this as unknown as HTMLElement).replaceChildren(); return }
        if (m === 'setText') { (this as unknown as HTMLElement).textContent = String(args[0] ?? ''); return }
        if (m === 'addClass' || m === 'removeClass') {
          for (const c of args.flatMap((x) => Array.isArray(x) ? x : String(x).split(/\s+/))) (this as unknown as HTMLElement).classList[m === 'addClass' ? 'add' : 'remove'](String(c))
          return
        }
        const tag = m === 'createDiv' ? 'div' : m === 'createSpan' ? 'span' : String(args[0])
        const el = document.createElement(tag)
        ;(this as unknown as HTMLElement).append(el)
        return el
      }
    }
  }
})
afterAll(() => { setLocale('auto') })

describe('R6 surgical fixes: free retention effective cap & storage modal surface', () => {
  it('free retention card uses effective plan cap 7 days instead of settings 30d; Pro has no day limit', () => {
    const now = 1_800_000_000_000
    const free = retentionQuotaModel({ isPaid: false, configuredDays: 30, oldestVersionAt: now - 3.5 * 86400000, now })
    expect(free.days).toBe(7)
    expect(free.count).toBe(0)
    expect(free.percent).toBe(50)
    expect(retentionQuotaModel({ isPaid: false, configuredDays: 30, oldestVersionAt: now - 20 * 86400000, now }).percent).toBe(100)
    expect(retentionQuotaModel({ isPaid: false, configuredDays: 30, oldestVersionAt: null, now }).percent).toBe(0)
    const paid = retentionQuotaModel({ isPaid: true, configuredDays: 30, oldestVersionAt: now - 3.5 * 86400000, now })
    expect(paid.days).toBe(0)
    expect(paid.percent).toBe(100)
  })

  it('storage modal kind switch is a clean equal-width vseg and secret toggle is bordered ink', () => {
    const m = new StorageEditModal({ settings: { storages: [], peers: [] }, t: uiT, isMobile: false, version: '0.1.0' } as unknown as SyncHost, null, vi.fn(), 'webdav')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const obj = m as unknown as { containerEl: HTMLElement }
    obj.containerEl = container
    m.onOpen()
    const tabs = container.querySelectorAll('.bz-sync-storage-kind-tabs .bz-sync-vseg-item')
    expect(tabs.length).toBe(2)
    expect(tabs[0]!.classList.contains('is-active')).toBe(true)
    ;(tabs[1] as HTMLButtonElement).click()
    expect(container.querySelector('.bz-sync-storage-kind-tabs .bz-sync-vseg-item.is-active')?.textContent).toContain('S3')
    const tog = container.querySelector('.bz-sync-storage-secret-row button')
    expect(tog?.classList.contains('bz-sync-btn-ink')).toBe(true)
    m.onClose()
  })
})
