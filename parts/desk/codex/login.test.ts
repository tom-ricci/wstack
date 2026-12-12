import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CodexLogin } from './login.ts'

// a stand-in for `codex login --device-auth`, as 0.177 prints it: a link and a code, then it ends
// once the person has typed the code on the page (here: after FAKE_WAIT ms, with FAKE_EXIT)
const fake = join(mkdtempSync(join(tmpdir(), 'codex-login-')), 'codex.ts')
writeFileSync(
  fake,
  `
const args = process.argv.slice(2)
if (args.join(' ') !== 'login --device-auth' || process.env.OPENAI_API_KEY) { console.log('wrong call: ' + args.join(' ')); process.exit(9) }
console.log('Welcome to Codex [v0.177.3]')
console.log('Follow these steps to sign in with ChatGPT using device code authorization:\\n')
console.log('1. Open this link in your browser and sign in to your account\\n   \\x1b[94mhttps://auth.openai.com/codex/device\\x1b[0m\\n')
console.log('2. Enter this one-time code (expires in 15 minutes)\\n   \\x1b[94mWQ4H-35VUX\\x1b[0m\\n')
await Bun.sleep(Number(process.env.FAKE_WAIT ?? 100))
if (process.env.FAKE_EXIT === '1') console.log('Error: device code expired')
else console.log('Successfully logged in')
process.exit(Number(process.env.FAKE_EXIT ?? 0))
`,
)

const logins: CodexLogin[] = []
afterEach(() => {
  logins.splice(0).forEach(l => l.stop())
  delete process.env.FAKE_WAIT
  delete process.env.FAKE_EXIT
})
const login = (codeWaitMs = 3000) => {
  const l = new CodexLogin({ command: [process.execPath, fake], codeWaitMs })
  logins.push(l)
  return l
}

describe("signing in a Codex agent with ChatGPT", () => {
  test('the link and the code to type there, then it finishes', async () => {
    process.env.OPENAI_API_KEY = 'a key the login must not see'
    const l = login()
    try {
      expect(await l.start()).toEqual({ url: 'https://auth.openai.com/codex/device', code: 'WQ4H-35VUX' })
    } finally {
      delete process.env.OPENAI_API_KEY
    }
    expect(await l.code('')).toEqual({ ok: true, message: 'signed in with ChatGPT' })
  })

  test('not done yet: say so, and wait again', async () => {
    process.env.FAKE_WAIT = '1500'
    const l = login(300)
    await l.start()
    expect(await l.code('')).toEqual({ ok: false, message: 'not signed in yet: enter the code on the page, then try again' })
    expect((await new Promise<{ ok: boolean }>(r => setTimeout(() => r(l.code('')), 1500))).ok).toBe(true)
  })

  test('a sign-in that ends without signing in', async () => {
    process.env.FAKE_EXIT = '1'
    const l = login()
    await l.start()
    const r = await l.code('')
    expect(r.ok).toBe(false)
    expect(r.message).toContain('device code expired')
  })

  test('nothing started', async () => {
    expect((await login().code('')).ok).toBe(false)
  })
})
