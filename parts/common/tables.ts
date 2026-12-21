/**
 * Markdown tables, which Discord shows as raw pipes. A table narrow enough for a phone becomes an
 * aligned code block; a wider one becomes a PNG, drawn here (an SVG through resvg, with a bundled
 * monospace font, no browser), that the transport sends in a Components V2 message so it stays
 * between the text around it. The image's alt text holds the table as plain text.
 */

import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { chunk, MESSAGE_LIMIT } from './format.ts'
import type { Part } from './types.ts'

export type Align = 'left' | 'right' | 'center'
export type Table = { header: string[]; align: Align[]; rows: string[][] }
export type Segment = { text: string } | { table: Table; source: string }

/** One message to send: plain text, or text and images in order when parts is set. */
export type Outgoing = { text: string; parts?: Part[] }

/** Wider than this, a table is an image: a code block wraps on a phone well before 40 columns. */
export const CODE_WIDTH = 32
/** A cell wider than this wraps onto more lines in an image. */
const CELL_WIDTH = 30
/** Discord's limits for alt text and for images in one message. */
const ALT_LIMIT = 1024
const IMAGES_PER_MESSAGE = 10

const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

function cells(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  return s.split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'))
}

/** Markdown inside a cell, as a reader would see it rendered. */
export function plain(cell: string): string {
  return cell
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/(^|[^\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])/g, '$1$2')
    .replace(/(^|\W)_(?!\s)(.+?)(?<!\s)_(?!\w)/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
}

/**
 * Splits text into plain text and tables. Fenced code is left alone, since a table there is
 * meant to show as written.
 */
export function split(text: string): Segment[] {
  const lines = text.split('\n')
  const out: Segment[] = []
  let buffer: string[] = []
  let fence: string | null = null
  const flush = () => {
    if (buffer.length > 0) out.push({ text: buffer.join('\n') })
    buffer = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const opener = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      if (opener && opener[1]!.startsWith(fence)) fence = null
      buffer.push(line)
      continue
    }
    if (opener) {
      fence = opener[1]!
      buffer.push(line)
      continue
    }
    const next = lines[i + 1]
    if (line.includes('|') && next !== undefined && DELIMITER.test(next) && next.includes('-')) {
      const header = cells(line)
      const marks = cells(next)
      if (header.length === marks.length && (header.length > 1 || line.trim().startsWith('|'))) {
        const align = marks.map((m): Align => (m.startsWith(':') && m.endsWith(':') ? 'center' : m.endsWith(':') ? 'right' : 'left'))
        const rows: string[][] = []
        let j = i + 2
        for (; j < lines.length && lines[j]!.includes('|') && lines[j]!.trim() !== ''; j++) {
          const row = cells(lines[j]!)
          rows.push(header.map((_, k) => row[k] ?? ''))
        }
        flush()
        out.push({
          table: { header: header.map(plain), align, rows: rows.map(r => r.map(plain)) },
          source: lines.slice(i, j).join('\n'),
        })
        i = j - 1
        continue
      }
    }
    buffer.push(line)
  }
  flush()
  return out
}

/** Columns a character takes in a monospace font: two for wide East Asian characters and emoji. */
function charWidth(code: number): number {
  if ((code >= 0x300 && code <= 0x36f) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) return 0
  if (code < 0x1100) return 1
  if (
    (code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd)
  ) return 2
  return 1
}

export function width(text: string): number {
  let w = 0
  for (const ch of text) w += charWidth(ch.codePointAt(0)!)
  return w
}

function pad(text: string, to: number, align: Align): string {
  const room = to - width(text)
  if (room <= 0) return text
  if (align === 'right') return ' '.repeat(room) + text
  if (align === 'center') return ' '.repeat(Math.floor(room / 2)) + text + ' '.repeat(Math.ceil(room / 2))
  return text + ' '.repeat(room)
}

function columnWidths(table: Table): number[] {
  return table.header.map((h, k) => Math.max(1, width(h), ...table.rows.map(r => width(r[k]!))))
}

/** The table as aligned plain text, the way a code block shows it. */
export function textTable(table: Table): string {
  const widths = columnWidths(table)
  const line = (row: string[]) => row.map((c, k) => pad(c, widths[k]!, table.align[k]!)).join(' | ').trimEnd()
  return [line(table.header), widths.map(w => '-'.repeat(w)).join('-+-'), ...table.rows.map(line)].join('\n')
}

