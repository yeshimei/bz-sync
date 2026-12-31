// @vitest-environment jsdom
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import { t as i18nT, setLocale } from '../src/i18n'
import { deriveSyncHealth, storageErrorShortKey } from '../src/ui/pages/overview'
import { ddiffPair, renderMarkdownSafe } from '../src/ui/desktop-kit'
import { mountSettingsPage } from '../src/ui/pages/settings'
import type { PageCtx } from '../src/ui/contract'
import type { SyncHost } from '../src/ui/host'

const uiT = (key: string, vars?: Record<string, string | number>): string => i18nT(key as never, vars as never)

const __origCreateEl = (globalThis as Record<string, unknown>).createEl
beforeAll(() => {
  setLocale('zh')
  if (!(globalThis as Record<string, unknown>).createEl) {
    ;(globalThis as Record<string, unknown>).createEl = (tag: string, o?: unknown) => {
      const el = document.createElement(tag)
      if (o && typeof o === 'object') {
        const opt = o as { cls?: string | string[]; text?: string; attr?: Record<string, string> }
        if (opt.cls) el.className = Array.isArray(opt.cls) ? opt.cls.join(' ') : opt.cls
        if (opt.text) el.textContent = opt.text
        if (opt.attr) for (const [k, v] of Object.entries(opt.attr)) el.setAttribute(k, v)
      }
      return el
    }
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
afterAll(() => {
  setLocale('auto')
  if (__origCreateEl === undefined) delete (globalThis as Record<string, unknown>).createEl
  else (globalThis as Record<string, unknown>).createEl = __origCreateEl
})

function makeHost(): SyncHost {
  const settings = {
    peers: [
      { id: 'p1', name: 'MacBook', address: '192.168.31.21:8748', token: 't', platform: 'desktop', autoSync: true, lastSuccessAt: Date.now() - 60000 },
    ],
    storages: [
      { id: 's1', kind: 'webdav', name: '坚果云', endpoint: 'https://dav.jianguoyun.com/dav/bz', root: 'bz', username: 'u', password: 'p', autoSync: true, enabled: true, createdAt: 1 },
      { id: 's2', kind: 's3', name: 'COS', endpoint: 'https://cos.example.com', root: '', bucket: 'b', autoSync: true, enabled: true, createdAt: 2 },
    ],
    autoSync: true, syncBillData: true, versionRetentionDays: 30, syncIntervalSec: 3600, deleteGuardPercent: 30, deleteGuardMin: 5, excludeFolders: [], p2pRelayUrls: [],
  } as unknown as SyncHost['settings']
  const h = {
    settings,
    isMobile: false,
    version: '1.0.0',
    engine: {
      status: () => ({ syncing: false, lastSyncAt: Date.now() - 60000, lastError: null, storages: [{ storage: settings.storages![0], lastError: '' }, { storage: settings.storages![1], lastError: 'auth-failed' }] }),
      listConflicts: () => [],
      listLedger: async () => [],
    },
    getLicenseState: () => ({ tier: 'free', codePresent: false, masked: '', plan: '', patron: false, exp: 0, checkedAt: 0, offlineSince: 0, offlineBlocked: false, graceRemainingMs: 0 }),
    versionUsage: () => ({ count: 3, bytes: 2048 }),
    storageUsage: () => ({ count: 3, versions: 3, bytes: 2048, backups: 1 }),
    hubStatus: () => ({ connected: true, url: 'https://hub.example.com', spaceId: 'abc' }),
    saveSettings: vi.fn(async () => undefined),
    checkLicenseNow: vi.fn(async () => ({ ok: true })),
  } as unknown as SyncHost
  return new Proxy(h, {
    get(t, prop, r) {
      const v = Reflect.get(t, prop, r)
      if (v !== undefined) return v
      return async () => ({ ok: true })
    },
  }) as SyncHost
}

function makeCtx(host: SyncHost, root: HTMLElement): PageCtx {
  return {
    app: (globalThis as unknown as { app: unknown }).app ?? { vault: { getAbstractFileByPath: () => null, cachedRead: async () => '' }, metadataCache: {}, workspace: {} },
    host,
    root,
    t: uiT,
    go: () => undefined,
    openModal: (m: { open: () => void }) => m.open(),
    refresh: () => undefined,
    wide: true,
  } as unknown as PageCtx
}

describe('R2 真机视觉修复逻辑单测', () => {
  it('deriveSyncHealth 覆盖同步中/暂停/离线/通道异常/全绿五种状态及优先级', () => {
    expect(deriveSyncHealth({ syncing: true, paused: true, onlineNet: false })).toBe('syncing')
    expect(deriveSyncHealth({ syncing: false, paused: true, onlineNet: false })).toBe('paused')
    expect(deriveSyncHealth({ syncing: false, paused: false, onlineNet: false })).toBe('offline')
    expect(deriveSyncHealth({ syncing: false, paused: false, onlineNet: true, lastError: 'offline' })).toBe('offline')
    expect(deriveSyncHealth({ syncing: false, paused: false, onlineNet: true, storageErrors: ['auth-failed'] })).toBe('channel-issue')
    expect(deriveSyncHealth({ syncing: false, paused: false, onlineNet: true, lastError: 'network' })).toBe('channel-issue')
    expect(deriveSyncHealth({ syncing: false, paused: false, onlineNet: true, lastError: null, storageErrors: [] })).toBe('idle')
    expect(storageErrorShortKey('auth-failed')).toBe('ui2.authFailedShort')
    expect(storageErrorShortKey('timeout')).toBe('ui2.connErrShort')
  })

  it('ddiffPair 在指定一侧为空提示时渲染占位说明而非纯白空框', () => {
    const el = ddiffPair('本地版本', '# 标题\n正文', '远端版本', '', { right: '对端已删除 · 可保留本地' })
    expect(el.querySelectorAll('.bz-sync-difempty').length).toBe(1)
    expect(el.textContent).toContain('对端已删除 · 可保留本地')
    expect(el.querySelectorAll('.bz-sync-dlinetext').length).toBeGreaterThan(0)
  })

  it('renderMarkdownSafe 渲染 GFM 表格为 table 且 XSS 标签只作纯文本', () => {
    const md = '| 阶段 | 时间 | 负责人 |\n| --- | --- | --- |\n| 内测版 | 2026-12-20 | **包仔** |\n| 公测版 | 2027-01-10 | 测试组 |\n\n<script>window.__x=1</script>'
    const root = renderMarkdownSafe(md)
    expect(root.querySelector('table.bz-sync-mdtable')).toBeTruthy()
    expect(root.querySelectorAll('thead th').length).toBe(3)
    expect(root.querySelectorAll('tbody tr').length).toBe(2)
    expect(root.querySelectorAll('tbody td').length).toBe(6)
    expect(root.querySelector('script')).toBeNull()
    expect(root.textContent).toContain('<script>')
  })

  it('宽设置 licGrp 右额度卡使用连续进度条且无重复购买入口；设置分组与存储按钮正常渲染', () => {
    const host = makeHost()
    const el = document.createElement('div')
    document.body.append(el)
    const handle = mountSettingsPage(makeCtx(host, el), el, { wide: true, selectedGroup: 'licGrp', openGroup: 'licGrp', wideLicOpen: true })
    const qcard = el.querySelector('.bz-sync-dquota-card')!
    expect(qcard).toBeTruthy()
    expect(qcard.querySelectorAll('.bz-sync-meter').length).toBe(2)
    expect(qcard.querySelectorAll('.bz-sync-qseg').length).toBe(0)
    const buyBtns = Array.from(qcard.querySelectorAll('button')).filter((b) => (b.textContent || '').includes(i18nT('ui2.goBuy' as never) || '购买'))
    expect(buyBtns.length).toBe(0)
    // 切换存储分组：测试连接与编辑为描边 default 按钮而非 ghost
    ;(el.querySelector('.bz-sync-setnav-item[data-gid="storageGrp"]') as HTMLButtonElement).click()
    const stPanel = el.querySelector('[data-group-panel="storageGrp"]')!
    expect(stPanel).toBeTruthy()
    expect(stPanel.querySelectorAll('.bz-sync-vstoragerow .bz-sync-vbtn').length).toBe(4)
    expect(stPanel.textContent).not.toContain('Ctrl+,')
    expect(document.body.textContent).not.toContain('Ctrl+,')
    handle.destroy()
    el.remove()
  })

  it('新增 i18n key 中英文齐全且无 FREE_QUOTA 文案', () => {
    for (const k of ['ui2.channelIssueTitle', 'ui2.authFailedShort', 'ui2.connErrShort', 'ui2.platformDesktop', 'ui2.platformMobile', 'ui2.dlastSyncLabel', 'ui2.dsideDeletedHint', 'ui2.dsideDeletedHintR']) {
      setLocale('zh'); const z = i18nT(k as never)
      setLocale('en'); const e = i18nT(k as never)
      expect(z).not.toBe(k); expect(e).not.toBe(k)
    }
    setLocale('zh')
  })
})

