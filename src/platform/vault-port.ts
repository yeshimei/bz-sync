/** Obsidian 适配层：桌面与手机都走 vault.adapter，服务端与引擎共用。 */
import type { App } from 'obsidian'

import { backupFilePathFor } from './atomic-file'
import type { FileEntry, FilePort } from './file-port'

const SKIP_FOLDERS = new Set(['.trash', '.git', '.stfolder', '.stversions', '.bz-sync-trash', 'node_modules'])

export class VaultPort implements FilePort {
  private app: App

  constructor(app: App) {
    this.app = app
  }

  async list(): Promise<FileEntry[]> {
    const out: FileEntry[] = []
    const configDir = this.app.vault.configDir
    const configName = configDir.slice(configDir.lastIndexOf('/') + 1)
    const walk = async (dir: string): Promise<void> => {
      let listing: { files: string[]; folders: string[] }
      try {
        listing = await this.app.vault.adapter.list(dir)
      } catch {
        return
      }
      for (const file of listing.files) {
        try {
          const st = await this.app.vault.adapter.stat(file)
          if (!st || st.type !== 'file') continue
          out.push({ path: file, size: st.size ?? 0, mtime: st.mtime ?? 0 })
        } catch {
          /* 文件在遍历中被删掉 */
        }
      }
      for (const folder of listing.folders) {
        const name = folder.slice(folder.lastIndexOf('/') + 1)
        if (name === configName || SKIP_FOLDERS.has(name)) continue
        await walk(folder)
      }
    }
    await walk('')
    return out
  }

  /** 插件目录自己的清单：不跳过点目录，否则 blobs / undo / trash 都会看不见 */
  async listDir(dir: string): Promise<FileEntry[]> {
    const out: FileEntry[] = []
    const walk = async (current: string): Promise<void> => {
      let listing: { files: string[]; folders: string[] }
      try {
        listing = await this.app.vault.adapter.list(current)
      } catch {
        return
      }
      for (const file of listing.files) {
        try {
          const st = await this.app.vault.adapter.stat(file)
          if (!st || st.type !== 'file') continue
          out.push({ path: file, size: st.size ?? 0, mtime: st.mtime ?? 0 })
        } catch {
          /* 文件在遍历中被删掉 */
        }
      }
      for (const folder of listing.folders) await walk(folder)
    }
    await walk(dir)
    return out
  }

  async read(path: string): Promise<Uint8Array> {
    const buffer = await this.app.vault.adapter.readBinary(path)
    return new Uint8Array(buffer)
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const idx = path.lastIndexOf('/')
    if (idx > 0) {
      try {
        await this.app.vault.adapter.mkdir(path.slice(0, idx))
      } catch {
        /* 目录已存在 */
      }
    }
    const buffer = new ArrayBuffer(data.length)
    new Uint8Array(buffer).set(data)
    await this.app.vault.adapter.writeBinary(path, buffer)
  }

  async remove(path: string): Promise<void> {
    if (await this.exists(path)) await this.app.vault.adapter.remove(path)
  }

  async exists(path: string): Promise<boolean> {
    return this.app.vault.adapter.exists(path)
  }

  async mkdir(path: string): Promise<void> {
    if (!path) return
    try {
      await this.app.vault.adapter.mkdir(path)
    } catch {
      /* 已存在 */
    }
  }

  async stat(path: string): Promise<{ size: number; mtime: number } | null> {
    try {
      const st = await this.app.vault.adapter.stat(path)
      if (!st || st.type !== 'file') return null
      return { size: st.size ?? 0, mtime: st.mtime ?? 0 }
    } catch {
      return null
    }
  }

  async rename(from: string, to: string): Promise<void> {
    const adapter = this.app.vault.adapter
    try {
      // 先直接 rename 交给适配器/系统（支持的平台可一步原子覆盖），绝不预先 remove 目标
      await adapter.rename(from, to)
      return
    } catch (directError) {
      if (!(await adapter.exists(to))) throw directError
      const backup = backupFilePathFor(to)
      let backupReady = false
      try {
        await adapter.rename(to, backup)
        backupReady = true
      } catch {
        if ((await adapter.exists(backup)) && !(await adapter.exists(to))) backupReady = true
        else throw directError
      }
      if (!backupReady) throw directError
      try {
        await adapter.rename(from, to)
      } catch (moveError) {
        try {
          if (!(await adapter.exists(to)) && (await adapter.exists(backup))) await adapter.rename(backup, to)
        } catch {
          /* 还原也失败：保留 backup 和 from(temp) 至少一份，绝不删 */
        }
        throw moveError
      }
      try {
        await adapter.remove(backup)
      } catch {
        /* 孤儿备份交给扫描恢复清理 */
      }
    }
  }
}
