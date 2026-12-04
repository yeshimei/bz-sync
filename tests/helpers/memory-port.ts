/** 测试用内存文件系统：行为与 Obsidian 适配层一致（含目录自动创建）。 */
import type { FileEntry, FilePort } from '../../src/platform/file-port'

export class MemoryPort implements FilePort {
  files = new Map<string, { data: Uint8Array; mtime: number }>()
  private clock = 1_700_000_000_000

  constructor(seed: Record<string, string> = {}) {
    for (const [path, text] of Object.entries(seed)) this.set(path, new TextEncoder().encode(text))
  }

  set(path: string, data: Uint8Array): void {
    this.clock += 1000
    this.files.set(path, { data, mtime: this.clock })
  }

  text(path: string): string {
    const entry = this.files.get(path)
    if (!entry) throw new Error(`missing ${path}`)
    return new TextDecoder().decode(entry.data)
  }

  async list(): Promise<FileEntry[]> {
    return [...this.files.entries()].map(([path, entry]) => ({
      path,
      size: entry.data.length,
      mtime: entry.mtime,
    }))
  }

  async listDir(dir: string): Promise<FileEntry[]> {
    const base = dir.replace(/\/+$/, '')
    return (await this.list()).filter((entry) => entry.path.startsWith(base + '/'))
  }

  async read(path: string): Promise<Uint8Array> {
    const entry = this.files.get(path)
    if (!entry) throw new Error(`missing ${path}`)
    return entry.data.slice()
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    this.set(path, data.slice())
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path)
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path)
  }

  async mkdir(): Promise<void> {
    /* 内存实现无需建目录 */
  }

  async stat(path: string): Promise<{ size: number; mtime: number } | null> {
    const entry = this.files.get(path)
    return entry ? { size: entry.data.length, mtime: entry.mtime } : null
  }

  async rename(from: string, to: string): Promise<void> {
    const entry = this.files.get(from)
    if (!entry) throw new Error(`missing ${from}`)
    this.files.delete(from)
    this.files.set(to, entry)
  }
}
