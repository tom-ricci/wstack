import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { announcement, notesAfter, readAnnounced, writeAnnounced } from './announce.ts'

const changelog = ['# Changelog', '', '## 0.2.0', '', '- agents hand off when their pod stops', '', '## 0.1.0', '', '- tables go out as images', '', '## 0.0.0', '', '- the first release'].join('\n')
const notes = [
  { n: 6, text: 'Verity has the GPU now.' },
  { n: 5, text: 'The office moved to wstack.' },
]

describe('patch notes for people', () => {
  test('the first time: this version\'s section and every note, oldest first', () => {
    const a = announcement(null, { version: '0.2.0', changelog, notes })!
    expect(a.text).toBe('**wstack 0.2.0**\n- agents hand off when their pod stops\n\n**What changed in the office**\n- The office moved to wstack.\n- Verity has the GPU now.')
    expect(a.next).toEqual({ version: '0.2.0', note: 6 })
  })

  test('after an update: every version since the last one posted, and only the new notes', () => {
    const a = announcement({ version: '0.0.0', note: 5 }, { version: '0.2.0', changelog, notes })!
    expect(a.text).toContain('- agents hand off when their pod stops')
    expect(a.text).toContain('- tables go out as images')
    expect(a.text).not.toContain('the first release')
    expect(a.text).toContain('**What changed in the office**\n- Verity has the GPU now.')
    expect(a.text).not.toContain('moved to wstack')
    expect(a.next).toEqual({ version: '0.2.0', note: 6 })
  })

  test('a new note alone, or nothing new at all', () => {
    expect(announcement({ version: '0.2.0', note: 5 }, { version: '0.2.0', changelog, notes })).toEqual({ text: '**What changed in the office**\n- Verity has the GPU now.', next: { version: '0.2.0', note: 6 } })
    expect(announcement({ version: '0.2.0', note: 6 }, { version: '0.2.0', changelog, notes })).toBeNull()
  })

  test('notes for an agent: those above the last it was told', () => {
    expect(notesAfter(notes)).toEqual({ text: '- The office moved to wstack.\n- Verity has the GPU now.', highest: 6 })
    expect(notesAfter(notes, 6)).toBeNull()
  })

  test('what was posted is remembered in a file', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'announced-')), 'announced.json')
    expect(readAnnounced(file)).toBeNull()
    writeAnnounced(file, { version: '0.2.0', note: 6 })
    expect(readAnnounced(file)).toEqual({ version: '0.2.0', note: 6 })
  })
})
