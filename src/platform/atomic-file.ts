/** 原子写文件：同目录临时文件（点开头 + .bz-sync-tmp，扫描/同步会忽略）写完后 rename 到目标。 */
import { parentDir, type FilePort } from './file-port'

export function tempFilePathFor(path: string, token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`): string {
  const slash = path.lastIndexOf('/')
  const dir = slash >= 0 ? path.slice(0, slash) : ''
  const base = slash >= 0 ? path.slice(slash + 1) : path
  const tempName = `.${base}.${token}.bz-sync-tmp`
  return dir ? `${dir}/${tempName}` : tempName
}

export async function atomicWriteFile(
  port: FilePort,
  path: string,
  bytes: Uint8Array,
  token?: string,
): Promise<void> {
  const temp = tempFilePathFor(path, token)
  const dir = parentDir(temp)
  try {
    if (dir) await port.mkdir(dir)
    await port.write(temp, bytes)
    await port.rename(temp, path)
  } catch (error) {
    try {
      await port.remove(temp)
    } catch {
      /* 临时文件可能还没写出 */
    }
    throw error
  }
}
