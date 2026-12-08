/**
 * Writes docs/values.md, the values reference, from chart/values.schema.json (every key, its type)
 * and the comments in chart/values.yaml (what each key is for, and its default). A key's comment
 * wins over its schema description; a key without either is listed with its type only.
 *
 *   bun scripts/values-doc.ts           writes docs/values.md
 *   bun scripts/values-doc.ts --check   exits 1 when docs/values.md is not what it would write
 *
 * values-doc.test.ts runs the check with the tests, so CI fails on a stale reference.
 */
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

const root = join(import.meta.dir, '..')
export const OUT = join(root, 'docs', 'values.md')

type Schema = {
  type?: string | string[]
  enum?: unknown[]
  $ref?: string
  description?: string
  properties?: Record<string, Schema>
  items?: Schema
  additionalProperties?: boolean | Schema
  required?: string[]
  definitions?: Record<string, Schema>
}

/** What values.yaml says: comments by the path of the key they sit above, and the free text between. */
export type Comments = { intro: string[]; byPath: Map<string, string[]>; before: Map<string, string[]> }

/**
 * Reads the comments of a values file. A comment block right above a key belongs to that key; one
 * followed by a blank line is free text, shown before the next top-level key (or, at the top of the
 * file, as the introduction).
 */
export function readComments(yaml: string): Comments {
  const intro: string[] = []
  const byPath = new Map<string, string[]>()
  const before = new Map<string, string[]>()
  let block: string[] = []
  let loose: string[] = []
  let seenKey = false
  const stack: { indent: number; key: string }[] = []
  for (const line of yaml.split('\n')) {
    const comment = /^(\s*)#\s?(.*)$/.exec(line)
    if (comment) {
      block.push(comment[2]!)
      continue
    }
    if (!line.trim()) {
      if (block.length) {
        if (!seenKey) intro.push(...block, '')
        else loose.push(...block, '')
      }
      block = []
      continue
    }
    const key = /^(\s*)([A-Za-z0-9_]+):/.exec(line)
    if (!key) {
      block = []
      continue
    }
    const indent = key[1]!.length
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop()
    stack.push({ indent, key: key[2]! })
    const path = stack.map(s => s.key).join('.')
    if (block.length) byPath.set(path, block)
    if (indent === 0 && loose.length) {
      before.set(path, loose)
      loose = []
    }
    block = []
    seenKey = true
  }
  return { intro, byPath, before }
}

const resolve = (schema: Schema, root: Schema): Schema => {
  if (!schema.$ref) return schema
  const name = schema.$ref.replace('#/definitions/', '')
  return { ...root.definitions![name]!, ...(schema.description ? { description: schema.description } : {}) }
}

/** A schema's type, as a reader says it. */
export function typeOf(schema: Schema, root: Schema): string {
  const s = resolve(schema, root)
  if (s.enum) return s.enum.map(e => JSON.stringify(e)).join(' \\| ')
  const types = Array.isArray(s.type) ? s.type : s.type ? [s.type] : []
  if (types.includes('array') && s.items) {
    const item = resolve(s.items, root)
    if (item.properties) return 'list of objects'
    return `list of ${typeOf(item, root)}`
  }
  if (types.includes('object') && !s.properties && typeof s.additionalProperties === 'object')
    return `map of ${typeOf(s.additionalProperties, root)}`
  return types.join(' \\| ') || 'any'
}

/** A value as YAML would write it in flow style, short. */
export function flow(value: unknown): string {
  if (value === undefined) return ''
  if (value === null) return 'null'
  if (typeof value === 'string') return value === '' || /[:#{}[\],&*!|>'"%@`]|^\s|\s$|^(true|false|null|[0-9.]+)$/.test(value) ? JSON.stringify(value) : value
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return `[${value.map(flow).join(', ')}]`
  const entries = Object.entries(value as Record<string, unknown>)
  return entries.length ? `{ ${entries.map(([k, v]) => `${k}: ${flow(v)}`).join(', ')} }` : '{}'
}

const get = (values: unknown, path: string[]): unknown =>
  path.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), values)

/** Plain text made safe for Markdown: <id> would be taken for an HTML tag, and * for emphasis. */
const escape = (text: string) => text.replace(/</g, '&lt;').replace(/\*/g, '\\*')

/**
 * Comment lines as Markdown: indented lines (examples) become code blocks, the rest one paragraph.
 * In a table cell (`inline`), examples become inline code.
 */
export function prose(lines: string[], inline = false): string {
  const out: string[] = []
  let text: string[] = []
  let code: string[] = []
  const flushText = () => {
    if (text.length) out.push(escape(text.join(' ').replace(/\s+/g, ' ').trim()))
    text = []
  }
  const flushCode = () => {
    if (code.length) {
      const indent = Math.min(...code.filter(l => l.trim()).map(l => /^\s*/.exec(l)![0].length))
      if (inline) out.push(code.map(l => `\`${l.trim()}\``).join(' '))
      else out.push(['```yaml', ...code.map(l => l.slice(indent)), '```'].join('\n'))
    }
    code = []
  }
  for (const line of lines) {
    if (!line.trim()) {
      flushText()
      flushCode()
    } else if (/^\s{2,}/.test(line) || /^- /.test(line)) {
      flushText()
      code.push(line)
    } else {
      flushCode()
      text.push(line)
    }
  }
  flushText()
  flushCode()
  return out.join(inline ? ' ' : '\n\n')
}

