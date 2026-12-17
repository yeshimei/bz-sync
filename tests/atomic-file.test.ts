import { describe, expect, it } from 'vitest'

import { shouldIgnore } from '../src/core/path'
import { atomicWriteFile, tempFilePathFor } from '../src/platform/atomic-file'
import { parentDir } from '../src/platform/file-port'
import { MemoryPort } from './helpers/memory-port'

class RecordingPort extends MemoryPort {
  events: string[] = []

  override async write(path: string, data: Uint8Array): Promise<void> {
    this.events.push(`write:${path}`)
    await super.write(path, data)
  }

  override async rename(from: string, to: string): Promise<void> {
    this.events.push(`rename:${from}->${to}`)
    await super.rename(from, to)
  }

  override async remove(path: string): Promise<void> {
    this.events.push(`remove:${path}`)
    await super.remove(path)
  }
}

class FailingRenamePort extends RecordingPort {
  override async rename(): Promise<void> {
    throw new Error('rename-failed')
  }
}

describe('atomicWriteFile', () => {
  it('writes a same-directory .bz-sync-tmp temp file (ignored by scan/sync) then renames it to target', async () => {
    const port = new RecordingPort({ 'notes/a.md': 'old' })
    const temp = tempFilePathFor('notes/a.md', 't1')
    expect(temp).toBe('notes/.a.md.t1.bz-sync-tmp')
    expect(parentDir(temp)).toBe('notes')
    expect(shouldIgnore(temp)).toBe(true)
    expect(shouldIgnore(tempFilePathFor('root.md', 't1'))).toBe(true)

    await atomicWriteFile(port, 'notes/a.md', new TextEncoder().encode('new'), 't1')
    expect(port.events).toEqual([
      'write:notes/.a.md.t1.bz-sync-tmp',
      'rename:notes/.a.md.t1.bz-sync-tmp->notes/a.md',
    ])
    expect(port.text('notes/a.md')).toBe('new')
    expect(port.files.has(temp)).toBe(false)
  })

  it('cleans the temp file on failure and leaves the original target untouched', async () => {
    const port = new FailingRenamePort({ 'notes/a.md': 'old' })
    const temp = tempFilePathFor('notes/a.md', 't2')
    await expect(atomicWriteFile(port, 'notes/a.md', new TextEncoder().encode('new'), 't2')).rejects.toThrow('rename-failed')
    expect(port.text('notes/a.md')).toBe('old')
    expect(port.files.has(temp)).toBe(false)
    expect(port.events).toContain(`remove:${temp}`)
  })
})
