import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { parseAnnouncement, resolveAnnouncement, type AnnouncementTier } from '../src/data/changelog'

interface AnnouncementCase {
  name: string
  now: string
  plugin: string
  tier: AnnouncementTier
  locale: string
  announcement: unknown
  expect: Record<string, unknown>
}

const data = JSON.parse(
  readFileSync(new URL('./fixtures/announcement-cases.json', import.meta.url), 'utf8'),
) as { cases: AnnouncementCase[] }
const cases = data.cases

describe('公告共用对照用例（tests/fixtures/announcement-cases.json）', () => {
  for (const c of cases) {
    it(c.name, () => {
      const parsed = parseAnnouncement(c.announcement)
      if (!parsed) {
        expect(c.expect).toEqual({ parsed: false, show: false })
        return
      }
      const res = resolveAnnouncement(parsed, {
        now: new Date(c.now),
        plugin: c.plugin,
        tier: c.tier,
        locale: c.locale,
      })
      expect(res ? { parsed: true, show: true, ...res } : { parsed: true, show: false }).toEqual(c.expect)
    })
  }
})
