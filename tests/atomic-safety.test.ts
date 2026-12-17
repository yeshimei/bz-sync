import { describe, expect, it } from 'vitest'

import { shouldIgnore } from '../src/core/path'
import {
  atomicWriteFile,
  backupFilePathFor,
  recoverAtomicBackups,
  tempFilePathFor,
} from '../src/platform/atomic-file'
import { VaultPort } from '../src/platform/vault-port'
import { MemoryPort } from './helpers/memory-port'

const enc = (text: string) => new TextEncoder().encode(text)
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

class TargetExistsPort extends MemoryPort {
  events: string[] = []

  override async rename(from: string, to: string): Promise<void> {
    this.events.push(`rename:${from}->${to}`)
    if (this.files.has(to)) throw new Error('target-exists')
    await super.rename(from, to)
  }

  override async remove(path: string): Promise<void> {
    this.events.push(`remove:${path}`)
    await super.remove(path)
  }
}

class OldRemoveThenFailPort extends MemoryPort {
  failed = false

  override async rename(from: string, to: string): Promise<void> {
    if (!this.failed && to === 'notes/a.md') {
      this.failed = true
      this.files.delete(to)
      throw new Error('rename-failed-after-remove')
    }
    await super.rename(from, to)
  }
}

class MidSwapFailPort extends TargetExistsPort {
  private swapFailed = false

  override async rename(from: string, to: string): Promise<void> {
    if (!this.swapFailed && from.includes('.m1.') && to === 'notes/a.md' && !this.files.has(to)) {
      this.swapFailed = true
      this.events.push(`rename:${from}->${to}`)
      throw new Error('swap-failed')
    }
    await super.rename(from, to)
  }
}

class FakeObsidianAdapter {
  files = new Map<string, Uint8Array>()
  events: string[] = []
  mode: 'overwrite' | 'reject-existing' = 'reject-existing'

  exists(path: string): Promise<boolean> {
    return Promise.resolve(this.files.has(path))
  }

  async writeBinary(path: string, buffer: ArrayBuffer): Promise<void> {
    this.events.push(`write:${path}`)
    this.files.set(path, new Uint8Array(buffer.slice(0)))
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const bytes = this.files.get(path)
    if (!bytes) throw new Error(`missing ${path}`)
    return bytes.slice().buffer
  }

  async rename(from: string, to: string): Promise<void> {
    this.events.push(`rename:${from}->${to}`)
    if (this.mode === 'reject-existing' && this.files.has(to)) throw new Error('EEXIST')
    const bytes = this.files.get(from)
    if (!bytes) throw new Error(`missing ${from}`)
    this.files.delete(from)
    this.files.set(to, bytes)
  }

  async remove(path: string): Promise<void> {
    this.events.push(`remove:${path}`)
    this.files.delete(path)
  }

  async mkdir(): Promise<void> {}

  async stat(path: string): Promise<{ type: 'file'; size: number; mtime: number } | null> {
    const bytes = this.files.get(path)
    return bytes ? { type: 'file', size: bytes.length, mtime: 1 } : null
  }
}

function vaultOf(adapter: FakeObsidianAdapter): VaultPort {
  return new VaultPort({ vault: { configDir: '.obsidian', adapter } } as unknown as ConstructorParameters<typeof VaultPort>[0])
}

class PausedTempWritePort extends MemoryPort {
  private armed = false
  private hit = false
  private releaseWait: () => void = () => {}
  private startedWait: () => void = () => {}
  readonly started = new Promise<void>((resolve) => {
    this.startedWait = resolve
  })
  private readonly blocked = new Promise<void>((resolve) => {
    this.releaseWait = resolve
  })

  arm(): void {
    this.armed = true
  }

  release(): void {
    this.releaseWait()
  }

  override async write(path: string, data: Uint8Array): Promise<void> {
    await super.write(path, data)
    if (this.armed && !this.hit && path.includes('.bz-sync-tmp')) {
      this.hit = true
      this.startedWait()
      await this.blocked
    }
  }
}

class PausedBackupMovePort extends TargetExistsPort {
  private hit = false
  private releaseWait: () => void = () => {}
  private startedWait: () => void = () => {}
  readonly started = new Promise<void>((resolve) => {
    this.startedWait = resolve
  })
  private readonly blocked = new Promise<void>((resolve) => {
    this.releaseWait = resolve
  })

  release(): void {
    this.releaseWait()
  }

