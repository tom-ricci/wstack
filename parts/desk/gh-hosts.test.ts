import { describe, expect, test } from 'bun:test'
import { withToken } from './gh-hosts.ts'

const parse = (text: string) => Bun.YAML.parse(text) as any

describe("the agent's token in gh's hosts.yml", () => {
  test('a new file: the agent signed in over https', () => {
    const { text, unreadable } = withToken(null, 'bot', 'ghp_a')
    expect(unreadable).toBe(false)
    expect(parse(text)).toEqual({ 'github.com': { users: { bot: { oauth_token: 'ghp_a' } }, git_protocol: 'https', user: 'bot', oauth_token: 'ghp_a' } })
  })

  test('other accounts and hosts stay; the agent becomes the active account', () => {
    const before = [
      'github.com:',
      '    users:',
      '        a-person:',
      '            oauth_token: gho_person',
      '    git_protocol: https',
      '    user: a-person',
      '    oauth_token: gho_person',
      'ghe.example.com:',
      '    user: someone',
      '    oauth_token: x',
      '',
    ].join('\n')
    const after = parse(withToken(before, 'bot', 'ghp_a').text)
    expect(after['github.com'].users).toEqual({ 'a-person': { oauth_token: 'gho_person' }, bot: { oauth_token: 'ghp_a' } })
    expect(after['github.com'].user).toBe('bot')
    expect(after['github.com'].oauth_token).toBe('ghp_a')
    expect(after['ghe.example.com']).toEqual({ user: 'someone', oauth_token: 'x' })
  })

  test("a file gh can't have written is reported, and replaced", () => {
    for (const bad of ['- a list\n', 'github.com: [unclosed\n']) {
      const { text, unreadable } = withToken(bad, 'bot', 'ghp_a')
      expect(unreadable).toBe(true)
      expect(parse(text)['github.com'].user).toBe('bot')
    }
  })
})
