import { describe, expect, it } from 'vitest'

import { classifyResidual, moveRoot, planRootMove, relocateRoot } from '../src/platform/data-root-move'
import type { FilePort } from '../src/platform/file-port'
import { MemoryPort } from './helpers/memory-port'

function seedFrom(port: MemoryPort): void {
  port.set('old-root/state.json', new TextEncoder().encode('{"deviceId":"d1"}'))
  port.set('old-root/versions/index.json', new TextEncoder().encode('{"a":[]}'))
  port.set('old-root/blobs/hash1', new TextEncoder().encode('hello'))
}

describe('planRootMove', () => {
  it('拒绝同目录、父子层级与库根', () => {
    expect(planRootMove(['a/x'], 'a', 'a').ok).toBe(false)
    expect(planRootMove(['a/b/x'], 'a', 'a/b').ok).toBe(false)
    expect(planRootMove(['b/x'], 'a/b', 'a').ok).toBe(false)
    expect(planRootMove(['x'], '', 'y').ok).toBe(false)
  })

  it('旧根下文件一对一映射到新根', () => {
    const plan = planRootMove(['a/versions/index.json', 'a/state.json'], 'a', 'b')
    expect(plan.ok).toBe(true)
    expect(plan.moves).toEqual([
      { from: 'a/versions/index.json', to: 'b/versions/index.json' },
      { from: 'a/state.json', to: 'b/state.json' },
    ])
  })
})

describe('classifyResidual', () => {
  it('空 / 残留副本 / 外来文件三分类', () => {
    expect(classifyResidual([], ['b/x'])).toBe('empty')
    expect(classifyResidual(['b/x'], ['b/x'])).toBe('residual')
    expect(classifyResidual(['b/foreign.md'], ['b/x'])).toBe('foreign')
  })
})

describe('moveRoot', () => {
  it('成功搬迁：旧清空、新目录字节一致', async () => {
    const port = new MemoryPort()
    seedFrom(port)
    const result = await moveRoot(port, 'old-root', 'new-root')
    expect(result.ok).toBe(true)
    expect(result.moved).toBe(3)
    expect(await port.exists('old-root/state.json')).toBe(false)
    expect(new TextDecoder().decode(await port.read('new-root/state.json'))).toBe('{"deviceId":"d1"}')
    expect(new TextDecoder().decode(await port.read('new-root/blobs/hash1'))).toBe('hello')
  })

  it('目标混进外来文件时拒绝迁移，旧目录不动', async () => {
    const port = new MemoryPort()
    seedFrom(port)
    port.set('new-root/notes/a.md', new TextEncoder().encode('用户笔记'))
    const result = await moveRoot(port, 'old-root', 'new-root')
    expect(result.ok).toBe(false)
    expect(await port.exists('old-root/state.json')).toBe(true)
    expect(await port.exists('new-root/notes/a.md')).toBe(true)
  })

  it('目标只剩上次中断的半份副本时清掉重试', async () => {
    const port = new MemoryPort()
    seedFrom(port)
    port.set('new-root/state.json', new TextEncoder().encode('{"stale":true}'))
    const result = await moveRoot(port, 'old-root', 'new-root')
    expect(result.ok).toBe(true)
    expect(new TextDecoder().decode(await port.read('new-root/state.json'))).toBe('{"deviceId":"d1"}')
  })

  it('复制中途失败时清掉半份新副本，旧目录保留', async () => {
    const memory = new MemoryPort()
    seedFrom(memory)
    const failing: FilePort = {
      list: () => memory.list(),
      listDir: (dir) => memory.listDir(dir),
      read: async (p) => {
        if (p.endsWith('blobs/hash1')) throw new Error('disk full')
        return memory.read(p)
      },
      write: (p, d) => memory.write(p, d),
      remove: (p) => memory.remove(p),
      exists: (p) => memory.exists(p),
      mkdir: () => memory.mkdir(),
      stat: (p) => memory.stat(p),
      rename: (f, t) => memory.rename(f, t),
    }
    const result = await moveRoot(failing, 'old-root', 'new-root')
    expect(result.ok).toBe(false)
    expect(await memory.exists('old-root/state.json')).toBe(true)
    expect(await memory.exists('new-root/state.json')).toBe(false)
  })
})

describe('relocateRoot', () => {
  it('复制校验 → 指针落盘 → 回滚 → 删旧；persist 失败时新旧两份都留', async () => {
    const port = new MemoryPort()
    seedFrom(port)
    let persisted = false
    let rolledBack = false

    const result = await relocateRoot(port, 'old-root', 'new-root', {
      persist: async () => {
        persisted = true
      },
      rollback: () => {
        rolledBack = true
      },
    })
    expect(result.ok).toBe(true)
    expect(persisted).toBe(true)
    expect(await port.exists('old-root/state.json')).toBe(false)

    // persist 抛错路径
    const memory2 = new MemoryPort()
    seedFrom(memory2)
    const failPersist: FilePort = {
      list: () => memory2.list(),
      listDir: (dir) => memory2.listDir(dir),
      read: (p) => memory2.read(p),
      write: (p, d) => memory2.write(p, d),
      remove: (p) => memory2.remove(p),
      exists: (p) => memory2.exists(p),
      mkdir: () => memory2.mkdir(),
      stat: (p) => memory2.stat(p),
      rename: (f, t) => memory2.rename(f, t),
    }
    const second = await relocateRoot(failPersist, 'old-root', 'new-root', {
      persist: async () => {
        throw new Error('settings write failed')
      },
      rollback: () => {
        rolledBack = true
      },
    })
    expect(second.ok).toBe(false)
    expect(rolledBack).toBe(true)
    // 旧目录与半份新副本都保留
    expect(await memory2.exists('old-root/state.json')).toBe(true)
  })
})
