# the daemon

Lets the office's agents run commands on a person's own computer, in the projects its owner names
and by the owner's rules.

```
agent                    post office                front door            the computer
-----                    -----------                ----------            ------------
wstack on maple run … ► who asks, what the   ► ◄ asks for work ◄──── wstack daemon
                         admins said lately                               checks it, runs it
output, exit code ◄──────────────────────────────────────────────── says what came of it
```

The daemon calls out to the office's [front door](../front-door/README.md) and asks for work, so the
computer opens no port. A computer that sleeps is away: a command for it is refused at once, and
nothing asked before it left starts when it is back.

## Setting it up

An admin makes the computer a key: `wstack door keys add maple --computer` (or `frontDoor.computers`
in the chart, by hash). Then, on the computer, with Node 18+ and Claude Code signed in:

```sh
wstack daemon authenticate <key> --url http://<door>
wstack daemon status            # the settings it goes by, and whether the office knows the key
wstack daemon                   # runs it, in the foreground: give it to a service manager
```

`~/.config/wstack/daemon.json` is the owner's. The daemon reads it as it starts and never writes it,
so it can come from dotfiles:

```json
{
  "projects": { "site": "~/code/site" },
  "agents": ["ada"],
  "check": {
    "allow": ["git status", "git log *"],
    "deny": ["git push *"],
    "rules": "Never touch the staging server."
  }
}
```

| Setting | What |
| --- | --- |
| `projects` | the folders a command may start in, by the names agents use. The office sees the names, not the paths |
| `agents` | the ids of the agents that may use this computer. None if not said; `"*"` is all of them |
| `check.allow` | commands that run without asking the model. `git log *` matches `git log` with any arguments, as long as the line is one simple command: no `;`, `&`, `\|`, `<`, `>`, `$`, backquotes, brackets, backslashes or line breaks. A line written out in full matches exactly itself |
| `check.deny` | commands that never run, found anywhere in the line. Deny wins over allow |
| `check.rules` | the owner's rules for the model, in words |
| `check.model`, `check.timeout` | the model Claude Code asks (`sonnet`) and the seconds it gets (60) |
| `url`, `keyFile` | the door, and a file with the key, when they come from somewhere other than `authenticate` |

`wstack daemon pause` ends what runs and lets nothing new run until `wstack daemon resume`.
`wstack daemon log` shows what each agent asked for, what was decided and why, and how it ended. The
log is on the computer (`~/.local/state/wstack/daemon/log.jsonl`), whatever the office keeps.

## The check

What is neither denied nor allowed goes to a model, through the owner's own Claude Code (`claude -p`
with no tools, settings, hooks or MCP servers). It goes by the rules of Claude Code's auto mode
(`claude auto-mode config`) and the owner's own. It sees the command, the folder, which agent asks,
the agent's reason, marked as a claim, and what the office's admins said to that agent in the last
day, from the post office's own record. Only the admins' words can authorize something.

Its answer is run, refuse or unsure. Only run runs. When it is unsure or gives no answer (Claude Code
isn't signed in, or it took too long), the command is refused, and the agent is told to ask the owner.

Know what this is. A command that runs, runs as the owner, with everything the owner can read. The
check guards against an agent that is wrong or was talked into something. It is not a sandbox: the
lists match a command's text (`git -C x push` is not `git push *`), a project's folder is where a
command starts and not a fence, and a model can be mistaken. The computer also trusts the office for
two things, which agent asks and what its admins said, so whoever runs the office's manager could
forge both. The agents, projects and rules stay the computer's own either way.

## For an agent

```sh
wstack on                                                    # the computers, and their projects
wstack on maple run -C site --reason "checking the build" -- 'npm run build 2>&1 | tail -20'
wstack on maple wait job-0123456789ab                         # go on waiting for one
wstack on maple stop job-0123456789ab
```

The output comes as the command runs, and its exit code is the command's. A refusal exits 126, a
command that couldn't be run or whose computer went away 125, one that was stopped or took too long
124. A command has no input and no terminal, so `sudo` and `ssh` can't ask for a password. It ends
after 600 s unless `--timeout` says otherwise (3600 at most), at most a million characters of its output
are kept, and what it leaves running in the background ends with it. An agent may have five going on
one computer.

## Files

| File | What |
| --- | --- |
| `daemon.ts` | Asks the door for work, and sees each job through |
| `check.ts` | Whether a command may run |
| `run.ts` | Runs one, in a process group of its own |
| `settings.ts` | The owner's settings, the key, the pause switch and the log |
| `../cli/daemon.ts`, `../cli/on.ts` | The commands: the owner's, and the agents' |
| `../post-office/computers.ts` | The office's side: the jobs, and whose they are |

```sh
bun test parts/daemon
```
