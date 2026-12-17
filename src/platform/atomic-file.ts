/** 原子写文件：同目录临时文件（点开头 + .bz-sync-tmp，扫描/同步会忽略）写完后安全替换目标。 */
import { parentDir, type FileEntry, type FilePort } from './file-port'

export function tempFilePathFor(path: string, token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`): string {
  const slash = path.lastIndexOf('/')
  const dir = slash >= 0 ? path.slice(0, slash) : ''
  const base = slash >= 0 ? path.slice(slash + 1) : path
  const tempName = `.${base}.${token}.bz-sync-tmp`
  return dir ? `${dir}/${tempName}` : tempName
}

/** 替换目标前的同目录备份名（点开头 + .bz-sync-bak，被扫描/同步忽略）。 */
export function backupFilePathFor(path: string, token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`): string {
  const slash = path.lastIndexOf('/')
  const dir = slash >= 0 ? path.slice(0, slash) : ''
  const base = slash >= 0 ? path.slice(slash + 1) : path
  const backupName = `.${base}.${token}.bz-sync-bak`
  return dir ? `${dir}/${backupName}` : backupName
}

/** 在飞原子写目标：同一目标上的 temp/backup 不得被并发恢复/清理误删。 */
const activeTargets = new WeakMap<FilePort, Map<string, number>>()

function beginActiveWrite(port: FilePort, target: string): void {
  let counts = activeTargets.get(port)
  if (!counts) {
    counts = new Map()
    activeTargets.set(port, counts)
  }
  counts.set(target, (counts.get(target) ?? 0) + 1)
}

function endActiveWrite(port: FilePort, target: string): void {
  const counts = activeTargets.get(port)
  if (!counts) return
  const next = (counts.get(target) ?? 0) - 1
  if (next > 0) counts.set(target, next)
  else counts.delete(target)
}

async function existsQuietly(port: FilePort, path: string): Promise<boolean> {
  try {
    return await port.exists(path)
  } catch {
    return false
  }
}

/** 安全替换：先直接 rename（支持原子覆盖的平台一步完成）；目标存在且覆盖失败时走 target→backup→temp→target，失败还原备份。 */
async function replaceSafely(port: FilePort, temp: string, target: string, token?: string): Promise<void> {
  try {
    await port.rename(temp, target)
    return
  } catch (directError) {
    if (!(await existsQuietly(port, target))) throw directError
    const backup = backupFilePathFor(target, token)
    let backupReady = false
    try {
      await port.rename(target, backup)
      backupReady = true
    } catch {
      if ((await existsQuietly(port, backup)) && !(await existsQuietly(port, target))) backupReady = true
      else throw directError
    }
    if (!backupReady) throw directError
    try {
      await port.rename(temp, target)
    } catch (moveError) {
      try {
        if (!(await existsQuietly(port, target)) && (await existsQuietly(port, backup))) {
          await port.rename(backup, target)
        }
      } catch {
        /* 还原也失败：保留 backup / temp 至少一份，不删除任何一边 */
      }
      throw moveError
    }
    try {
      await port.remove(backup)
    } catch {
      /* 孤儿备份留给下次扫描恢复清理 */
    }
  }
}

export async function atomicWriteFile(
  port: FilePort,
  path: string,
  bytes: Uint8Array,
  token?: string,
): Promise<void> {
  const temp = tempFilePathFor(path, token)
  const dir = parentDir(temp)
  beginActiveWrite(port, path)
  try {
    if (dir) await port.mkdir(dir)
    await port.write(temp, bytes)
    await replaceSafely(port, temp, path, token)
  } catch (error) {
    try {
      // 只在目标仍存在时清 temp；目标缺失说明可能处在替换中/崩溃窗口，必须保留 temp 或备份
      if (await existsQuietly(port, path)) await port.remove(temp)
    } catch {
      /* 临时文件可能还没写出或已被移走 */
    }
    throw error
  } finally {
    endActiveWrite(port, path)
  }
}

function targetPathFromArtifact(artifactPath: string, suffix: string): string | null {
  const slash = artifactPath.lastIndexOf('/')
  const dir = slash >= 0 ? artifactPath.slice(0, slash) : ''
  const name = slash >= 0 ? artifactPath.slice(slash + 1) : artifactPath
  if (!name.startsWith('.') || !name.endsWith(suffix)) return null
  const core = name.slice(1, -suffix.length)
  const dot = core.lastIndexOf('.')
  if (dot <= 0) return null
  const base = core.slice(0, dot)
  if (!base) return null
  return dir ? `${dir}/${base}` : base
}

/** 启动/扫描前恢复：遗留备份在目标缺失时还原为 target（保住旧文件，防被扫描记删除）；目标已存在的孤儿备份/临时文件清理。 */
export async function recoverAtomicBackups(port: FilePort): Promise<void> {
  let entries: FileEntry[]
  try {
    entries = await port.list()
  } catch {
    return
  }
  const counts = activeTargets.get(port)
  const isActive = (target: string): boolean => (counts?.get(target) ?? 0) > 0
  for (const entry of entries) {
    const target = targetPathFromArtifact(entry.path, '.bz-sync-bak')
    if (!target || isActive(target)) continue
    try {
      if (!(await port.exists(entry.path))) continue
      if (!(await port.exists(target))) await port.rename(entry.path, target)
      else await port.remove(entry.path)
    } catch {
      /* 恢复失败保留备份，下次扫描再试 */
    }
  }
  for (const entry of entries) {
    const target = targetPathFromArtifact(entry.path, '.bz-sync-tmp')
    if (!target || isActive(target)) continue
    try {
      if ((await port.exists(entry.path)) && (await port.exists(target))) await port.remove(entry.path)
    } catch {
      /* 忽略清理失败 */
    }
  }
}
