#!/usr/bin/env node
// the sb command: src/cli.ts does the work, this only runs it (so tests can import cli.ts)
import { main } from './cli.ts'

main(process.argv.slice(2)).then(
  code => process.exit(code),
  e => {
    console.error(`sb: ${(e as Error).stack ?? e}`)
    process.exit(1)
  },
)
