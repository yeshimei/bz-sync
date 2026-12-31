import { describe, expect, it } from 'vitest'

import { writeDiagnosticsFiles, writeDiagnosticsToDataRoot } from '../src/platform/diagnostics-export'

import { MemoryPort } from './helpers/memory-port'

describe('writeDiagnosticsFiles', () => {
  it('在插件目录的 diagnostics/ 下写同名 md 与 json，返回路径供提示', async () => {
    const port = new MemoryPort()
    const ts = new Date(2026, 11, 17, 12, 30, 5, 42).getTime()
    const written = await writeDiagnosticsFiles(
      port,
      '.obsidian/plugins/bz-sync/',
      { markdown: '# 诊断\n', json: '{"ok":true}\n' },
      ts,
    )
    const folder = '.obsidian/plugins/bz-sync/diagnostics'
    const baseName = 'bz-sync-diagnostics-20261217-123005-042'
    expect(written).toEqual({
      folder,
      baseName,
      markdownPath: `${folder}/${baseName}.md`,
      jsonPath: `${folder}/${baseName}.json`,
    })
    expect(port.text(written.markdownPath)).toBe('# 诊断\n')
    expect(port.text(written.jsonPath)).toBe('{"ok":true}\n')
  })
})

describe('writeDiagnosticsToDataRoot', () => {
  it('写到数据根 diagnostics/，md 带脱敏说明，返回路径与字节数', async () => {
    const port = new MemoryPort()
    const ts = new Date(2026, 11, 17, 12, 30, 5, 42).getTime()
    const written = await writeDiagnosticsToDataRoot(
      port,
      'bz-sync',
      { markdown: '# 诊断\n', json: '{"ok":true}\n' },
      ts,
    )
    const folder = 'bz-sync/diagnostics'
    const baseName = 'bz-sync-diagnostics-20261217-123005-042'
    expect(written.folder).toBe(folder)
    expect(written.markdownPath).toBe(`${folder}/${baseName}.md`)
    expect(written.jsonPath).toBe(`${folder}/${baseName}.json`)
    expect(written.markdownBytes).toBeGreaterThan(0)
    expect(written.jsonBytes).toBeGreaterThan(0)
    expect(written.bytes).toBe(written.markdownBytes + written.jsonBytes)

    const markdown = port.text(written.markdownPath)
    expect(markdown).toContain('脱敏')
    expect(markdown).toContain('# 诊断')
    expect(port.text(written.jsonPath)).toBe('{"ok":true}\n')
  })
})