/** The table as a code block, or null when it is too wide for a phone. */
export function codeTable(table: Table, limit = CODE_WIDTH): string | null {
  const text = textTable(table)
  if (Math.max(...text.split('\n').map(width)) > limit) return null
  return '```\n' + text + '\n```'
}

function alt(table: Table): string {
  const text = textTable(table)
  return text.length <= ALT_LIMIT ? text : text.slice(0, ALT_LIMIT - 1) + '…'
}

// ---------------------------------------------------------------- drawing

/** Discord's own dark surfaces, so the image sits in a chat like an embed does. */
const COLORS = { background: '#2b2d31', header: '#1e1f22', stripe: '#313338', rule: '#3f4147', text: '#dbdee1', heading: '#f2f3f5' }
const FONT_SIZE = 15
const ADVANCE = 0.602 * FONT_SIZE
const LINE = 21
const PAD_X = 12
const PAD_Y = 8
const SCALE = 2

let ready: Promise<typeof import('@resvg/resvg-wasm')> | null = null
let fonts: Uint8Array[] = []

function renderer(): Promise<typeof import('@resvg/resvg-wasm')> {
  ready ??= (async () => {
    const resvg = await import('@resvg/resvg-wasm')
    await resvg.initWasm(readFileSync(Bun.resolveSync('@resvg/resvg-wasm/index_bg.wasm', import.meta.dir)))
    const dir = join(dirname(Bun.resolveSync('dejavu-fonts-ttf/package.json', import.meta.dir)), 'ttf')
    fonts = ['DejaVuSansMono.ttf', 'DejaVuSansMono-Bold.ttf'].map(f => readFileSync(join(dir, f)))
    return resvg
  })()
  ready.catch(() => (ready = null))
  return ready
}

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)
}

/** A cell's text in lines of at most CELL_WIDTH columns, broken at spaces where it can. */
function wrap(text: string, limit = CELL_WIDTH): string[] {
  if (width(text) <= limit) return [text]
  const out: string[] = []
  let line = ''
  for (const word of text.split(/(?<= )/)) {
    if (width(line + word.trimEnd()) <= limit) {
      line += word
      continue
    }
    if (line) out.push(line.trimEnd())
    line = ''
    let rest = word
    while (width(rest.trimEnd()) > limit) {
      let piece = ''
      for (const ch of rest) {
        if (width(piece + ch) > limit) break
        piece += ch
      }
      out.push(piece)
      rest = rest.slice(piece.length)
    }
    line = rest
  }
  if (line.trimEnd()) out.push(line.trimEnd())
  return out.length > 0 ? out : ['']
}

/** The table drawn as an SVG, sized in CSS pixels. */
export function svgTable(table: Table): { svg: string; width: number; height: number } {
  const header = table.header.map(c => wrap(c))
  const rows = table.rows.map(r => r.map(c => wrap(c)))
  const widths = table.header.map((_, k) => Math.max(1, ...[header, ...rows].map(r => Math.max(...r[k]!.map(width)))))
  const xs: number[] = []
  let x = 0
  for (const w of widths) {
    xs.push(x)
    x += w * ADVANCE + 2 * PAD_X
  }
  const total = Math.ceil(x)
  const parts: string[] = []
  let y = 0
  const draw = (row: string[][], index: number) => {
    const lines = Math.max(...row.map(c => c.length))
    const h = lines * LINE + 2 * PAD_Y
    const fill = index < 0 ? COLORS.header : index % 2 === 1 ? COLORS.stripe : null
    if (fill) parts.push(`<rect x="0" y="${y}" width="${total}" height="${h}" fill="${fill}"/>`)
    if (index >= 0) parts.push(`<rect x="0" y="${y}" width="${total}" height="1" fill="${COLORS.rule}"/>`)
    row.forEach((cell, k) => {
      const align = table.align[k]!
      const inner = widths[k]! * ADVANCE
      const anchor = align === 'right' ? 'end' : align === 'center' ? 'middle' : 'start'
      const tx = xs[k]! + PAD_X + (align === 'right' ? inner : align === 'center' ? inner / 2 : 0)
      cell.forEach((text, l) => {
        if (!text) return
        const ty = y + PAD_Y + l * LINE + LINE * 0.72
        parts.push(
          `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${anchor}" xml:space="preserve"` +
            (index < 0 ? ` font-weight="bold" fill="${COLORS.heading}"` : ` fill="${COLORS.text}"`) +
            `>${escapeXml(text)}</text>`,
        )
      })
    })
    y += h
  }
  draw(header, -1)
  rows.forEach((row, i) => draw(row, i))
  for (let k = 1; k < xs.length; k++) parts.push(`<rect x="${xs[k]!.toFixed(1)}" y="0" width="1" height="${y}" fill="${COLORS.rule}"/>`)
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${y}" viewBox="0 0 ${total} ${y}"` +
    ` font-family="DejaVu Sans Mono" font-size="${FONT_SIZE}">` +
    `<rect width="100%" height="100%" rx="6" fill="${COLORS.background}"/>${parts.join('')}</svg>`
  return { svg, width: total, height: y }
}

