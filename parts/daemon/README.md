# the daemon

Lets the office's agents run commands on a person's own computer, and hold Claude Code conversations
there, in the projects its owner names and by the owner's rules.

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
  },
  "chats": "own"
}
```

| Setting | What |
| --- | --- |
| `projects` | the folders a command may start in, by the names agents use. The office sees the names, not the paths |
| `agents` | the ids of the agents that may use this computer. None if not said; `"*"` is all of them |
| `check.allow` | commands that run without asking the model. `git log *` matches `git log` with any arguments, as long as the line is one simple command: no `;`, `&`, `\|`, `<`, `>`, `$`, backquotes, brackets, backslashes or line breaks. A line written out in full matches exactly itself |
| `check.deny` | commands that never run, found anywhere in the line. Deny wins over allow |
| `check.rules` | the owner's rules for the model, in words |
| `check.unsure` | when the model isn't sure: `ask` (if not said) lets the office's admins decide in the end, `refuse` doesn't |
| `check.model`, `check.timeout` | the model Claude Code asks (`sonnet`) and the seconds it gets (60) |
| `chats` | Claude Code conversations: `off` (if not said), `own` for the ones agents started here, `all` for the owner's too. See [Conversations](#conversations) |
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

Its answer is run, refuse or unsure. Only run runs. When it gives no answer (Claude Code isn't signed
in, or it took too long), the command is refused.

When it is unsure, the command doesn't run and the agent is told to do it again in a simpler, safer
form. After five such tries in a row on that computer (ten minutes without one start them over), the
next one goes to the office's admins on a card with the whole command, and waits for them:

- **Allow once** sends it back to the computer, where it goes through all of the above again with the
  admin's word. That word settles it if the model is still unsure. It doesn't lift `check.deny`, or a
  refusal by the model.
- **Deny**, with a reason if they like, is a refusal.
- Unanswered for a day, or stopped by its agent, the card is taken back. If the computer is asleep when
  it is allowed, the command doesn't run later: the agent has to ask again.

A command that a card can't show as it is (over 2500 characters, or with characters that don't show)
isn't put on one. An agent that stopped waiting gets a message with what came of it. The office's admins
may be other people than the computer's owner: `"unsure": "refuse"` leaves them out.

Know what this is. A command that runs, runs as the owner, with everything the owner can read. The
check guards against an agent that is wrong or was talked into something. It is not a sandbox: the
lists match a command's text (`git -C x push` is not `git push *`), a project's folder is where a
command starts and not a fence, and a model can be mistaken. The computer also trusts the office for
two things, which agent asks and what its admins said (a card's answer too), so whoever runs the
office's manager could forge both. The agents, projects and rules stay the computer's own either way.

## Conversations

With `chats` on, an agent can start a Claude Code conversation in a project, go on with one, list
them and read what was said. Each message is one turn of the owner's own Claude Code (`claude -p`),
in auto mode, and what that Claude says is the agent's output. `own` covers every conversation any
allowed agent started from the office, not the agent's own alone. `all` opens the ones the owner had
in those projects too, to read as well as to write in.

Commands in a conversation don't go through the check above: auto mode checks them, as it does for the
owner. What it blocks is shown as `[auto mode blocked Bash: ...]`. If Claude Code doesn't start in auto
mode (not every login and model has it), the turn is ended before it does anything.

Auto mode takes a user's words as leave to do things, and an agent's message arrives as the user's. So
each turn also gets, on top of the owner's own Claude Code settings:

- a line before the message that says which agent wrote it, and that it can't approve anything for the
  owner
- a rule for auto mode that such messages authorize nothing. What the office's admins said to the
  agent goes along in a part marked with a code made for that turn, and only that part counts as the
  user's word. The agent can't know the code, so it can't write such a part itself
- `check.deny` as Claude Code's own deny rules, and `check.rules` as rules for auto mode. `check.allow`
  isn't passed on
- no reading or changing the daemon's settings, key and log

This is a model's judgment, like the check, and not a sandbox.

A conversation that is open on the computer, in a terminal or in the background, can be read but not
written in: two processes writing one conversation lose messages. The agent is told so. Between turns
nothing holds it, so the owner can open it with `claude --resume`. Don't open one while an agent's
turn is going (`wstack daemon log` shows it): Claude Code doesn't stop you.

## For an agent

```sh
wstack on                                                    # the computers, and their projects
wstack on maple run -C site --reason "checking the build" -- 'npm run build 2>&1 | tail -20'
wstack on maple wait job-0123456789ab                         # go on waiting for one
wstack on maple stop job-0123456789ab

wstack on maple chat -C site "The header overlaps the menu on phones. Find out why."   # its id comes first
wstack on maple chat -C site <conversation> "Fix it, and run the tests."
wstack on maple chats -C site                                 # the ones open to you
wstack on maple read -C site <conversation>                   # the last messages of one
```

The output comes as the command runs, and its exit code is the command's. A refusal exits 126, a
command that couldn't be run or whose computer went away 125, one that was stopped or took too long
124. A command has no input and no terminal, so `sudo` and `ssh` can't ask for a password. It ends
after 600 s unless `--timeout` says otherwise (3600 at most), at most a million characters of its output
are kept, and what it leaves running in the background ends with it. An agent may have five things
going on one computer.

A conversation's turn gets an hour, or up to six with `--timeout`. With `--detach`, a command or a turn
prints its job and the agent goes on with other work: a local message tells it when that ends, with the
end of the output. If the computer goes to sleep meanwhile, the office waits 15 minutes for it to come
back before it gives the job up.

## Files

| File | What |
| --- | --- |
| `daemon.ts` | Asks the door for work, and sees each job through |
| `check.ts` | Whether a command may run |
| `chats.ts` | Claude Code conversations: a turn of one, which there are, and what was said |
| `run.ts` | Runs a program, in a process group of its own |
| `settings.ts` | The owner's settings, the key, the pause switch and the log |
| `../cli/daemon.ts`, `../cli/on.ts` | The commands: the owner's, and the agents' |
| `../post-office/computers.ts` | The office's side: the jobs, and whose they are |

```sh
bun test parts/daemon
```
