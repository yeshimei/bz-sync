/** 把脱敏诊断输出写到插件目录的 diagnostics/ 下（md+json 同名），供 main 与测试共用。 */
import { utf8Encode } from '../core/bytes'
import { diagnosticsBaseName, type DiagnosticsOutput } from '../core/diagnostics'
import type { FilePort } from './file-port'

export interface WrittenDiagnostics {
  folder: string
  baseName: string
  markdownPath: string
  jsonPath: string
}

export async function writeDiagnosticsFiles(
  port: FilePort,
  pluginDir: string,
  output: DiagnosticsOutput,
  ts: number,
): Promise<WrittenDiagnostics> {
  const dir = pluginDir.replace(/\/+$/, '')
  const baseName = diagnosticsBaseName(ts)
  const folder = `${dir}/diagnostics`
  const markdownPath = `${folder}/${baseName}.md`
  const jsonPath = `${folder}/${baseName}.json`
  await port.write(markdownPath, utf8Encode(output.markdown))
  await port.write(jsonPath, utf8Encode(output.json))
  return { folder, baseName, markdownPath, jsonPath }
}
