import { expect, test } from 'bun:test'
import { answers, page, QUESTIONS, RANGES } from './report.ts'

test('every question is asked for every range, from its start', async () => {
  const asked: string[] = []
  const store = {
    rows: async <T>(sql: string) => {
      asked.push(sql)
      return [] as T[]
    },
  }
  const got = await answers(store, 'The office', new Date('2026-12-22T00:00:00Z'))
  expect(got.ranges.map(r => r.days)).toEqual(RANGES)
  expect(asked).toHaveLength(RANGES.length * Object.keys(QUESTIONS).length)
  expect(asked.filter(q => q.includes('$since'))).toEqual([])
  expect(asked[0]).toContain("toDateTime64('2026-12-15 00:00:00', 3, 'UTC')")
})

test('what the answers hold cannot end the script they are in, and comes back as it was', () => {
  // $& is also what a replacement in a string would read as "what was matched"
  const name = '</script><script>alert(1)</script> $& <!--'
  const html = page({ name, made: '2026-12-22T00:00:00.000Z', ranges: [{ days: 7, answers: {} }] })
  expect(html).not.toContain('alert(1)</script>')
  const json = html.match(/<script type="application\/json" id="data">(.*?)<\/script>/s)![1]!
  expect(JSON.parse(json).name).toBe(name)
})
