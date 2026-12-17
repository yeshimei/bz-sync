/** 历史版本只读预览（纯函数）：文本最多 4KB 或 200 行，二进制只返回元数据。 */
export const VERSION_PREVIEW_MAX_BYTES = 4096
export const VERSION_PREVIEW_MAX_LINES = 200

export type VersionPreviewKind = 'text' | 'binary' | 'empty' | 'missing'
export type VersionPreviewReason = 'bytes' | 'lines' | 'bytes-and-lines'

export interface VersionPreview {
  kind: VersionPreviewKind
  text: string
  truncated: boolean
  reason?: VersionPreviewReason
  bytes: number
}

function isProbablyBinary(bytes: Uint8Array): boolean {
  const sample = Math.min(bytes.length, VERSION_PREVIEW_MAX_BYTES)
  let suspicious = 0
  for (let i = 0; i < sample; i += 1) {
    const b = bytes[i]!
    if (b === 0) return true
    if (b < 0x08 || (b > 0x0d && b < 0x20)) suspicious += 1
  }
  return sample > 0 && suspicious / sample > 0.1
}

function decodePrefix(bytes: Uint8Array, maxBytes: number): string {
  if (bytes.length <= maxBytes) return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  // 字节截断可能落在多字节 UTF-8 中间：最多回退 3 字节找到可解码边界
  for (let end = maxBytes; end >= Math.max(0, maxBytes - 3); end -= 1) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))
    } catch {
      /* 继续回退 */
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, maxBytes))
}

export function previewVersionContent(bytes: Uint8Array | null | undefined): VersionPreview {
  if (!bytes) return { kind: 'missing', text: '', truncated: false, bytes: 0 }
  if (bytes.length === 0) return { kind: 'empty', text: '', truncated: false, bytes: 0 }
  if (isProbablyBinary(bytes)) return { kind: 'binary', text: '', truncated: false, bytes: bytes.length }
  const bytesTruncated = bytes.length > VERSION_PREVIEW_MAX_BYTES
  const decoded = decodePrefix(bytes, VERSION_PREVIEW_MAX_BYTES).replace(/\r\n?/g, '\n')
  const rawLines = decoded.split('\n')
  const effectiveLines = rawLines.length > 1 && rawLines[rawLines.length - 1] === '' ? rawLines.length - 1 : rawLines.length
  const linesTruncated = effectiveLines > VERSION_PREVIEW_MAX_LINES
  const text = linesTruncated ? rawLines.slice(0, VERSION_PREVIEW_MAX_LINES).join('\n') : decoded
  return {
    kind: 'text',
    text,
    truncated: bytesTruncated || linesTruncated,
    ...(bytesTruncated || linesTruncated
      ? { reason: bytesTruncated && linesTruncated ? 'bytes-and-lines' : bytesTruncated ? 'bytes' : 'lines' }
      : {}),
    bytes: bytes.length,
  }
}
