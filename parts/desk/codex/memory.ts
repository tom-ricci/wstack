/**
 * A Codex agent's memory, kept the way a Claude agent's is: one file per fact in a folder of its
 * own (~/memory), and an index, MEMORY.md, that the session is given at every start (by the
 * SessionStart hook, hook.ts). Codex's own Memories feature stays off: the memory is the agent's,
 * in files it reads and writes.
 */

import { readFileSync } from 'fs'
import { join } from 'path'

/** Where the memory is. */
export const memoryDir = (home = process.env.HOME ?? '') => join(home, 'memory')

/** The index is cut here, so a long one doesn't crowd out the conversation. */
const INDEX_MAX = 25_000

/** What the session is told: how to keep its memory, and the index as it is now. */
export function memoryContext(home = process.env.HOME ?? ''): string {
  const dir = memoryDir(home)
  let index = ''
  try {
    index = readFileSync(join(dir, 'MEMORY.md'), 'utf8')
  } catch {}
  if (index.length > INDEX_MAX) index = `${index.slice(0, INDEX_MAX)}\n… (cut: MEMORY.md is ${index.length} characters; keep it to one short line per memory)`
  return `# Memory

You have a memory that lasts across conversations, in ${dir}. Each memory is one file holding one fact, with frontmatter:

\`\`\`markdown
---
name: <short-kebab-case-slug>
description: <one-line summary, used to decide relevance later>
metadata:
  type: user | feedback | project | reference
---

<the fact; for feedback and project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
\`\`\`

user: who the people you work with are and what they prefer. feedback: guidance you were given on how to work, corrections and confirmed approaches, with the why. project: ongoing work, goals and constraints that the code and git history don't hold; write dates as absolute dates. reference: pointers to things elsewhere (URLs, dashboards, tickets).

After writing a memory, add a one-line pointer to ${join(dir, 'MEMORY.md')}: \`- [Title](file.md) — hook\`. MEMORY.md is the index you are given at every start: one line per memory, never the memory itself. Before saving, look for a memory that already covers it and update that one instead; delete memories that turn out to be wrong. Don't save what the repository already records, or what only matters to this conversation. Memories are background from when they were written: check that a file, function or flag a memory names still exists before relying on it.

## MEMORY.md
${index.trim() ? `\n${index.trim()}` : '\n(empty: you have no memories yet)'}`
}
