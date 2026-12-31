// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  badge, chip, dot, iconEl, button, inkButton, iconButton, card, cardHeader, stack, stat, statGrid,
  clear, field, switchControl, row, settingRow, empty, skeleton, skeletonLines, errorBox, showToast, segmentedTabs,
} from '../src/ui/kit'

beforeAll(() => {
  Object.assign(globalThis, { createEl: (tag: string) => document.createElement(tag) })
  if (typeof HTMLElement !== 'undefined') {
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>
    proto.findAll = function (this: Element, sel: string) {
      return Array.from(this.querySelectorAll(sel))
    }
  }
})
afterAll(() => {
  delete (globalThis as Record<string, unknown>).createEl
})

describe('kit UI primitives used by sync modals and cards', () => {
  it('badges, chips, dots and buttons emit expected classes and callbacks', () => {
    expect(badge('ok', '已同步').textContent).toBe('已同步')
    expect(badge('warn', '警告', { cls: 'extra' }).classList.contains('extra')).toBe(true)
    expect(chip('WebDAV').classList.contains('bz-sync-chip')).toBe(true)
    expect(dot('ok')).toBeTruthy()
    expect(iconEl('check', 'ic')).toBeTruthy()
    const log: string[] = []
    const b = button('primary', { label: '保存', icon: 'check', onClick: () => log.push('p') })
    b.click()
    const ib = inkButton({ label: '立即同步', onClick: () => log.push('i') })
    ib.click()
    const ghost = iconButton('x', { label: '关闭', onClick: () => log.push('x') })
    expect(ghost.querySelector('.bzs-sr-only, .bz-sync-sr-only')?.textContent).toBe('关闭')
    ghost.click()
    expect(button('plain', { label: '禁', disabled: true }).disabled).toBe(true)
    expect(log).toEqual(['p', 'i', 'x'])
  })

  it('cards, stats, rows and states render and handle retry/clear/toast', () => {
    const c = card({ children: [cardHeader('标题', [button('plain', { label: '改' })]), stack([stat({ label: '用量', value: '8 MB', sub: '42 版本' }), stat({ label: '设备', value: '3' })], 'st'), statGrid([stat({ label: '备份', value: '3' })])] })
    expect(c.textContent).toContain('8 MB')
    expect(c.textContent).toContain('标题')
    expect(row({ title: '设备甲', meta: '在线', leading: dot('ok'), actions: [button('ghost', { label: '移除' })] }).textContent).toContain('在线')
    expect(settingRow({ title: '自动同步', desc: '变更即同步', control: switchControl({ checked: false, onChange: () => {} }) }).textContent).toContain('自动同步')
    expect(empty({ title: '无冲突', icon: 'check', actions: [button('plain', { label: '刷新' })] }).textContent).toContain('无冲突')
    expect(skeleton('sk').classList.contains('sk')).toBe(true)
    expect(skeletonLines(3).querySelectorAll('*').length).toBeGreaterThan(0)
    let retried = false
    const eb = errorBox({ message: '连接失败', retryLabel: '重试', onRetry: () => { retried = true } })
    ;(Array.from(eb.querySelectorAll('button')).find((x) => x.textContent === '重试') as HTMLButtonElement).click()
    expect(retried).toBe(true)
    const wrap = document.createElement('div')
    document.body.appendChild(wrap)
    clear(wrap)
    expect(wrap.childNodes.length).toBe(0)
    showToast(wrap, '已保存', 'check', 20)
    expect(wrap.textContent).toContain('已保存')
    wrap.remove()
  })

  it('field and switchControl and segmentedTabs fire change, enter, error and select callbacks', () => {
    const log: string[] = []
    const f = field({ label: '地址', value: 'https://a', mono: true, placeholder: 'https://', error: '初始错误', onChange: (v) => log.push('in:' + v), onEnter: () => log.push('enter') })
    const inp = f.root.querySelector('input') as HTMLInputElement
    inp.value = 'https://b'
    inp.dispatchEvent(new Event('input'))
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    f.setError('连接超时')
    expect(f.root.textContent).toContain('连接超时')
    f.setError(undefined)
    const f2 = field({ value: '', onChange: (v) => log.push('in2:' + v) })
    f2.setError('err')
    const sw = switchControl({ checked: true, onChange: (n) => log.push('sw:' + String(n)) })
    sw.click()
    const swDisabled = switchControl({ checked: false, disabled: true, onChange: () => log.push('never') })
    swDisabled.click()
    const tabs = segmentedTabs({ options: [{ id: 'lan', label: '局域网' }, { id: 'code', label: '配对码' }], active: 'lan', onChange: (id) => log.push('tab:' + id) })
    ;(tabs.querySelectorAll('button')[1] as HTMLButtonElement).click()
    expect(log).toEqual(['in:https://b', 'enter', 'sw:false', 'tab:code'])
  })
})