  override async rename(from: string, to: string): Promise<void> {
    await super.rename(from, to)
    if (!this.hit && from === 'notes/a.md' && to.includes('.bz-sync-bak')) {
      this.hit = true
      this.startedWait()
      await this.blocked
    }
  }
}

describe('F1 atomic replacement safety', () => {
  it('G1: recover never removes an in-flight temp while its atomic write is paused after port.write(temp)', async () => {
    const port = new PausedTempWritePort({ 'notes/a.md': 'old' })
    const temp = tempFilePathFor('notes/a.md', 'inflight')
    port.arm()
    const writing = atomicWriteFile(port, 'notes/a.md', enc('new'), 'inflight')
    await port.started
    expect(port.files.has(temp)).toBe(true)
    await recoverAtomicBackups(port)
    expect(port.files.has(temp)).toBe(true)
    expect(port.text('notes/a.md')).toBe('old')
    port.release()
    await writing
    expect(port.text('notes/a.md')).toBe('new')
    expect(port.files.has(temp)).toBe(false)
  })

  it('G1: recover never restores an in-flight backup while replacement is paused between target→backup and temp→target', async () => {
    const port = new PausedBackupMovePort({ 'notes/a.md': 'old' })
    const writing = atomicWriteFile(port, 'notes/a.md', enc('new'), 'moving')
    await port.started
    // 此刻 target 已移为 backup、temp 仍在：恢复循环必须跳过在飞目标，不能把 backup 提前还原
    expect(port.files.has('notes/a.md')).toBe(false)
    expect([...port.files.keys()].some((path) => path.includes('.bz-sync-bak'))).toBe(true)
    await recoverAtomicBackups(port)
    expect(port.files.has('notes/a.md')).toBe(false)
    port.release()
    await writing
    expect(port.text('notes/a.md')).toBe('new')
    expect([...port.files.keys()].filter((path) => path.includes('.bz-sync-bak') || path.includes('.bz-sync-tmp'))).toEqual([])
  })

  it('old remove-then-throw rename semantics never deletes both the temp and target: temp is kept', async () => {
    const port = new OldRemoveThenFailPort({ 'notes/a.md': 'old' })
    const temp = tempFilePathFor('notes/a.md', 'old')
    await expect(atomicWriteFile(port, 'notes/a.md', enc('new'), 'old')).rejects.toThrow('rename-failed-after-remove')
    expect(port.files.has('notes/a.md')).toBe(false)
    expect(port.files.has(temp)).toBe(true)
    expect(port.text(temp)).toBe('new')
  })

  it('atomicWriteFile performs a rollback-safe backup swap when the port refuses to overwrite an existing target', async () => {
    const port = new TargetExistsPort({ 'notes/a.md': 'old' })
    const backup = backupFilePathFor('notes/a.md', 'n1')
    expect(shouldIgnore(backup)).toBe(true)
    await atomicWriteFile(port, 'notes/a.md', enc('new'), 'n1')
    expect(port.text('notes/a.md')).toBe('new')
    expect([...port.files.keys()].some((path) => path.endsWith('.bz-sync-tmp') || path.endsWith('.bz-sync-bak'))).toBe(false)
    expect(port.events).toContain(`rename:notes/a.md->${backup}`)
    expect(port.events).toContain(`remove:${backup}`)
  })

  it('restores the old target when moving the new temp fails mid-swap, and removes the temp safely', async () => {
    const port = new MidSwapFailPort({ 'notes/a.md': 'old' })
    await expect(atomicWriteFile(port, 'notes/a.md', enc('new'), 'm1')).rejects.toThrow('swap-failed')
    expect(port.text('notes/a.md')).toBe('old')
    expect(port.files.has(tempFilePathFor('notes/a.md', 'm1'))).toBe(false)
    expect(port.files.has(backupFilePathFor('notes/a.md', 'm1'))).toBe(false)
  })

  it('keeps temp when a legacy port loses the target before failing, and recovery restores old content from backups', async () => {
    const port = new MemoryPort({ 'notes/a.md': 'old' })
    await port.remove('notes/a.md')
    const backup = backupFilePathFor('notes/a.md', 'cr')
    await port.write(backup, enc('old'))
    const temp = tempFilePathFor('notes/a.md', 'cr')
    await port.write(temp, enc('new'))
    await recoverAtomicBackups(port)
    expect(port.text('notes/a.md')).toBe('old')
    expect(port.files.has(backup)).toBe(false)
    expect(port.files.has(temp)).toBe(false)
  })

  it('recovery removes an orphan backup when the new target already landed, and cleans orphan temp only when target exists', async () => {
    const port = new MemoryPort({ 'notes/a.md': 'new' })
    const backup = backupFilePathFor('notes/a.md', 'orphan')
    await port.write(backup, enc('old'))
    const orphanTemp = tempFilePathFor('notes/a.md', 'orphan')
    await port.write(orphanTemp, enc('stale-temp'))
    const ghostTemp = tempFilePathFor('notes/ghost.md', 'ghost')
    await port.write(ghostTemp, enc('unfinished-new'))
    await recoverAtomicBackups(port)
    expect(port.text('notes/a.md')).toBe('new')
    expect(port.files.has(backup)).toBe(false)
    expect(port.files.has(orphanTemp)).toBe(false)
    expect(port.files.has(ghostTemp)).toBe(true)
  })
})

