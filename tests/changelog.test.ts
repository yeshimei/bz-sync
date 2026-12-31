import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  _resetChangelogForTests,
  BUILTIN_CHANGELOG,
  currentAnnouncement,
  currentChangelog,
  parseRemoteExtras,
  parseSyncChangelog,
  refreshChangelog,
  setChangelogBackend,
  setChangelogHttp,
  type ChangelogBackend,
} from '../src/data/changelog'

class MemoryBackend implements ChangelogBackend {
  data: Record<string, unknown> = {}
  read(): unknown {
    return this.data
  }
  write(patch: Record<string, unknown>): void {
    Object.assign(this.data, patch)
  }
}

const NOW = 1_700_000_000_000

afterEach(() => _resetChangelogForTests())

describe('远程日志解析', () => {
  it('合法条目带出版本 / 日期 / 块', () => {
    const list = parseSyncChangelog({
      syncChangelog: [
        { version: '0.2.0', date: '2026-12-30', blocks: [{ type: 'text', text: { zh: '新功能', en: 'Feature' } }] },
        { version: '', blocks: [] },
        null,
      ],
    })
    expect(list).toHaveLength(1)
    expect(list[0]?.version).toBe('0.2.0')
  })

  it('文案双语缺省回退；link 危险协议降为文本块', () => {
    const list = parseSyncChangelog({
      syncChangelog: [
        {
          version: '0.2.0',
          blocks: [
            { type: 'text', text: '纯字符串' },
            { type: 'link', text: { zh: '脚本', en: 'Script' }, href: 'javascript:alert(1)' },
            { type: 'link', text: { zh: '官网', en: 'Site' }, href: 'https://example.com' },
          ],
        },
      ],
    })
    const blocks = list[0]?.blocks ?? []
    expect(blocks[0]?.text.zh).toBe('纯字符串')
    expect(blocks[0]?.text.en).toBe('纯字符串')
    expect(blocks[1]?.type).toBe('text')
    expect(blocks[2]?.type).toBe('link')
  })

  it('非对象 / 非数组返回空数组', () => {
    expect(parseSyncChangelog(null)).toEqual([])
    expect(parseSyncChangelog({ syncChangelog: 'x' })).toEqual([])
  })
})

describe('远程附加信息', () => {
  it('公告归一：缺 id 丢弃；severity 缺省 info', () => {
    const extras = parseRemoteExtras({
      qqGroup: '269453823',
      announcement: { id: 'a1', title: '升级', body: '新版本来了', severity: 'warning' },
    })
    expect(extras.qqGroup).toBe('269453823')
    expect(extras.announcement?.id).toBe('a1')
    expect(extras.announcement?.severity).toBe('warning')
    expect(parseRemoteExtras({ announcement: { title: '无 id' } }).announcement).toBeNull()
  })
})

describe('缓存与兜底', () => {
  it('远程为空时回退内置兜底，按版本倒序', () => {
    setChangelogBackend(new MemoryBackend())
    expect(currentChangelog()).toEqual(BUILTIN_CHANGELOG)
  })

  it('刷新成功落缓存，公告可取', async () => {
    const backend = new MemoryBackend()
    setChangelogBackend(backend)
    setChangelogHttp(async () =>
      JSON.stringify({
        syncChangelog: [{ version: '0.2.0', date: '2026-12-30', blocks: [{ type: 'text', text: { zh: '更新', en: 'Update' } }] }],
        announcement: { id: 'a1', title: '公告', body: '看看' },
      }),
    )
    const ok = await refreshChangelog({ now: NOW })
    expect(ok).toBe(true)
    expect(currentChangelog()[0]?.version).toBe('0.2.0')
    expect(currentAnnouncement()?.id).toBe('a1')
  })

  it('24h 内重复刷新不重新请求', async () => {
    const http = vi.fn(async () => JSON.stringify({ syncChangelog: [] }))
    setChangelogHttp(http)
    await refreshChangelog({ now: NOW })
    await refreshChangelog({ now: NOW + 1000 })
    expect(http).toHaveBeenCalledTimes(1)
  })

  it('远程全挂保留内置兜底，状态 failed', async () => {
    setChangelogHttp(async () => null)
    const ok = await refreshChangelog({ now: NOW })
    expect(ok).toBe(false)
    expect(currentChangelog()).toEqual(BUILTIN_CHANGELOG)
  })
})
