/** 文本行切分与还原：合并只认行，EOL 单独记住，写完按原样还回去。 */

export interface LineDoc {
  lines: string[]
  eol: '\n' | '\r\n'
  trailingNewline: boolean
}

export function splitLines(text: string): LineDoc {
  const eol: '\n' | '\r\n' = text.includes('\r\n') ? '\r\n' : '\n'
  const normalized = eol === '\r\n' ? text.replace(/\r\n/g, '\n') : text
  const trailingNewline = normalized.endsWith('\n')
  const body = trailingNewline ? normalized.slice(0, -1) : normalized
  const lines = body === '' ? (trailingNewline ? [''] : []) : body.split('\n')
  // 空文件 = 零行；只有一个换行的文件 = 一行空串，两者在合并里语义不同
  if (body === '' && !trailingNewline) return { lines: [], eol, trailingNewline }
  return { lines, eol, trailingNewline }
}

export function joinLines(lines: string[], eol: '\n' | '\r\n', trailingNewline: boolean): string {
  const body = lines.join(eol)
  if (!trailingNewline) return body
  return body + eol
}

/** 粗略判断是否文本文件（合并只对文本做） */
const TEXT_EXT = new Set([
  'md',
  'markdown',
  'txt',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'canvas',
  'yaml',
  'yml',
  'js',
  'ts',
  'css',
  'html',
  'xml',
  'svg',
  'tex',
  'org',
])

export function isTextPath(path: string): boolean {
  const idx = path.lastIndexOf('.')
  if (idx < 0) return false
  return TEXT_EXT.has(path.slice(idx + 1).toLowerCase())
}

/** 行级统计：新增 / 删除行数（给冲突第一屏用） */
export function lineDelta(base: string[], next: string[]): { added: number; removed: number } {
  let prefix = 0
  while (prefix < base.length && prefix < next.length && base[prefix] === next[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < base.length - prefix &&
    suffix < next.length - prefix &&
    base[base.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1
  }
  return {
    added: Math.max(0, next.length - prefix - suffix),
    removed: Math.max(0, base.length - prefix - suffix),
  }
}
