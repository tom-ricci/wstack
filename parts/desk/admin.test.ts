import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Login, loginExpiresAt, signingKey } from './admin.ts'

// a stand-in for `claude auth login` as it behaves without a terminal: a link, then a code on its input
const fake = join(mkdtempSync(join(tmpdir(), 'login-')), 'claude.ts')
writeFileSync(
  fake,
  `
const args = process.argv.slice(2)
if (args.join(' ') !== 'auth login' || process.env.CLAUDE_CODE_OAUTH_TOKEN) { console.log('wrong call: ' + args.join(' ')); process.exit(9) }
console.log('Opening browser to sign in…')
console.log("If the browser didn't open, visit: https://claude.example/oauth/authorize?code=true&state=abc")
process.stdout.write('Paste code here if prompted > ')
for await (const line of console) {
  if (line.trim() === 'good#code') { console.log('Login successful.'); process.exit(0) }
  if (line.trim() === 'crash') process.exit(1)
  process.stdout.write('Invalid code. Please make sure the full code was copied.\\nPaste code here if prompted > ')
}
`,
)

const logins: Login[] = []
afterEach(() => logins.splice(0).forEach(l => l.stop()))
const login = () => {
  const l = new Login({ command: [process.execPath, fake], codeWaitMs: 5000 })
  logins.push(l)
  return l
}

describe("signing in an agent's Claude Code", () => {
  test('the link to sign in at, then the code from its page', async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'a setup token the login must not see'
    const l = login()
    try {
      expect(await l.start()).toEqual({ url: 'https://claude.example/oauth/authorize?code=true&state=abc' })
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    }
    const wrong = await l.code('typo')
    expect(wrong.ok).toBe(false)
    expect(wrong.message).toContain('Invalid code')
    // a wrong code can be tried again
    expect(await l.code('good#code')).toEqual({ ok: true, message: 'Login successful.' })
    expect((await l.code('again')).message).toContain('no sign-in is waiting')
  }, 15_000)

  test('a login that ends without signing in says so', async () => {
    const l = login()
    await l.start()
    const r = await l.code('crash')
    expect(r.ok).toBe(false)
    expect(r.message).toContain('ended without signing in')
  }, 15_000)

  test('no code before a login is started', async () => {
    expect((await login().code('x')).ok).toBe(false)
  })
})

describe('when the login runs out', () => {
  // `claude auth status` as it answers: JSON, and exit code 1 when signed out
  const status = (answer: string, code = 0) => {
    const file = join(mkdtempSync(join(tmpdir(), 'status-')), 'claude.ts')
    writeFileSync(file, `if (process.argv.slice(2).join(' ') !== 'auth status') process.exit(9)\nconsole.log(${JSON.stringify(answer)})\nprocess.exit(${code})\n`)
    return [process.execPath, file]
  }

  test('its date, or null for one without: a token, signed out, a version that does not say', async () => {
    expect(await loginExpiresAt(status('{"loggedIn":true,"authMethod":"claude.ai","loginExpiresAt":"2027-01-20T00:49:36.243Z"}'))).toBe(Date.UTC(2027, 0, 20, 0, 49, 36, 243))
    expect(await loginExpiresAt(status('{"loggedIn":true,"authMethod":"oauth_token","loginExpiresAt":null}'))).toBeNull()
    expect(await loginExpiresAt(status('{"loggedIn":false,"authMethod":"none","loginExpiresAt":null}', 1))).toBeNull()
    expect(await loginExpiresAt(status('{"loggedIn":true}'))).toBeNull()
  })

  test('an answer that is no JSON is an error, not "no date"', async () => {
    await expect(loginExpiresAt(status('unknown command'))).rejects.toThrow()
  })
})

describe('the signing key', () => {
  test('read from the home, or null before there is one', () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'))
    expect(signingKey(home)).toBeNull()
    mkdirSync(join(home, '.ssh'))
    writeFileSync(join(home, '.ssh', 'signing_ed25519.pub'), 'ssh-ed25519 AAAAC3Nza ada@example.com\n')
    expect(signingKey(home)).toBe('ssh-ed25519 AAAAC3Nza ada@example.com')
  })
})
