/** 字节 / 文本 / base64 的跨端小工具（不依赖 Buffer，手机与桌面同一套）。 */

export function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

export function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Uint8Array → 标准 base64（无换行） */
export function toBase64(bytes: Uint8Array): string {
  let out = ''
  const len = bytes.length
  let i = 0
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!
  }
  if (i < len) {
    const b1 = bytes[i]!
    const b2 = i + 1 < len ? bytes[i + 1]! : 0
    const n = (b1 << 16) | (b2 << 8)
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!
    out += i + 1 < len ? B64[(n >> 6) & 63]! : '='
    out += '='
  }
  return out
}

const B64_LOOKUP = (() => {
  const map = new Int16Array(128).fill(-1)
  for (let i = 0; i < B64.length; i += 1) map[B64.charCodeAt(i)] = i
  return map
})()

/** 标准 base64 → Uint8Array；容忍换行与缺失填充 */
export function fromBase64(text: string): Uint8Array {
  let clean = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i)
    if (ch === 61) break
    if (ch === 10 || ch === 13 || ch === 32 || ch === 9) continue
    if (ch < 128 && B64_LOOKUP[ch]! >= 0) clean += text[i]
  }
  const len = clean.length
  const out = new Uint8Array(Math.floor((len * 3) / 4))
  let o = 0
  for (let i = 0; i < len; i += 4) {
    const n0 = B64_LOOKUP[clean.charCodeAt(i)]!
    const n1 = i + 1 < len ? B64_LOOKUP[clean.charCodeAt(i + 1)]! : 0
    const n2 = i + 2 < len ? B64_LOOKUP[clean.charCodeAt(i + 2)]! : 0
    const n3 = i + 3 < len ? B64_LOOKUP[clean.charCodeAt(i + 3)]! : 0
    out[o] = (n0 << 2) | (n1 >> 4)
    o += 1
    if (o < out.length) {
      out[o] = ((n1 & 15) << 4) | (n2 >> 2)
      o += 1
    }
    if (o < out.length) {
      out[o] = ((n2 & 3) << 6) | n3
      o += 1
    }
  }
  return out.subarray(0, o)
}

/** 两个字节数组是否相等（哈希校验用） */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

/** 拼接多个字节数组 */
export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}