/** Text fit for one table cell. */
const cell = (text: string) => text.replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim()

type Row = { key: string; type: string; value: string; what: string }

/**
 * The rows of a key's table: each of its properties, those of objects in it flattened
 * (`a.b.c`), and the fields of a list's objects as `a[].b`.
 */
function rows(schema: Schema, root: Schema, path: string[], values: unknown, comments: Comments, inList: boolean): Row[] {
  const s = resolve(schema, root)
  const out: Row[] = []
  const fields = s.properties ?? (s.items ? resolve(s.items, root).properties : undefined)
  const listed = !s.properties && !!s.items
  for (const [name, child] of Object.entries(fields ?? {})) {
    const c = resolve(child, root)
    const childPath = listed ? [...path.slice(0, -1), `${path[path.length - 1]}[]`, name] : [...path, name]
    const own = !inList && !listed ? get(values, [...path, name]) : undefined
    const nested = c.properties && Object.keys(c.properties).length > 0
    const comment = comments.byPath.get([...path, name].join('.'))
    const what = comment ? prose(comment, true) : escape(c.description ?? '')
    const list = !nested && c.items && resolve(c.items, root).properties
    if (list) {
      out.push({ key: childPath.join('.'), type: typeOf(c, root), value: own === undefined ? '' : flow(own), what })
      out.push(...rows(c, root, childPath, values, comments, true))
      continue
    }
    if (nested) {
      if (what) out.push({ key: childPath.join('.'), type: 'object', value: '', what })
      out.push(...rows(c, root, childPath, values, comments, inList || listed))
      continue
    }
    out.push({ key: childPath.join('.'), type: typeOf(c, root), value: own === undefined ? '' : flow(own), what })
  }
  return out
}

const table = (list: Row[]): string =>
  [
    '| Key | Type | Default | What |',
    '| --- | --- | --- | --- |',
    ...list.map(r => `| \`${r.key}\` | ${r.type} | ${r.value ? `\`${cell(r.value)}\`` : ''} | ${cell(r.what)} |`),
  ].join('\n')

/** docs/values.md, from a schema and a values file. */
export function generate(schema: Schema, yaml: string): string {
  const values = Bun.YAML.parse(yaml) as Record<string, unknown>
  const comments = readComments(yaml)
  const keys = [...Object.keys(values), ...Object.keys(schema.properties ?? {}).filter(k => !(k in values))]
  const out: string[] = [
    '# Values',
    '',
    '<!-- Generated by scripts/values-doc.ts from chart/values.schema.json and the comments in',
    '     chart/values.yaml. Do not edit: change those, then run `bun scripts/values-doc.ts`. -->',
    '',
    'Every setting of the chart. The values describe the whole office; [examples/values.yaml](../examples/values.yaml)',
    'is a whole example to copy, and [setup.md](setup.md) says how to install it. Required:',
    `${(schema.required ?? []).map(k => `\`${k}\``).join(', ')}.`,
    '',
  ]
  if (comments.intro.length) out.push(prose(comments.intro), '')
  out.push('Keys:', '', keys.map(k => `[\`${k}\`](#${k.toLowerCase()})`).join(' · '), '')
  for (const key of keys) {
    const s = schema.properties?.[key]
    const before = comments.before.get(key)
    if (before) out.push(prose(before), '')
    out.push(`## ${key}`, '')
    const comment = comments.byPath.get(key)
    const what = comment ? prose(comment) : escape(s?.description ?? '')
    if (what) out.push(what, '')
    if (!s) {
      out.push('Not in the schema.', '')
      continue
    }
    const r = resolve(s, schema)
    const value = values[key]
    const fields = r.properties ?? (r.items ? resolve(r.items, schema).properties : undefined)
    const line = [`Type: ${typeOf(s, schema)}.`]
    if (value !== undefined && !(r.properties && value && typeof value === 'object' && Object.keys(value).length)) line.push(`Default: \`${flow(value)}\`.`)
    if (schema.required?.includes(key)) line.push('Required.')
    out.push(line.join(' '), '')
    if (fields && Object.keys(fields).length) {
      const required = r.items ? (resolve(r.items, schema).required ?? []) : []
      if (required.length) out.push(`Each entry needs ${required.map(k => `\`${k}\``).join(', ')}.`, '')
      out.push(table(rows(s, schema, [key], values, comments, false)), '')
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

export function current(): string {
  const schema = JSON.parse(readFileSync(join(root, 'chart', 'values.schema.json'), 'utf8')) as Schema
  const yaml = readFileSync(join(root, 'chart', 'values.yaml'), 'utf8')
  return generate(schema, yaml)
}

if (import.meta.main) {
  const text = current()
  if (process.argv.includes('--check')) {
    let now = ''
    try {
      now = readFileSync(OUT, 'utf8')
    } catch {}
    if (now !== text) {
      console.error('docs/values.md is stale: run bun scripts/values-doc.ts')
      process.exit(1)
    }
  } else {
    writeFileSync(OUT, text)
    console.error(`wrote ${OUT}`)
  }
}
