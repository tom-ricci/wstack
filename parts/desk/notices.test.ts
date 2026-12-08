import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { decideNotices, markPlannedExit, patchNotes, startNotices } from './notices.ts'

describe('which notices a start gets', () => {
  const seen = { version: '1.0.0', bootId: 'boot-1' }

  test('the first start says nothing', () => {
    expect(decideNotices(null, seen, false)).toEqual([])
  })

  test('nothing changed and the desk chose to exit: nothing', () => {
    expect(decideNotices(seen, seen, true)).toEqual([])
  })

  test('nothing changed and the desk did not choose it: "You were restarted"', () => {
    expect(decideNotices(seen, seen, false)).toEqual([expect.stringMatching(/^You were restarted/)])
  })

  test('a new boot id: the machine restarted (and not also "You were restarted")', () => {
    const out = decideNotices(seen, { ...seen, bootId: 'boot-2' }, false)
    expect(out).toEqual([expect.stringMatching(/^Your machine restarted/)])
  })

  test('a new version: the office was updated, with its patch notes when there are some', () => {
    expect(decideNotices(seen, { ...seen, version: '1.1.0' }, false)).toEqual(['The office was updated to 1.1.0.'])
    expect(decideNotices(seen, { ...seen, version: '1.1.0' }, true, '## 1.1.0\n- faster')).toEqual(['The office was updated to 1.1.0:\n\n## 1.1.0\n- faster'])
  })

  test('both at once: both notices', () => {
    const out = decideNotices(seen, { version: '1.1.0', bootId: 'boot-2' }, false)
    expect(out.length).toBe(2)
    expect(out[0]).toStartWith('The office was updated to 1.1.0')
    expect(out[1]).toStartWith('Your machine restarted')
  })

  test('what was not known before (no version given then) is no change', () => {
    expect(decideNotices({ bootId: 'boot-1' }, seen, true)).toEqual([])
    expect(decideNotices(seen, { bootId: 'boot-1' }, true)).toEqual([])
  })
})

describe('patch notes out of a changelog', () => {
  const changelog = ['# Changelog', '', '## [1.2.0] - 2027-02-01', '- two', '', '## 1.1.0', '- one', '### Fixed', '- a bug', '', '## v1.0.0', '- first', ''].join('\n')

  test("one version's notes", () => {
    expect(patchNotes(changelog, '1.1.0', '1.0.0')).toBe('## 1.1.0\n- one\n### Fixed\n- a bug')
  })

  test('the versions skipped in between come along', () => {
    expect(patchNotes(changelog, '1.2.0', '1.0.0')).toBe('## [1.2.0] - 2027-02-01\n- two\n\n## 1.1.0\n- one\n### Fixed\n- a bug')
  })

  test('with the version seen last not in the changelog, only the new one', () => {
    expect(patchNotes(changelog, '1.2.0', '0.9.0')).toBe('## [1.2.0] - 2027-02-01\n- two')
    expect(patchNotes(changelog, '1.0.0')).toBe('## v1.0.0\n- first')
  })

  test('a version the changelog lacks has none', () => {
    expect(patchNotes(changelog, '2.0.0', '1.2.0')).toBeNull()
  })

  test('long notes are cut', () => {
    const long = `## 1.0.0\n${'- a line of notes\n'.repeat(200)}`
    const notes = patchNotes(long, '1.0.0')!
    expect(notes.length).toBeLessThan(1600)
    expect(notes).toEndWith('(more in the changelog)')
  })
})

describe('the notices at a start, from the state dir', () => {
  function office() {
    const dir = mkdtempSync(join(tmpdir(), 'notices-'))
    const bootIdFile = join(dir, 'boot_id')
    const changelog = join(dir, 'CHANGELOG.md')
    writeFileSync(bootIdFile, 'boot-1\n')
    writeFileSync(changelog, '## 1.1.0\n- new things\n\n## 1.0.0\n- first\n')
    const start = (version?: string) => startNotices({ stateDir: dir, version, bootIdFile, changelog })
    return { dir, bootIdFile, start }
  }

  test('remembers what it saw, and tells what changed since', () => {
    const { dir, bootIdFile, start } = office()
    expect(start('1.0.0')).toEqual([])
    expect(JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'))).toEqual({ version: '1.0.0', bootId: 'boot-1' })
    // killed (no planned exit): restarted
    expect(start('1.0.0')).toEqual([expect.stringMatching(/^You were restarted/)])
    // the desk's own exit: nothing, and the marker is used up
    markPlannedExit(dir)
    expect(start('1.0.0')).toEqual([])
    expect(existsSync(join(dir, 'planned-exit'))).toBe(false)
    // an upgrade, with the notes from the image's changelog
    expect(start('1.1.0')).toEqual(['The office was updated to 1.1.0:\n\n## 1.1.0\n- new things'])
    // a reboot
    writeFileSync(bootIdFile, 'boot-2\n')
    expect(start('1.1.0')).toEqual([expect.stringMatching(/^Your machine restarted/)])
  })

  test('without a version (run by hand) the version seen last is kept', () => {
    const { dir, start } = office()
    start('1.0.0')
    markPlannedExit(dir)
    expect(start(undefined)).toEqual([])
    expect(JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8')).version).toBe('1.0.0')
  })
})
