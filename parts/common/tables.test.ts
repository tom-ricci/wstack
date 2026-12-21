import { describe, expect, test } from 'bun:test'
import { componentText } from '@wstack/post-office/discord.ts'
import { MESSAGE_LIMIT } from './format.ts'
import { codeTable, compose, pngTable, split, textTable, width, type Table } from './tables.ts'

const NARROW = 'Results:\n\n| Agent | Tests | Pass |\n|---|--:|:-:|\n| B | 12 | yes |\n| Verity | 8 | no |\n\nDone.'
const WIDE_ROW = '| Verity (a) | GitHub CLI OAuth | repo, workflow, gist, read:org | ~/.config/gh/hosts.yml |'
const WIDE = `Plan:\n\n| Agent | Token | Scopes | Where |\n|---|---|---|---|\n${WIDE_ROW}\n\nThat's all, @Verity.`
const fakeDraw = async () => new Uint8Array([1, 2, 3])

describe('finding tables', () => {
  test('a markdown table is found with its alignment, and the text around it is kept', () => {
    const segments = split(NARROW)
    expect(segments).toHaveLength(3)
    expect(segments[0]).toEqual({ text: 'Results:\n' })
    const table = (segments[1] as { table: Table }).table
    expect(table.header).toEqual(['Agent', 'Tests', 'Pass'])
    expect(table.align).toEqual(['left', 'right', 'center'])
    expect(table.rows).toEqual([['B', '12', 'yes'], ['Verity', '8', 'no']])
    expect(segments[2]).toEqual({ text: '\nDone.' })
  })

  test('a table inside fenced code is left as written', () => {
    const text = '```\n| a | b |\n|---|---|\n| 1 | 2 |\n```'
    expect(split(text)).toEqual([{ text }])
  })

  test('a line with a pipe that has no delimiter row under it is just text', () => {
    expect(split('run `a | b` and then\nthis')).toEqual([{ text: 'run `a | b` and then\nthis' }])
  })

  test('cells lose their markdown, keep escaped pipes, and short rows are padded', () => {
    const [segment] = split('| **Name** | `code` |\n|---|---|\n| [link](http://x) | a \\| b |\n| only |')
    const table = (segment as { table: Table }).table
    expect(table.header).toEqual(['Name', 'code'])
    expect(table.rows).toEqual([['link', 'a | b'], ['only', '']])
  })
})

describe('code blocks', () => {
  test('a narrow table becomes an aligned code block', () => {
    const table = (split(NARROW)[1] as { table: Table }).table
    expect(codeTable(table)).toBe('```\nAgent  | Tests | Pass\n-------+-------+-----\nB      |    12 | yes\nVerity |     8 |  no\n```')
  })

  test('a table up to 32 columns wide is a code block, and a wider one is not', () => {
    const at = (n: number): Table => ({ header: ['x'.repeat(n)], align: ['left'], rows: [['y']] })
    expect(codeTable(at(32))).not.toBeNull()
    expect(codeTable(at(33))).toBeNull()
  })

  test('a table wider than a phone is not a code block', () => {
    const table = (split(WIDE)[1] as { table: Table }).table
    expect(codeTable(table)).toBeNull()
    expect(textTable(table).split('\n')[0]!.length).toBeGreaterThan(40)
  })

  test('wide characters count as two columns', () => {
    expect(width('ab')).toBe(2)
    expect(width('日本')).toBe(4)
    expect(width('e\u0301')).toBe(1)
  })
})

describe('laying out messages', () => {
  test('text without tables goes out as before', async () => {
    const out = await compose('hello @Verity', t => t.replace('@Verity', '<@1>'))
    expect(out).toEqual([{ text: 'hello <@1>' }])
  })

  test('a narrow table goes out as text, with no image', async () => {
    const out = await compose(NARROW, t => t, { draw: fakeDraw })
    expect(out).toHaveLength(1)
    expect(out[0]!.parts).toBeUndefined()
    expect(out[0]!.text).toContain('```\nAgent  | Tests | Pass')
  })

  test('a wide table becomes an image between the text around it, with the table as alt text', async () => {
    const [message, ...rest] = await compose(WIDE, t => t.replace('@Verity', '<@1>'), { draw: fakeDraw })
    expect(rest).toHaveLength(0)
    const parts = message!.parts!
    expect(parts).toHaveLength(3)
    expect(parts[0]).toEqual({ text: 'Plan:' })
    expect(parts[2]).toEqual({ text: "That's all, <@1>." })
    const image = (parts[1] as { image: { name: string; alt: string } }).image
    expect(image.name).toBe('table-1.png')
    expect(image.alt).toContain('Verity (a) | GitHub CLI OAuth')
    expect(message!.text).toContain('[table: table-1.png]')
  })

  test('a table that cannot be drawn goes out as a code block instead', async () => {
    const lines: string[] = []
    const out = await compose(WIDE, t => t, { draw: async () => { throw new Error('no wasm') }, log: l => lines.push(l) })
    expect(out).toHaveLength(1)
    expect(out[0]!.text).toContain('Verity (a) | GitHub CLI OAuth')
    expect(lines[0]).toContain('no wasm')
  })

  test('with images off, even a wide table is a code block', async () => {
    const out = await compose(WIDE, t => t, { images: false, draw: fakeDraw })
    expect(out[0]!.parts).toBeUndefined()
    expect(out[0]!.text).toContain('```\nAgent')
  })

  test('long text and many tables split into messages within Discord\'s limits', async () => {
    const table = '| A long heading | Another long heading | Third |\n|---|---|---|\n| 1 | 2 | 3 |'
    const text = ['x'.repeat(1500), ...Array.from({ length: 12 }, () => table), 'y'.repeat(1500)].join('\n\n')
    const out = await compose(text, t => t, { draw: fakeDraw })
    for (const m of out) {
      const parts = m.parts ?? [{ text: m.text }]
      expect(parts.filter(p => 'image' in p).length).toBeLessThanOrEqual(10)
      expect(parts.reduce((n, p) => n + ('text' in p ? p.text.length : 0), 0)).toBeLessThanOrEqual(MESSAGE_LIMIT)
    }
    expect(out.flatMap(m => m.parts ?? []).filter(p => 'image' in p)).toHaveLength(12)
  })
})

describe('drawing', () => {
  test('a table is drawn as a PNG', async () => {
    const table = (split(WIDE)[1] as { table: Table }).table
    const png = await pngTable(table)
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
  })
})

describe('reading Components V2 messages', () => {
  test('text displays, images and files are read in order, inside containers too', () => {
    const text = componentText([
      { type: 10, content: 'Plan:' },
      { type: 12, items: [{ media: { url: 'attachment://table-1.png' }, description: 'A | B' }] },
      { type: 17, components: [{ type: 10, content: 'inside' }, { type: 13, file: { url: 'attachment://log.txt' } }] },
    ])
    expect(text).toBe('Plan:\n[Image: A | B]\ninside\n[File: log.txt]')
  })
})
