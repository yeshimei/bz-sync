import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 复现（合并后真机抓出）：UI v2 分支重写 styles.css 时移除了主仓 --bzs-* 令牌块，
 * 而主仓统一三件套（SheetModal 的 ann/chgn/sup 卡片）挂在 .bz-sync-modal-layer 下、
 * 依赖 --bzs-surface-2 / --bzs-text-1 等令牌上色。缺令牌时 background: var(--bzs-surface-2)
 * 计算为透明，弹窗内容直接叠在底层页面上。这里断言弹窗层令牌完整且覆盖三件套全部引用。
 */

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')

function blocksOf(source: string): Array<{ selector: string; body: string }> {
  const out: Array<{ selector: string; body: string }> = []
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(source))) {
    out.push({ selector: m[1]!.replace(/\/\*[\s\S]*?\*\//g, '').trim().replace(/\s+/g, ' '), body: m[2]! })
  }
  return out
}

function tokensInBody(body: string): Map<string, string> {
  const map = new Map<string, string>()
  const re = /(--bzs-[a-z0-9-]+)\s*:\s*([^;]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(body))) map.set(m[1]!, m[2]!.trim())
  return map
}

describe('SheetModal --bzs-* token scope on merged modal layer', () => {
  const blocks = blocksOf(css)

  function modalLayerTokens(theme: 'light' | 'dark'): Map<string, string> {
    const merged = new Map<string, string>()
    for (const b of blocks) {
      const sels = b.selector.split(',').map(s => s.trim())
      const exact = `.theme-${theme} .bz-sync-modal-layer`
      if (sels.some(s => s === exact || s.endsWith(' ' + exact))) {
        for (const [k, v] of tokensInBody(b.body)) merged.set(k, v)
      }
    }
    return merged
  }

  it('defines concrete light and dark --bzs-* tokens on .bz-sync-modal-layer', () => {
    const light = modalLayerTokens('light')
    const dark = modalLayerTokens('dark')
    for (const t of ['--bzs-surface-2', '--bzs-surface-1', '--bzs-text-1', '--bzs-text-2', '--bzs-border', '--bzs-accent']) {
      expect(light.get(t), `light ${t}`).toBeTruthy()
      expect(dark.get(t), `dark ${t}`).toBeTruthy()
      expect(light.get(t)!.startsWith('var('), `light ${t} concrete`).toBe(false)
      expect(dark.get(t)!.startsWith('var('), `dark ${t} concrete`).toBe(false)
    }
  })

  it('covers every --bzs-* token referenced by the three-piece modal styles', () => {
    const light = modalLayerTokens('light')
    const referenced = new Set<string>()
    for (const b of blocks) {
      if (/bz-sync-(ann|chgn|sup)-/.test(b.selector)) {
        for (const m of b.body.matchAll(/var\((--bzs-[a-z0-9-]+)\)/g)) referenced.add(m[1]!)
      }
    }
    expect(referenced.size).toBeGreaterThan(5)
    for (const token of referenced) {
      expect(light.has(token), `token ${token} defined on modal layer`).toBe(true)
    }
  })
})
