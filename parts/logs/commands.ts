/**
 * What a shell command runs, and what it couldn't: the programs named in a Bash call, the nixpkgs
 * packages it asked for, and the programs a result says were not there. By eye, not by a shell: a
 * command that hides its programs in a variable or a script file isn't seen.
 */

/** Words that come before the program they run. */
const BEFORE = new Set(['sudo', 'time', 'exec', 'nohup', 'setsid', 'command', 'env', 'xargs', 'nice', 'timeout', 'then', 'do', 'else', 'if', 'elif', 'while', 'until', '!', '{', 'builtin'])
/** The shell's own words, which aren't programs. */
const SHELL = new Set(['', 'fi', 'done', 'esac', 'for', 'case', 'in', 'function', '}', 'cd', 'export', 'set', 'unset', 'local', 'read', 'shift', 'return', 'exit', 'source', '.', ':', '[', '[[', 'test', 'true', 'false', 'wait', 'trap', 'eval', 'declare', 'break', 'continue', 'select', 'shopt', 'alias', 'umask', 'ulimit'])

/** The command with its heredocs' bodies taken out: they are data, not commands. */
function withoutHeredocs(command: string): string {
  const kept: string[] = []
  const ends: string[] = []
  for (const line of command.split('\n')) {
    if (ends.length) {
      if (line.trim() === ends[0]) ends.shift()
      continue
    }
    kept.push(line)
    for (const m of line.matchAll(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1/g)) ends.push(m[2]!)
  }
  return kept.join('\n')
}

/** The simple commands in a line: cut at | ; & newlines, $( and backticks, outside quotes. */
function simpleCommands(command: string): string[][] {
  const out: string[][] = []
  let words: string[] = []
  let word = ''
  let quote = ''
  const endWord = () => {
    if (word) words.push(word)
    word = ''
  }
  const end = () => {
    endWord()
    if (words.length) out.push(words)
    words = []
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (quote === "'") {
      if (c === "'") quote = ''
      else word += c
    } else if (c === '\\') {
      if (command[i + 1] !== '\n') word += command[i + 1] ?? ''
      i++
    } else if (c === '$' && command[i + 1] === '(') {
      end()
      i++
      // what follows runs as a command of its own, also inside double quotes
      quote = ''
    } else if (quote === '"') {
      if (c === '"') quote = ''
      else word += c
    } else if (c === "'" || c === '"') quote = c
    else if (c === '#' && !word) while (i + 1 < command.length && command[i + 1] !== '\n') i++
    else if (c === '&' && (command[i - 1] === '>' || command[i + 1] === '>')) word += c
    else if ('|;&\n`()'.includes(c)) end()
    else if (/\s/.test(c)) endWord()
    else word += c
  }
  end()
  return out
}

/** The programs a command runs, each once, in order (their names, without their folder). */
export function programsOf(command: string): string[] {
  const found = new Set<string>()
  for (const words of simpleCommands(withoutHeredocs(command))) {
    let i = 0
    while (i < words.length) {
      const w = words[i]!.replace(/^\/\S*\//, '')
      if (/^\w+\+?=/.test(w) || /^\d*[<>]/.test(w)) i++
      else if (BEFORE.has(w)) {
        i++
        // their own options, and timeout's time
        while (i < words.length && (words[i]!.startsWith('-') || (w === 'timeout' && /^\d+[smhd]?$/.test(words[i]!)))) i++
      } else break
    }
    const name = (words[i] ?? '').split('/').pop()!
    if (SHELL.has(name) || !/^[A-Za-z0-9][\w.+-]*$/.test(name)) continue
    found.add(name)
    // the command `nix shell` runs
    const at = words.findIndex(w => w === '--command' || w === '-c')
    if (name === 'nix' && at > 0 && words[at + 1]) found.add(words[at + 1]!.split('/').pop()!)
  }
  return [...found].slice(0, 50)
}

/** The nixpkgs packages a command asks for (nix shell nixpkgs#jq, nix-shell -p jq). */
export function nixPackagesOf(command: string): string[] {
  const text = withoutHeredocs(command)
  const found = new Set([...text.matchAll(/\bnixpkgs(?:\/[\w.-]+)?#([\w.+-]+)/g)].map(m => m[1]!))
  for (const m of text.matchAll(/\bnix-shell\b[^\n;|&]*?\s-p((?:\s+[A-Za-z0-9][\w.+-]*)+)/g)) for (const p of m[1]!.trim().split(/\s+/)) found.add(p)
  return [...found]
}

const NAME = String.raw`([A-Za-z0-9][\w.+-]*)`
/** How shells and the programs that run others say a program isn't there; each at a line's start. */
const NOT_THERE = [
  // bash, and a script it runs: "/bin/bash: line 3: helm: command not found"
  new RegExp(String.raw`^\S+: (?:line \d+: )?${NAME}: command not found$`),
  // sh: "sh: 1: helm: not found"
  new RegExp(String.raw`^\S+: (?:line )?\d+: ${NAME}: not found$`),
  new RegExp(String.raw`^zsh:(?:\d+:)? command not found: ${NAME}$`),
  new RegExp(String.raw`^(?:/usr/bin/)?env: ['‘"]?${NAME}['’"]?: No such file or directory$`),
  new RegExp(String.raw`^(?:timeout|nohup|setsid|nice): failed to (?:run command|execute) ['‘"]?${NAME}['’"]?: No such file or directory$`),
  new RegExp(String.raw`^which: no ${NAME} in \(`),
  // Go and the container runtimes: exec: "socat": executable file not found in $PATH
  new RegExp(String.raw`^.*exec: "${NAME}": executable file not found in \$PATH`),
]

/** The programs a command's output says are missing, each once. */
export function missingIn(output: string): string[] {
  const found = new Set<string>()
  for (const line of output.split('\n')) {
    if (line.length > 500 || !/not found|No such file|no \S+ in \(/.test(line)) continue
    for (const pattern of NOT_THERE) {
      const name = pattern.exec(line.trim())?.[1]
      if (name) {
        found.add(name)
        break
      }
    }
  }
  return [...found].slice(0, 20)
}
