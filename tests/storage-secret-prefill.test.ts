// @vitest-environment jsdom
/**
 * 直连存储编辑弹窗：已保存密钥回填进密码框，默认遮掩，点「显示」看明文。
 * 契约见 .scratch/storage-secret-prefill/spec.md。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { t as i18nT, setLocale } from '../src/i18n'
import type { TFn } from '../src/i18n'
import type { SyncHost } from '../src/ui/host'
import type { StorageConfig } from '../src/core/types'
import { StorageEditModal } from '../src/ui/modals/storage'
import { HubModal } from '../src/ui/modals/hub'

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

const WEBDAV: StorageConfig = {
  id: 'st1', kind: 'webdav', name: '坚果云', endpoint: 'https://dav.jianguoyun.com/dav/', username: 'u@qq.com', password: 'saved-app-password', autoSync: true, prefix: '', maxFileMB: 64,
} as unknown as StorageConfig

const S3CFG: StorageConfig = {
  id: 'st2', kind: 's3', name: 'R2 桶', endpoint: 'https://acc.r2.cloudflarestorage.com', bucket: 'bz-vault', region: 'auto', accessKeyId: 'AKID', secretAccessKey: 'saved-secret-key', sessionToken: 'saved-session-token', urlStyle: 'path', autoSync: true, prefix: '', maxFileMB: 64,
} as unknown as StorageConfig

function makeHost(overrides: Record<string, unknown> = {}): SyncHost {
  return {
    settings: { storages: [WEBDAV, S3CFG], peers: [] },
    t: uiT,
    isMobile: false,
    version: '0.1.0',
    saveSettings: vi.fn(async () => undefined),
    saveStorage: vi.fn(async (cfg: StorageConfig) => cfg),
    testStorageConfig: vi.fn(async () => ({ ok: true })),
    notify: vi.fn(),
    ...overrides,
  } as unknown as SyncHost
}

function mount(m: { open(): void; onOpen(): void; onClose(): void }): { container: HTMLElement; close(): void } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const obj = m as unknown as { containerEl: HTMLElement; open: () => void; close: () => void }
  obj.containerEl = container
  obj.open = () => m.onOpen()
  obj.close = () => m.onClose()
  m.open()
  return { container, close: () => m.onClose() }
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === text)
  if (!found) throw new Error(`button not found: ${text}`)
  return found as HTMLButtonElement
}

function secretRows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll('.bz-sync-storage-secret-row')) as HTMLElement[]
}

function flush(n = 4): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, n))
}

describe('直连存储编辑弹窗：已保存密钥回填与遮掩', () => {
  it('新增 WebDAV：密码框为空、默认遮掩', () => {
    const m = new StorageEditModal(makeHost(), null, vi.fn(), 'webdav')
    const { container, close } = mount(m)
    const rows = secretRows(container)
    expect(rows).toHaveLength(1)
    const input = rows[0]!.querySelector('input') as HTMLInputElement
    expect(input.value).toBe('')
    expect(input.type).toBe('password')
    close()
  })

  it('编辑已有 WebDAV：回填已保存密码并默认遮掩，点「显示」看明文、再点恢复遮掩', () => {
    const m = new StorageEditModal(makeHost(), WEBDAV, vi.fn())
    const { container, close } = mount(m)
    const row = secretRows(container)[0]!
    const input = row.querySelector('input') as HTMLInputElement
    expect(input.value).toBe('saved-app-password')
    expect(input.type).toBe('password')

    const toggle = row.querySelector('button') as HTMLButtonElement
    expect(toggle.textContent).toContain(uiT('storage.space.show'))
    toggle.click()
    expect(input.type).toBe('text')
    expect(input.value).toBe('saved-app-password')
    expect(toggle.textContent).toContain(uiT('storage.space.hide'))
    toggle.click()
    expect(input.type).toBe('password')
    close()
  })

  it('编辑已有 S3：Secret Access Key 与 Session Token 回填并默认遮掩，两个眼睛各自独立切换', () => {
    const m = new StorageEditModal(makeHost(), S3CFG, vi.fn())
    const { container, close } = mount(m)
    const rows = secretRows(container)
    expect(rows).toHaveLength(2)
    const sk = rows[0]!.querySelector('input') as HTMLInputElement
    const st = rows[1]!.querySelector('input') as HTMLInputElement
    expect(sk.value).toBe('saved-secret-key')
    expect(st.value).toBe('saved-session-token')
    expect(sk.type).toBe('password')
    expect(st.type).toBe('password')

    ;(rows[0]!.querySelector('button') as HTMLButtonElement).click()
    expect(sk.type).toBe('text')
    expect(st.type).toBe('password')
    close()
  })

  it('编辑已有 S3 且未存过 Session Token：该框为空，Secret Access Key 仍回填', () => {
    const noToken = { ...S3CFG, sessionToken: undefined } as unknown as StorageConfig
    const m = new StorageEditModal(makeHost(), noToken, vi.fn(), 's3')
    const { container, close } = mount(m)
    const rows = secretRows(container)
    const sk = rows[0]!.querySelector('input') as HTMLInputElement
    const st = rows[1]!.querySelector('input') as HTMLInputElement
    expect(sk.value).toBe('saved-secret-key')
    expect(st.value).toBe('')
    expect(st.type).toBe('password')
    close()
  })

  it('编辑时不改直接「测试连接」与「保存」：携带原密码 / 原密钥', async () => {
    const host = makeHost()
    const onDone = vi.fn()
    const m = new StorageEditModal(host, WEBDAV, onDone)
    const { container, close } = mount(m)
    buttonByText(container, uiT('storage.test')).click()
    await flush(6)
    expect(host.testStorageConfig).toHaveBeenCalledTimes(1)
    expect((host.testStorageConfig as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ password: 'saved-app-password' })

    buttonByText(container, uiT('storage.save')).click()
    await flush(6)
    expect(host.saveStorage).toHaveBeenCalledTimes(1)
    expect((host.saveStorage as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ password: 'saved-app-password' })
    close()
  })

  it('编辑 S3 时直接保存：携带原 Secret Access Key 与 Session Token', async () => {
    const host = makeHost()
    const m = new StorageEditModal(host, S3CFG, vi.fn(), 's3')
    const { container, close } = mount(m)
    buttonByText(container, uiT('storage.save')).click()
    await flush(6)
    expect(host.saveStorage).toHaveBeenCalledTimes(1)
    expect((host.saveStorage as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ secretAccessKey: 'saved-secret-key', sessionToken: 'saved-session-token' })
    close()
  })

  it('Hub 弹窗的管理员令牌 / 设备令牌 / 恢复密钥也是密码框：默认遮掩，点「显示」看明文', () => {
    const m = new HubModal(makeHost(), vi.fn())
    const { container, close } = mount(m)
    const rows = secretRows(container)
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      const input = row.querySelector('input') as HTMLInputElement
      expect(input.type).toBe('password')
      const toggle = row.querySelector('button') as HTMLButtonElement
      expect(toggle.textContent).toContain(uiT('storage.space.show'))
      toggle.click()
      expect(input.type).toBe('text')
      expect(toggle.textContent).toContain(uiT('storage.space.hide'))
      toggle.click()
      expect(input.type).toBe('password')
    }
    close()
  })

  it('编辑时清空密码再保存：沿用已保存密码，不丢原密码', async () => {
    const host = makeHost()
    const m = new StorageEditModal(host, WEBDAV, vi.fn())
    const { container, close } = mount(m)
    const input = secretRows(container)[0]!.querySelector('input') as HTMLInputElement
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
    buttonByText(container, uiT('storage.save')).click()
    await flush(6)
    expect(host.saveStorage).toHaveBeenCalledTimes(1)
    expect((host.saveStorage as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ password: 'saved-app-password' })
    close()
  })
})
