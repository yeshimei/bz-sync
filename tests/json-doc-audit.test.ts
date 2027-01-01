import { describe, expect, it } from 'vitest'

import {
  JsonDocAdapter,
  mergeJsonDoc,
  resolveJsonDoc,
  ARRAY_ROOT_KEY,
} from '../src/core/adapters/json-doc'
import { MemoryPort } from './helpers/memory-port'

describe('JSON 文档三方合并（§17 字段级条目合并）', () => {
  it('同一条目两边改不同字段：字段级自动合并，不报冲突', () => {
    const base = { items: [{ id: 'x', title: '旧', note: 'n', updatedAt: 1 }] }
    const local = { items: [{ id: 'x', title: '本机改', note: 'n', updatedAt: 2 }] }
    const remote = { items: [{ id: 'x', title: '旧', note: '对面改', updatedAt: 3 }] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual([])
    const item = (res.record.items as Array<Record<string, unknown>>)[0]!
    expect(item.title).toBe('本机改')
    expect(item.note).toBe('对面改')
  })

  it('同一条目同一字段两边都改且无时间戳：冲突定位到条目叶子子路径', () => {
    const base = { items: [{ id: 'x', title: '旧' }] }
    const local = { items: [{ id: 'x', title: '本机' }] }
    const remote = { items: [{ id: 'x', title: '对面' }] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual(['items[id:id:x].title'])
  })

  it('同字段冲突但带时间戳：较新者胜，且不把内部字段冲突冒泡', () => {
    const base = { items: [{ id: 'x', title: '旧', updatedAt: '2027-01-01T10:00:00Z' }] }
    const local = { items: [{ id: 'x', title: '本机', updatedAt: '2027-01-01T11:00:00Z' }] }
    const remote = { items: [{ id: 'x', title: '对面', updatedAt: '2027-01-01T12:00:00Z' }] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual([])
    expect((res.record.items as Array<Record<string, unknown>>)[0]!.title).toBe('对面')
  })
})

describe('数组并集与身份（§18）', () => {
  it('原始值数组按并集合并：确定顺序、去重、保留删除语义', () => {
    const base = { tags: ['a', 'b'] }
    const local = { tags: ['a', 'b', 'c'] }
    const remote = { tags: ['a', 'b', 'd', 'c'] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual([])
    expect(res.record.tags).toEqual(['a', 'b', 'c', 'd'])

    // 一边删、另一边没改：跟着删；远端新增的条目保留
    const localDel = { tags: ['a'] }
    const follow = mergeJsonDoc(base, localDel, remote)
    expect(follow.record.tags).toEqual(['a', 'd', 'c'])
  })

  it('一边删条目、另一边改过：删除-修改冲突定位到条目', () => {
    const base = { items: [{ id: 'a', v: 1 }, { id: 'b', v: 2 }] }
    const local = { items: [{ id: 'b', v: 2 }] }
    const remote = { items: [{ id: 'a', v: 11 }, { id: 'b', v: 2 }] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual(['items[id:id:a]'])
  })

  it('无身份字段的对象退内容指纹：不整数组冲突，同内容去重', () => {
    const base = { items: [{ text: '旧内容' }] }
    const local = { items: [{ text: '旧内容' }, { text: '本地新加' }] }
    const remote = { items: [{ text: '旧内容' }, { text: '对面新加' }, { text: '本地新加' }] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual([])
    const texts = (res.record.items as Array<Record<string, unknown>>).map((i) => i.text)
    expect(new Set(texts)).toEqual(new Set(['旧内容', '本地新加', '对面新加']))
    // 同内容重复项只留一份
    expect(texts.filter((t) => t === '本地新加')).toHaveLength(1)
  })

  it('身份字段可配置：按指定字段对齐', () => {
    const base = { people: [{ name: '甲', v: 1 }] }
    const local = { people: [{ name: '甲', v: 2 }] }
    const remote = { people: [{ name: '乙', v: 9 }, { name: '甲', v: 1 }] }
    const res = mergeJsonDoc(base, local, remote, ['name'])
    expect(res.conflicts).toEqual([])
    const names = (res.record.people as Array<Record<string, unknown>>).map((p) => p.name)
    expect(names).toEqual(['甲', '乙'])
  })
})

describe('LWW 落败值保留（§19）', () => {
  it('时间戳决胜：落败一侧记录进 losers，含两侧值与胜出方', () => {
    const base = { items: [{ id: 'x', title: '旧', updatedAt: 1 }] }
    const local = { items: [{ id: 'x', title: '本机', updatedAt: 2 }] }
    const remote = { items: [{ id: 'x', title: '对面', updatedAt: 3 }] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.losers).toBeDefined()
    const loser = res.losers!.find((l) => l.reason === 'timestamp')!
    expect(loser.winner).toBe('remote')
    expect(loser.local).toMatchObject({ title: '本机' })
    expect(loser.remote).toMatchObject({ title: '对面' })
    expect(loser.identity).toBe('id:x')
  })

  it('无时间戳的真冲突：落败侧随冲突记录，losers 标注 conflict', () => {
    const base = { note: 'v0' }
    const local = { note: 'L' }
    const remote = { note: 'R' }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual(['note'])
    const loser = res.losers!.find((l) => l.reason === 'conflict' && l.path[0] === 'note')
    expect(loser).toBeDefined()
    expect(resolveJsonDoc(base, local, remote, { note: 'remote' }).note).toBe('R')
  })
})

describe('add-add 深合并（§28）', () => {
  it('两边同时新增同一对象：先递归深合并，冲突叶子才上报', () => {
    const base = {}
    const local = { cfg: { a: 1, note: 'L' } }
    const remote = { cfg: { b: 2, note: 'R' } }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual(['cfg.note'])
    expect(res.record.cfg).toMatchObject({ a: 1, b: 2, note: 'L' })
  })

  it('两边同时新增同一条目：条目内不同字段自动并进来', () => {
    const base = { items: [] }
    const local = { items: [{ id: 'n1', title: '标题', localFlag: 1 }] }
    const remote = { items: [{ id: 'n1', title: '标题', remoteFlag: 2 }] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual([])
    expect((res.record.items as Array<Record<string, unknown>>)[0]).toMatchObject({
      title: '标题',
      localFlag: 1,
      remoteFlag: 2,
    })
  })
})

describe('JsonDocAdapter 写回保格式与并发复核（§23）', () => {
  const makeAdapter = (): JsonDocAdapter =>
    new JsonDocAdapter({
      id: 'bz',
      label: 'bz 数据',
      listFiles: async () => [{ id: 'memo.json', path: 'memo.json', label: '备忘录' }],
      resolvePath: async () => 'memo.json',
    })

  it('保留缩进 / 顶层 key 顺序 / 结尾换行', async () => {
    const seeded = '{\n    "b": 1,\n    "a": {\n        "x": 1\n    }\n}'
    const port = new MemoryPort({ 'memo.json': seeded })
    const adapter = makeAdapter()
    const set = (await adapter.detect(port, '.obsidian'))[0]!
    const record = set.records.get('memo.json')!
    await adapter.write(port, set, new Map([['memo.json', record]]), ['memo.json'])
    expect(port.text('memo.json')).toBe(seeded)
  })

  it('数组根文档写回仍是数组', async () => {
    const port = new MemoryPort({ 'memo.json': JSON.stringify([{ id: 'm1', text: '记一下' }]) })
    const adapter = makeAdapter()
    const set = (await adapter.detect(port, '.obsidian'))[0]!
    const record = set.records.get('memo.json')!
    await adapter.write(port, set, new Map([['memo.json', record]]), ['memo.json'])
    const written = JSON.parse(port.text('memo.json')) as Array<unknown>
    expect(written).toEqual([{ id: 'm1', text: '记一下' }])
    expect(Array.isArray(record[ARRAY_ROOT_KEY])).toBe(true)
  })

  it('写前复核发现外部并发改动：先备份再拒绝覆盖', async () => {
    const port = new MemoryPort({ 'memo.json': JSON.stringify({ a: 1 }) })
    const adapter = makeAdapter()
    const set = (await adapter.detect(port, '.obsidian'))[0]!
    // 外部程序在 detect 之后改了文件
    await port.write('memo.json', new TextEncoder().encode(JSON.stringify({ a: 1, outside: true })))
    await expect(
      adapter.write(port, set, new Map([['memo.json', { a: 1 }]]), ['memo.json']),
    ).rejects.toThrow('doc-concurrent-modified')
    // 现状已备份，没有被覆盖
    const backup = [...port.files.keys()].find((k) => k.endsWith('.bz-sync-bak'))
    expect(backup).toBeDefined()
    expect(port.text('memo.json')).toContain('outside')
  })

  it('现有文件坏 JSON：覆盖前先原样备份，不静默丢内容', async () => {
    const port = new MemoryPort({ 'memo.json': '{坏内容' })
    const adapter = makeAdapter()
    const set = (await adapter.detect(port, '.obsidian'))[0]!
    set.valid = true // 模拟上层放行写入；复核只针对格式备份
    await adapter.write(port, set, new Map([['memo.json', { a: 1 }]]), ['memo.json'])
    const backup = [...port.files.keys()].find((k) => k.endsWith('.bz-sync-bak'))
    expect(backup).toBeDefined()
    expect(port.text(backup!)).toBe('{坏内容')
  })
})

describe('冲突子路径精准解决（条目 16）', () => {
  it('嵌套对象：只覆盖所选叶子，保留自动合并的兄弟字段与其它顶层字段', () => {
    const base = { cfg: { a: 0, note: '旧', shared: 1 }, other: 'o' }
    const local = { cfg: { a: 1, note: 'L', shared: 1 }, other: 'o-l' }
    const remote = { cfg: { b: 2, note: 'R', shared: 1 }, other: 'o' }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual(['cfg.note'])
    const resolved = resolveJsonDoc(base, local, remote, { 'cfg.note': 'remote' })
    expect(resolved.cfg).toMatchObject({ a: 1, b: 2, note: 'R' })
    expect(resolved.other).toBe('o-l')
  })

  it('数组条目：只替换该条目冲突字段，保留同条目自动合并字段与其它条目', () => {
    const base = { items: [{ id: 'x', title: '旧', tag: 't0' }, { id: 'y', keep: 1 }] }
    const local = { items: [{ id: 'x', title: 'L', tag: 't0' }, { id: 'y', keep: 1 }] }
    const remote = { items: [{ id: 'x', title: 'R', tag: 't2' }, { id: 'y', keep: 2 }] }
    const res = mergeJsonDoc(base, local, remote)
    expect(res.conflicts).toEqual(['items[id:id:x].title'])
    const resolved = resolveJsonDoc(base, local, remote, { 'items[id:id:x].title': 'remote' })
    const items = resolved.items as Array<Record<string, unknown>>
    expect(items[0]).toMatchObject({ id: 'x', title: 'R', tag: 't2' })
    expect(items[1]).toMatchObject({ id: 'y', keep: 2 })
  })

  it('旧顶层键选择兼容：整字段替换仍可用', () => {
    const base = { cfg: { note: '旧' } }
    const local = { cfg: { note: 'L' } }
    const remote = { cfg: { note: 'R' } }
    const resolved = resolveJsonDoc(base, local, remote, { cfg: 'remote' })
    expect(resolved.cfg).toEqual({ note: 'R' })
  })
})
