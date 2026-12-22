# Scenarios

Each `.yaml` file here is a short story: who is in the room, what they say, what the agents do.
`test/scenarios.test.ts` plays it on a fake Discord with the real harness behind each agent, and
writes down only what someone could see:

- the messages in the room, with reactions coming and going, and each agent's status line
- what each agent's session was handed, exactly as Claude Code gets it (the `<channel>` block)
- what each tool call answered
- the permission prompts the admins got

That transcript has to match the `.golden.txt` file next to the scenario. Nothing in a scenario
refers to the harness's insides, so a refactor that changes no visible behaviour leaves every
golden file as it is. A change that is meant to change what people or agents see shows up as a
diff in the golden files, and reading that diff is the review.

```sh
bun test test/scenarios.test.ts                    # check
UPDATE_GOLDEN=1 bun test test/scenarios.test.ts    # rewrite the golden files, then read the diff
```

A new scenario with no golden file yet writes one on its first run and fails, so a golden file that was never added can't pass unnoticed. Read it, `git add` it, and run again.

## Writing one

```yaml
about: One sentence on what this shows.
agents: [Ada, { Bo: design }]     # a name, or name: what it does (for the router)
people: { Sam: admin, Robin: member, Mallory: stranger }
channels: [general]               # the default
dms: [Sam]                        # Sam has a DM with every agent
router: true                      # agents are woken by a router whose answers are scripted
features: { handoff: true }        # anything from config.ts; the defaults are the harness's own
timing: { digestMs: 60000 }               # likewise
steps:
  - wake: [Ada]                   # the router's next answer
  - post: { by: Sam, in: general, text: "@Ada please check the build" }
  - wait: 2                       # seconds; every harness ticks once a second, as in production
  - call: { agent: Ada, tool: reply, args: { chat_id: general, text: "Green.", reply_to: m1 } }
```

Messages are `m1`, `m2`, … in the order they were posted, and you use those names in `reply_to`,
`message_id` and `on`. Channels go by name. A DM is `dm Sam and Ada`, or just `dm Sam` inside an
agent's own tool call. `@Name` in a text is a real mention.

Steps: `post`, `wait`, `call` (any tool the agent has, as in `agent.ts`), `react`, `edit`,
`delete`, `wake`, `state` (what the session host records the session doing: `working`
or `idle`), `stop` / `start` / `restart` (the harness goes down and comes back with its store),
`ask` (a permission prompt), `answer` (someone presses its button, maybe with a note) and `note` (a line for the reader). `test/kit.ts` has the details.

Time starts at 09:00 UTC on 2026-01-05 and moves only with `wait`, so a transcript is the same
on every run.