describe('F1 VaultPort rename replacement', () => {
  it('tries the adapter rename directly first (no pre-remove) when overwrite is supported', async () => {
    const adapter = new FakeObsidianAdapter()
    adapter.mode = 'overwrite'
    adapter.files.set('notes/.a.md.t.bz-sync-tmp', enc('new'))
    adapter.files.set('notes/a.md', enc('old'))
    const vault = vaultOf(adapter)
    await vault.rename('notes/.a.md.t.bz-sync-tmp', 'notes/a.md')
    expect(dec(adapter.files.get('notes/a.md')!)).toBe('new')
    expect(adapter.events).toEqual(['rename:notes/.a.md.t.bz-sync-tmp->notes/a.md'])
  })

  it('replaces an existing target via backup when the adapter refuses overwrite and cleans the backup', async () => {
    const adapter = new FakeObsidianAdapter()
    adapter.files.set('notes/a.md', enc('old'))
    const vault = vaultOf(adapter)
    await atomicWriteFile(vault, 'notes/a.md', enc('new'), 'v1')
    expect(dec(adapter.files.get('notes/a.md')!)).toBe('new')
    expect([...adapter.files.keys()].some((path) => path.endsWith('.bz-sync-bak') || path.endsWith('.bz-sync-tmp'))).toBe(false)
    expect(adapter.events.some((event) => event.includes('.bz-sync-bak'))).toBe(true)
  })

  it('restores the backup when moving the replacement fails; if restore also fails the backup or temp survives', async () => {
    const adapter = new FakeObsidianAdapter()
    adapter.files.set('notes/a.md', enc('old'))
    const vault = vaultOf(adapter)
    const originalRename = adapter.rename.bind(adapter)
    let failSwapOnce = true
    adapter.rename = async (from, to) => {
      if (failSwapOnce && from.includes('.bz-sync-tmp') && to === 'notes/a.md' && !adapter.files.has(to)) {
        failSwapOnce = false
        throw new Error('swap-failed')
      }
      await originalRename(from, to)
    }
    const temp = tempFilePathFor('notes/a.md', 'v2')
    await vault.write(temp, enc('new'))
    await expect(vault.rename(temp, 'notes/a.md')).rejects.toThrow('swap-failed')
    expect(dec(adapter.files.get('notes/a.md')!)).toBe('old')
    expect(adapter.files.has(temp)).toBe(true)

    const adapter2 = new FakeObsidianAdapter()
    adapter2.files.set('notes/a.md', enc('old'))
    const vault2 = vaultOf(adapter2)
    const originalRename2 = adapter2.rename.bind(adapter2)
    let swapFailed = false
    adapter2.rename = async (from, to) => {
      if (!swapFailed && from.includes('.bz-sync-tmp') && to === 'notes/a.md' && !adapter2.files.has(to)) {
        swapFailed = true
        throw new Error('swap-failed')
      }
      if (swapFailed && from.includes('.bz-sync-bak') && to === 'notes/a.md' && !adapter2.files.has(to)) {
        throw new Error('restore-failed')
      }
      await originalRename2(from, to)
    }
    await vault2.write(temp.replace('v2', 'v3'), enc('new3'))
    await expect(vault2.rename(temp.replace('v2', 'v3'), 'notes/a.md')).rejects.toThrow('swap-failed')
    const survivors = [...adapter2.files.entries()].filter(([path]) => path.includes('.bz-sync-bak') || path.includes('.bz-sync-tmp'))
    expect(survivors.length).toBeGreaterThanOrEqual(2)
    expect(survivors.some(([, bytes]) => dec(bytes) === 'old')).toBe(true)
    expect(survivors.some(([, bytes]) => dec(bytes) === 'new3')).toBe(true)
  })
})
