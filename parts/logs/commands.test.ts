import { describe, expect, test } from 'bun:test'
import { missingIn, nixPackagesOf, programsOf } from './commands.ts'

describe('the programs a command runs', () => {
  const cases: [string, string[]][] = [
    ['ls -la | grep foo && rg bar', ['ls', 'grep', 'rg']],
    ['cd ~/desk; A=1 B="x y" bun test 2>&1 | tail -5', ['bun', 'tail']],
    ['/usr/bin/env FOO=1 timeout 60 python3 x.py', ['python3']],
    ['echo "a; rm -rf b | c"', ['echo']],
    ["git commit -m 'fix; ls'", ['git']],
    ['x=$(helm version) && echo "$(date +%s)"', ['helm', 'echo', 'date']],
    ['for f in *.ts; do wc -l $f; done', ['wc']],
    ["cat > a.py <<'E'\nimport os; os.system('ffmpeg')\nE\npython3 a.py", ['cat', 'python3']],
    ['nix shell nixpkgs#jq nixpkgs#helm --command jq .', ['nix', 'jq']],
    ['# a comment | not run\nls', ['ls']],
    ['if [ -f x ]; then sudo -n cp x y; fi', ['cp']],
    ['$TOOL run', []],
    ['', []],
  ]
  for (const [command, programs] of cases) test(JSON.stringify(command), () => expect(programsOf(command)).toEqual(programs))

  test('the packages it asks nixpkgs for', () => {
    expect(nixPackagesOf('nix shell nixpkgs#jq nixpkgs/nixos-unstable#ripgrep --command jq')).toEqual(['jq', 'ripgrep'])
    expect(nixPackagesOf('nix-shell -p socat gnused --run "socat -V"')).toEqual(['socat', 'gnused'])
    expect(nixPackagesOf('ls')).toEqual([])
  })
})

describe('the programs that were not there', () => {
  test('as each shell and runner says it', () => {
    const said = [
      '/bin/bash: line 3: helm: command not found',
      'bash: socat: command not found',
      './build.sh: line 12: jq: command not found',
      'sh: 1: node: not found',
      'zsh: command not found: bc',
      "env: 'python': No such file or directory",
      '/usr/bin/env: ‘ruby’: No such file or directory',
      'timeout: failed to run command ‘ffmpeg’: No such file or directory',
      'which: no k9s in (/usr/bin:/bin)',
      'OCI runtime exec failed: exec failed: unable to start container process: exec: "ps": executable file not found in $PATH: unknown',
    ]
    expect(missingIn(said.join('\n'))).toEqual(['helm', 'socat', 'jq', 'node', 'bc', 'python', 'ruby', 'ffmpeg', 'k9s', 'ps'])
  })

  test('but not what only looks like it', () => {
    expect(missingIn(['404 page not found', 'error: package foo not found', 'cat: notes.txt: No such file or directory', 'the log said "bash: helm: command not found" yesterday', 'src/a.ts:3: // jq: command not found'].join('\n'))).toEqual([])
  })
})
