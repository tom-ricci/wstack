import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { current, flow, generate, OUT, prose, readComments } from './values-doc.ts'

describe('the values reference', () => {
  test('docs/values.md is up to date with the schema and values.yaml (bun scripts/values-doc.ts)', () => {
    expect(readFileSync(OUT, 'utf8')).toBe(current())
  })

  test('a comment belongs to the key below it; one before a blank line is free text', () => {
    const c = readComments(['# the intro', '', '# about a', 'a:', '  # about a.b', '  b: 1', '', '# a section', '', '# about c', 'c: 2'].join('\n'))
    expect(c.intro).toEqual(['the intro', ''])
    expect(c.byPath.get('a')).toEqual(['about a'])
    expect(c.byPath.get('a.b')).toEqual(['about a.b'])
    expect(c.byPath.get('c')).toEqual(['about c'])
    expect(c.before.get('c')).toEqual(['a section', ''])
  })

  test('every key of the schema is listed, with its default and its comment', () => {
    const schema = {
      required: ['a'],
      properties: {
        a: { type: 'string', description: 'from the schema' },
        b: { type: 'object', properties: { c: { type: 'integer', description: 'c, from the schema' } } },
        d: { type: 'array', items: { type: 'object', required: ['e'], properties: { e: { type: 'string' } } } },
      },
    }
    const md = generate(schema, ['# a, from the comment', 'a: x', 'b:', '  c: 3', 'd: []'].join('\n'))
    expect(md).toContain('## a\n\na, from the comment\n\nType: string. Default: `x`. Required.')
    expect(md).toContain('| `b.c` | integer | `3` | c, from the schema |')
    expect(md).toContain('Each entry needs `e`.')
    expect(md).toContain('| `d[].e` | string |  |  |')
  })

  test('text is safe for Markdown, and examples become code', () => {
    expect(prose(['Secret github-<id>, "owner/*" globs'])).toBe('Secret github-&lt;id>, "owner/\\*" globs')
    expect(prose(['e.g.', '  a: 1'])).toBe('e.g.\n\n```yaml\na: 1\n```')
    expect(prose(['e.g.', '  a: 1'], true)).toBe('e.g. `a: 1`')
    expect(flow({ a: [1, 'x y'], b: '', c: 'https://x' })).toBe('{ a: [1, x y], b: "", c: "https://x" }')
  })
})
