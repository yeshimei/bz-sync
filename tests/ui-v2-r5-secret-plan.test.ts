// @vitest-environment jsdom
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import { t as i18nT, setLocale } from '../src/i18n'
import { StorageEditModal } from '../src/ui/modals/storage'
import { buildPlanCompareTable } from '../src/ui/unlock-table'
import type { SyncHost } from '../src/ui/host'
import type { TFn } from '../src/i18n'

const uiT = ((key: string, vars?: Record<string, string | number>) => i18nT(key as never, vars as never)) as unknown as TFn

beforeAll(() => {
  setLocale('zh')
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
  if (!(globalThis as unknown as Record<string, unknown>).createEl) {
    ;(globalThis as unknown as Record<string, unknown>).createEl = (tag: string) => document.createElement(tag)
  }
})
afterAll(() => { setLocale('auto') })

function minimalHost(): SyncHost {
  return {
    settings: { storages: [], peers: [] },
    t: uiT,
    isMobile: false,
    version: '0.1.0',
    saveSettings: vi.fn(async () => undefined),
  } as unknown as SyncHost
}

function mountM(m: StorageEditModal): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const obj = m as unknown as { containerEl: HTMLElement; open: () => void; close: () => void }
  obj.containerEl = container
  obj.open = () => m.onOpen()
  obj.close = () => m.onClose()
  m.open()
  return container
}

describe('R5 real-device regression fixes', () => {
  it('WebDAV and S3 secret inputs exist inside secret-row and toggle visibility', () => {
    const m = new StorageEditModal(minimalHost(), null, vi.fn(), 'webdav')
    const el = mountM(m)
    const row = el.querySelector('.bz-sync-storage-secret-row')
    expect(row).not.toBeNull()
    const pw = row!.querySelector('input[type="password"]') as HTMLInputElement | null
    expect(pw).not.toBeNull()
    expect(el.querySelectorAll('input[type="password"]').length).toBe(1)
    const toggle = row!.querySelector('button')!
    toggle.click()
    expect(row!.querySelector('input[type="text"]')).not.toBeNull()
    m.onClose()

    const s3 = new StorageEditModal(minimalHost(), null, vi.fn(), 's3')
    const el2 = mountM(s3)
    expect(el2.querySelectorAll('.bz-sync-storage-secret-row input[type="password"]').length).toBe(2)
    expect(el2.querySelector('.bz-sync-urlstyle-row')).not.toBeNull()
    s3.onClose()
  })

  it('unlock compare group rows keep free column untinted and hub lastSuccess interpolates {t}', () => {
    const tbl = buildPlanCompareTable(uiT)
    const groups = tbl.querySelectorAll('.bz-sync-plan-row.is-group')
    expect(groups.length).toBeGreaterThan(0)
    groups.forEach((g) => {
      const cells = g.children
      expect(cells.length).toBe(3)
      expect(cells[1]!.classList.contains('pro')).toBe(false)
      expect(cells[2]!.classList.contains('pro')).toBe(true)
    })
    const formatted = i18nT('storage.lastSuccess', { t: '2026-12-31 12:00' } as never)
    expect(formatted).toContain('2026-12-31 12:00')
    expect(formatted).not.toContain('{t}')
  })
})
