import { describe, expect, it } from 'vitest'

import { writeDiagnosticsFiles } from '../src/platform/diagnostics-export'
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
