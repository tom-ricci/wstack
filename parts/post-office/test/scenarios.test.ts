/**
 * Runs every scenario in test/scenarios and checks its transcript against the golden file next to
 * it. After a change that is meant to change what people or agents see, rewrite the golden files
 * with `UPDATE_GOLDEN=1 bun test test/scenarios.test.ts` and read the diff: it is the change, as
 * they will see it.
 */

import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { run, type Scenario } from './kit.ts'

const dir = join(import.meta.dir, 'scenarios')
const update = !!process.env.UPDATE_GOLDEN

for (const file of readdirSync(dir).filter(f => f.endsWith('.yaml')).sort()) {
  test(file.replace(/\.yaml$/, ''), async () => {
    const scenario = Bun.YAML.parse(readFileSync(join(dir, file), 'utf8')) as Scenario
    const transcript = await run(scenario)
    const golden = join(dir, file.replace(/\.yaml$/, '.golden.txt'))
    if (update) return writeFileSync(golden, transcript)
    if (!existsSync(golden)) {
      // written so it can be read, but a scenario with nothing to check against does not pass
      writeFileSync(golden, transcript)
      throw new Error(`${file} had no golden file; one was written. Read it, git add it, and run again`)
    }
    expect(transcript).toBe(readFileSync(golden, 'utf8'))
  }, 60_000)
}