/** The table as a PNG, drawn at twice its size so it stays sharp when Discord scales it. */
export async function pngTable(table: Table): Promise<Uint8Array> {
  const resvg = await renderer()
  const { svg, width: w } = svgTable(table)
  const image = new resvg.Resvg(svg, {
    fitTo: { mode: 'width', value: w * SCALE },
    font: { fontBuffers: fonts, loadSystemFonts: false, defaultFontFamily: 'DejaVu Sans Mono', monospaceFamily: 'DejaVu Sans Mono' },
  })
  try {
    return image.render().asPng()
  } finally {
    image.free()
  }
}

// ---------------------------------------------------------------- messages

/**
 * Lays text out as the messages to send: each narrow table becomes a code block in the text, and
 * each wide one an image among the text around it. mentions turns names into mentions, on the
 * text only. With no wide tables, this is the old plain chunked text.
 */
export async function compose(
  text: string,
  mentions: (text: string) => string = t => t,
  options: { images?: boolean; draw?: (table: Table) => Promise<Uint8Array>; log?: (line: string) => void } = {},
): Promise<Outgoing[]> {
  const draw = options.draw ?? pngTable
  const items: Array<{ text: string } | { table: Table }> = []
  const addText = (t: string) => {
    const last = items[items.length - 1]
    if (last && 'text' in last) last.text += '\n' + t
    else items.push({ text: t })
  }
  for (const segment of split(text)) {
    if ('text' in segment) addText(segment.text)
    else {
      const code = codeTable(segment.table, options.images === false ? Infinity : CODE_WIDTH)
      if (code) addText(code)
      else items.push({ table: segment.table })
    }
  }
  if (!items.some(i => 'table' in i)) {
    const whole = items.map(i => ('text' in i ? i.text : '')).join('\n')
    return chunk(mentions(whole)).map(t => ({ text: t }))
  }

  const parts: Part[] = []
  let n = 0
  for (const item of items) {
    if ('text' in item) {
      // the blank lines around a table are the gap the image already leaves
      const trimmed = item.text.replace(/^\s*\n/, '').replace(/\n\s*$/, '')
      if (trimmed.trim()) parts.push({ text: mentions(trimmed) })
      continue
    }
    try {
      parts.push({ image: { name: `table-${++n}.png`, data: await draw(item.table), alt: alt(item.table) } })
    } catch (e) {
      options.log?.(`table could not be drawn, sent as text: ${e}`)
      const block = '```\n' + textTable(item.table) + '\n```'
      const last = parts[parts.length - 1]
      if (last && 'text' in last) last.text += '\n' + block
      else parts.push({ text: block })
    }
  }

  // group into messages: text up to Discord's limit, and no more than ten images, in each
  const out: Outgoing[] = []
  let current: Part[] = []
  let length = 0
  const close = () => {
    if (current.length === 0) return
    const images = current.some(p => 'image' in p)
    const plainText = current.map(p => ('text' in p ? p.text : `[table: ${p.image.name}]`)).join('\n')
    out.push(images ? { text: plainText, parts: current } : { text: plainText })
    current = []
    length = 0
  }
  for (const part of parts) {
    if ('image' in part) {
      if (current.filter(p => 'image' in p).length >= IMAGES_PER_MESSAGE) close()
      current.push(part)
      continue
    }
    for (const piece of chunk(part.text)) {
      if (length + piece.length > MESSAGE_LIMIT) close()
      current.push({ text: piece })
      length += piece.length
    }
  }
  close()
  return out
}
