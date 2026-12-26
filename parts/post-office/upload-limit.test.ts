import { describe, expect, test } from 'bun:test'
import { checkUpload, uploadLimit } from './discord.ts'

const MB = 1024 * 1024

describe('the largest file a bot may send', () => {
  test('20 MB in a DM and in a server, more in one boosted to level 2 or 3', () => {
    expect(uploadLimit(null)).toBe(20 * MB)
    expect([0, 1, 2, 3].map(premiumTier => uploadLimit({ premiumTier }) / MB)).toEqual([20, 20, 50, 100])
  })

  test('each file counts by itself, and the one over it is named with both sizes', () => {
    const fits = { name: 'cover.jpg', size: 20 * MB }
    expect(() => checkUpload([fits, fits], uploadLimit())).not.toThrow()
    expect(() => checkUpload([fits, { name: 'film.mp4', size: 20 * MB + 1 }], uploadLimit())).toThrow(
      'file too large: film.mp4 is 20.1 MB, and Discord takes at most 20 MB (20971520 bytes) a file here',
    )
  })
})
