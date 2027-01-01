import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')

function ruleBody(selectorNeedle: string): string {
  const idx = css.indexOf(selectorNeedle)
  if (idx < 0) return ''
  const open = css.indexOf('{', idx)
  const close = css.indexOf('}', open)
  return open >= 0 && close > open ? css.slice(open + 1, close) : ''
}

describe('settings and segmented-control button consistency', () => {
  it('resets host button chrome on dseg buttons with shell-scoped selectors', () => {
    const body = ruleBody(':is(.bz-sync-shell, .bz-sync-modal-layer, .bz-sync-modal-container) button.bz-sync-dseg-btn {')
    expect(body).toContain('background-color: transparent')
    expect(body).toContain('border: 0')
    expect(body).toContain('box-shadow: none')
  })

  it('aligns license-group legacy buttons inside settings with vbtn-sm dimensions', () => {
    const body = ruleBody('.bz-sync-dsetwrap .bz-sync-rlic button.bz-sync-btn.sm {')
    expect(body).toContain('height: 36px')
    expect(body).toContain('min-height: 36px')
    expect(body).toContain('font-size: 12px')
    expect(body).toContain('border-radius: 7px')
  })
})
