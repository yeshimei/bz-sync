/** 把脱敏诊断输出写到数据根 diagnostics/ 下（md+json 同名），供 main 与测试共用。 */
import { utf8Encode } from '../core/bytes'
import { diagnosticsBaseName, type DiagnosticsOutput } from '../core/diagnostics'
import { diagnosticsDirOf } from './data-root'

import type { FilePort } from './file-port'

export interface WrittenDiagnostics {
  folder: string
  baseName: string
  markdownPath: string
  jsonPath: string
}

/** 脱敏说明：随导出文件落盘，提示拿到这份诊断的人里面已经剔除了什么 */
const REDACTION_NOTE = [
  '<!-- 诊断导出已脱敏：不含激活码、配对码、设备密钥与笔记正文；设备名/地址/错误仅保留白名单字段 -->',
  '- Privacy: redacted — no license key, pairing secret, device secret or note content',
  '',
].join('\n')

/**
 * 旧口径：写到指定插件目录的 diagnostics/ 下。保留原签名与返回结构，
 * 既有调用方与测试不动。
 */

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

export interface DiagnosticsWritten extends WrittenDiagnostics {
  markdownBytes: number
  jsonBytes: number
  bytes: number
}

/**
 * 新口径：写到数据根 `<root>/diagnostics/`，md 头部带脱敏说明，返回路径与字节数。
 * 诊断内容本身由 core/diagnostics 白名单脱敏，这里只负责落盘与统计。
 */
export async function writeDiagnosticsToDataRoot(
  port: FilePort,
  root: string,
  output: DiagnosticsOutput,
  ts: number,
): Promise<DiagnosticsWritten> {
  const folder = diagnosticsDirOf(root)
  const baseName = diagnosticsBaseName(ts)
  const markdownPath = `${folder}/${baseName}.md`
  const jsonPath = `${folder}/${baseName}.json`
  const markdown = `${REDACTION_NOTE}${output.markdown}`
  const markdownBytes = utf8Encode(markdown).length
  const jsonBytes = utf8Encode(output.json).length
  await port.mkdir(folder)
  await port.write(markdownPath, utf8Encode(markdown))
  await port.write(jsonPath, utf8Encode(output.json))
  return {
    folder,
    baseName,
    markdownPath,
    jsonPath,
    markdownBytes,
    jsonBytes,
    bytes: markdownBytes + jsonBytes,
  }
}

