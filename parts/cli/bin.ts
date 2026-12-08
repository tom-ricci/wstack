#!/usr/bin/env node
// the wstack command: wstack.ts does the work, this only runs it (so tests can import wstack.ts)
import { main } from './wstack.ts'

main(process.argv.slice(2)).then(
  code => process.exit(code),
  e => {
    console.error(`wstack: ${(e as Error).stack ?? e}`)
    process.exit(1)
  },
)
