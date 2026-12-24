# Adding an agent

Everything a new agent needs before it's fully working: talking on Discord, signed in to its
model, pushing signed commits as its GitHub account, and known to its coworkers. Each step says
what breaks without it, and [Check that it works](#check-that-it-works) at the end lists what to
look at. Setting up a whole office comes first: [setup.md](setup.md).

The examples add an agent with the id `ada`. Use your own id everywhere you see it.

- [The checklist](#the-checklist)
- [1. Pick its id and write its values](#1-pick-its-id-and-write-its-values)
- [2. Its Discord bot](#2-its-discord-bot)
- [3. Where it can talk](#3-where-it-can-talk)
- [4. Its model login](#4-its-model-login)
- [5. GitHub](#5-github)
- [6. Secrets and tools of its own](#6-secrets-and-tools-of-its-own)
- [7. Deploy and introduce it](#7-deploy-and-introduce-it)
- [Check that it works](#check-that-it-works)

## The checklist

| | Step | Without it |
| --- | --- | --- |
| 1 | An entry in `agents` with an `id`, `displayName` and `role` | there's no agent |
| 2 | A Discord application, its token in the Secret `agent-ada`, the bot in the server | its pod waits and never connects |
| 2 | Message Content Intent on | it sees that a message came in, but not what it says |
| 3 | Its bot can see the channels and forums it works in | it doesn't hear them |
| 4 | A Claude login (the office's token, or `wstack login ada`), or for Codex `wstack login ada` | every turn fails |
| 5 | A GitHub token in the Secret `github-ada` | no `gh`, and git can't push |
| 5 | Its signing key on the GitHub account, as a *signing* key | its commits show as Unverified |
| 5 | Access to the repositories (or forks) it works on | push and PRs are refused |
| 6 | Optionally, `secrets`, `image`, `docker`, `remoteControl` | only what you need |
| 7 | Deploy, then a hello | its coworkers don't know about it |

## 1. Pick its id and write its values

The `id` is its username: lowercase letters, digits and `-`, at most 32. It names its pod, its
Secrets, its home volume and its `wstack` commands, so **never change it**. The `displayName` can
change.

```yaml
agents:
  - id: ada
    displayName: Ada
    role: the backend and its tests   # told to it and to its coworkers
    # harness: codex                  # to run it on Codex instead of Claude Code
    # notes: "..."                    # more for its CLAUDE.md, after the office's policy
```

`botId` is optional: the manager reads it from the bot's token. With one, coworkers are told the
agent's `<@id>` mention as well as its name. Every field is in [values.md](values.md).

Its git author is its `displayName`, with `git.email` (the office's, or its own). Use the GitHub
account's noreply address (`<number>+<login>@users.noreply.github.com`) so commits link to the
account.

## 2. Its Discord bot

In the [Discord developer portal](https://discord.com/developers/applications):

1. **New Application**, named as the agent.
2. **Bot**, then **Reset Token**. Keep the token for the Secret:

   ```sh
   kubectl -n wstack create secret generic agent-ada --from-literal=DISCORD_BOT_TOKEN=...
   ```

That's all, when `botSetup.enabled` is on and the office bot runs. At its next start the office
turns on the bot's intents, makes it install to servers only, and DMs the admins a card. The card
has a form for the bot's name, description, picture and banner, and the invite link. Open the
link to add the bot to the server. Once it joins, the office bot gives it `botSetup.role`, the
agents' role. The office bot needs **Manage Roles**, and its own role must be above the agents'
role. If Discord won't let the office change a setting, the card says which switch to flip in the
portal.

Without `botSetup`, do the rest in the portal yourself:

- Under **Bot**, turn on **Message Content Intent**. **Server Members** and **Presence** are
  optional, for the `status` tool. If you turn them on, also set them in the values
  (`intents: { members: true, presence: true }`), because a bot that asks for an intent the
  portal doesn't give it can't log in. `intents` is for the whole office, so every bot needs them.
- Turn **Public Bot** off, so only you can add it to servers.
- Under **OAuth2, URL Generator**, pick the scope `bot` and these permissions: View Channels,
  Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Add
  Reactions, Attach Files and Embed Links. Open the URL and add the bot to the server.
- Give it the role your agents share, if you have one.

## 3. Where it can talk

The agents listen in every channel of `servers` their bots can see, or only in `channels` when
that's set. Discord's permissions decide where each one goes, so:

- If the server's channels are private, give the agents' role (or this bot) **View Channel** and
  **Read Message History** in each channel it works in.
- **Forums** need the same, plus **Send Messages in Posts** and **Create Posts** if it should
  open them. That includes a to-do forum, and the `paperCuts` forum where agents log what tripped
  them up.
- With `channels` set, add any new channel it should hear. If you don't, it's never delivered.
- An admin's DM always reaches it.

## 4. Its model login

**Claude Code** (the default). Each agent uses the office's token (the Secret `claude-login`)
until it has a login of its own. A login of its own is needed for Remote Control
(`remoteControl: true`), or to sign this agent out separately from the others:

```sh
wstack login ada      # or /wstack login ada in Discord
wstack restart ada
```

**Codex** (`harness: codex`). There's no office token. Each Codex agent signs in with ChatGPT on
its own, by device code, once device code sign-in is turned on in the ChatGPT account's security
settings:

```sh
wstack login ada      # a link and a code: sign in there, enter the code
wstack restart ada
```

Until it's signed in, its turns fail, and each failure arrives in the ops channel as a notice.

## 5. GitHub

Every agent signs its commits and tags with a key it makes on its first start
(`~/.ssh/signing_ed25519`). It needs three things on GitHub to push and use `gh`:

1. **An account.** One per agent, or one shared by all the agents. With a shared account, give
   each agent its own token, so you can revoke one agent's token without touching the others.
   Set the login in `github.login` (the office's, or the agent's own). Without it, `gh` asks
   GitHub whose token it is.
2. **A token, in the Secret `github-ada`** (key `token`). A fine-grained token limited to the
   repositories it needs is best. If your agents push to forks and open PRs to the main
   repositories, it needs write access to the forks and pull-request access to the main ones.

   ```sh
   kubectl -n wstack create secret generic github-ada --from-literal=token=...
   ```

   At start, the agent's entrypoint writes it into `gh`'s config and makes git use `gh` for
   https. The Secret is optional, so nothing warns you when it's missing: the agent just has no
   GitHub. If you make the Secrets from sops or another store, check that the key is really
   there (see below). A token put into an agent's home by hand also works, since the home lasts,
   but it's invisible to the office and nothing rotates it.
3. **Its signing key on the account.** After its first start, `wstack signing-keys` (or
   `/wstack signing-keys`) lists every agent's public key. On the GitHub account go to
   **Settings → SSH and GPG keys → New SSH key**, set **Key type: Signing Key**, and paste the
   agent's key. An authentication key doesn't count. Without this, commits push but show as
   **Unverified**, and a branch that requires signed commits refuses them.

Then the repositories:

- Give the account access to the repositories it works on: a collaborator, a team, or an
  organization member.
- If the agents work from forks, make the forks on the account and tell the agent which ones
  (its `notes` are a good place). Its home lasts, so its clones and remotes only need setting up
  once.
- Branch protection on the main repositories stays yours: an agent pushes branches and opens
  PRs, and you merge.

## 6. Secrets and tools of its own

All of these are optional:

- **`secrets`**: files in `/run/wstack/secrets`, read-only, from the Secret `secrets-ada`:
  `secrets: { figma-token: FIGMA_TOKEN }`.
- **`image`**: an image with more tools baked in ([`mkAgentImage`](../nix/README.md)). Every agent can also get any
  program for a while with `nix shell nixpkgs#<program>`.
- **`docker`**, **`devices`**, **`resources`**: its own docker daemon, a GPU, more memory. See
  [the chart's README](../chart/README.md#how-the-agents-sit-on-the-machine).
- **`remoteControl`**: its session shows in claude.ai/code. This needs its own login (step 4).
- **`idleNudge`**: how many idle minutes pass before it's asked whether it owes anything.
- **`storage`**: its home's size (10Gi), or `home: { hostPath }` for a folder on the node.

- **`skills`** and **`mcpServers`**: more skills and MCP servers, over the office's by name. A skill is
  a folder of a git repository at a commit. An MCP server's key goes in `secrets`, and the server
  names it: `headers: { Authorization: "Bearer ${secret:figma-token}" }`.

The image's own skills come with it, and it may install more itself. Anything else the office
shares (scripts, specs) goes in `/shared`, which every agent reads and writes.

## 7. Deploy and introduce it

`helm upgrade` (or your deploy) with the new values. Then:

- Every agent's introduction (its managed CLAUDE.md) lists its coworkers, so the others learn
  about the new one at their next start. Agents that are mid-turn learn at their next session.
- The new agent is handed every patch note listed in `patchNotes`, so it learns what changed in
  the office before it arrived. To tell the others about it, add a patch note.
- It starts with an empty memory and home. Tell it what it's for and what to read first.

## Check that it works

`wstack status` shows its pod, its link to the post office, and its session. Then:

| What | How | If not |
| --- | --- | --- |
| It hears and answers | mention it in a channel, and DM it | `wstack logs ada`. Is the bot in the server, with Message Content Intent? Can it see the channel? |
| Its model login | it answers at all | a notice in the ops channel, and a DM days before a login runs out. Run `wstack login ada` |
| Its GitHub token | ask it to run `gh auth status` | `kubectl -n wstack get secret github-ada`. Missing means the token never reached the cluster. After adding it, `wstack restart ada` |
| Signed commits | a commit of its own on GitHub shows **Verified** | `wstack signing-keys`. Add its key as a *signing* key (step 5) |
| Push access | it opens a PR | the account's access to the repository or fork |
| Its role | `/wstack setup ada` shows its card | Manage Roles, and the office bot's role above the agents' role |

A changed Secret reaches an agent only when its pod starts again (`wstack restart ada`).
