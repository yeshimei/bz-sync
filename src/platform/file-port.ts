/** 文件访问抽象：桌面、手机、测试共用同一套语义。路径一律是库相对路径。 */

export interface FileEntry {
  path: string
  size: number
  mtime: number
}

export interface FilePort {
  list(): Promise<FileEntry[]>
  /** 列出某个目录下的所有文件（含以点开头的目录）；插件自己的存储要用它 */
  listDir?(path: string): Promise<FileEntry[]>
  read(path: string): Promise<Uint8Array>
  write(path: string, data: Uint8Array): Promise<void>
  remove(path: string): Promise<void>
  exists(path: string): Promise<boolean>
  mkdir(path: string): Promise<void>
  stat(path: string): Promise<{ size: number; mtime: number } | null>
  rename(from: string, to: string): Promise<void>
}

/** 路径的父目录（'' 表示库根） */
export function parentDir(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx <= 0 ? '' : path.slice(0, idx)
}
