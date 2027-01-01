# The live suite

The [scenarios](../scenarios/) check the office's rules with scripted agents. This checks what the
rules are for: with real agents and the real router, does the right agent answer, and only that one?

```sh
bun parts/post-office/test/live/live.ts                             # one case of each family
bun parts/post-office/test/live/live.ts --each 5 --only burst       # five of one family
bun parts/post-office/test/live/live.ts --list                      # only print the cases
```

It starts a post office over a Discord in memory, the router, and a desk with a real Claude Code
session for each of three agents: Ada (backend), Ben (design) and Cleo (operations). Then it posts
each case as a person, in a thread of its own, waits until nobody has anything left to do, and
scores who replied and what they said.

**It isn't part of `bun test` or CI**, since every case uses the plan of whoever is signed in to
`claude` on this machine. The ten cases of `--seed 2` took three minutes: over 30 router decisions
($0.58 on Sonnet) and 66 requests by the agents (on Haiku: 5.5 million tokens read from the cache,
70,000 written to it, 8,500 written out).

## The cases

Each family in [cases.ts](cases.ts) is one habit of people in a chat: a question for nobody in
particular, a bare greeting, "everyone" sent as an afterthought, "the same for all of you" after one
agent was asked, one question over three messages, a question and then the reason for it, a
correction, a follow-up that names nobody, more of what one of two agents was asked, something only
one agent was told. `--seed` makes others, and the same seed always makes the same ones, so a change
can be compared with what was there before it:

```sh
bun parts/post-office/test/live/live.ts --each 5 --out before.jsonl
bun parts/post-office/test/live/live.ts --each 5 --out after.jsonl      # with the change
```

To add a family, add a function to `FAMILIES`. `wstack-logs sweep` finds habits worth one in an
office's own logs ([how](../../../logs/README.md#test-cases-from-what-happened)).

## Reading a run

Each case is a line of the output file, with the replies and every decision of the router with its
reason. That is where to look when a case is `BAD`. Models vary, so one bad case says little: run
its family again with a larger `--each` before changing anything. The command fails only when the
office itself didn't work, never because of a score.

`--model` and `--router` pick the models, and `--timing '{"quietMs": 60000}'` sets the office's timing.

The agents run on this machine as you do, with your own Claude Code settings and instructions
(`~/.claude`, and any managed ones), and in auto mode; a permission card is refused. If your
instructions give the agent a name, a reply may use that name. It is scored by who sent it.
