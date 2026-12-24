# Contributing to wstack

Thanks for helping. Read [AGENTS.md](AGENTS.md) first: it holds the one rule that matters most
here, for people and agents alike.

## No secrets, ever

This repository is public, and so is its history: deleting a file later doesn't un-leak it.
Never commit tokens of any kind, private keys, `.env` files, personal data that isn't public
(email addresses, Discord user ids, names of private repositories), or internal hostnames and
addresses. Code reads secrets and ids from files or environment variables outside the repo, and
examples use placeholders (`000000000000000001`, `example.com`, `/srv/agents/a`). Review
`git diff --cached` before every commit. If a secret is ever committed, rotate it at once.

## The dev shell

```sh
nix develop          # bun, node, helm, kubectl, k3d (a throwaway k3s in Docker), skopeo
bun install
```

Without Nix: [Bun](https://bun.sh) and [Helm](https://helm.sh) are enough for the tests;
[restic](https://restic.net) on the PATH adds the backup program's real round trip.

## Checks

Everything CI runs on a pull request ([.github/workflows/images.yml](.github/workflows/images.yml)):

```sh
bun test                                    # every part's and program's tests, the chart's (with helm on PATH)
bunx tsc --noEmit                           # types
helm lint chart -f examples/values.yaml     # the chart
nix build .#agent-image --no-link           # an image (agent, desktop, manager, router, convert, program, backup, proxy)
```

- **The chart's tests** (`chart/test/*.test.ts`) render it with `helm template` and check what
  it makes; they are skipped when helm isn't on the PATH, so run them in the dev shell.
- **The scenarios** (`parts/post-office/test/scenarios/`) play short stories against a fake
  Discord and compare what people and agents would see with a golden file. A change meant to
  change that shows up as a diff: `UPDATE_GOLDEN=1 bun test parts/post-office/test/scenarios.test.ts`
  rewrites them, and reading the diff is the review ([how](parts/post-office/test/scenarios/README.md)).
- **The live suite** (`parts/post-office/test/live/`) asks real agents and the real router the same
  kinds of things and scores who answers. CI doesn't run it, since it uses your plan; run it after a
  change to the router's instructions, what agents are told, or the timing
  ([how](parts/post-office/test/live/README.md)).
- **The handoff check** ([parts/desk/handoff-e2e.ts](parts/desk/handoff-e2e.ts)) takes the real
  Claude Code or Codex through a handoff with a scripted model, in seconds and at no cost. CI
  doesn't run it, since it needs the harness on the PATH; run it, once for each harness, after a
  change to handoffs, `agent-entrypoint.sh` or the harness's version.
- **The values reference** ([docs/values.md](docs/values.md)) is made from
  `chart/values.schema.json` and the comments in `chart/values.yaml`. After changing either, run
  `bun scripts/values-doc.ts`; a test fails while it is stale.
- **The images' dependencies** are a fixed-output derivation of `bun.lock`: when `bun.lock`
  changes, set `depsHash` in [nix/wstack.nix](nix/wstack.nix) to `lib.fakeHash`, build, and take
  the hash nix prints.

## Layout

| Path | What |
| --- | --- |
| `chart/` | The Helm chart: everything an office does is a setting here. `values.yaml` comments and `values.schema.json` describe every value |
| `chart/test/` | Tests that render the chart |
| `parts/<part>/` | The office's parts: `post-office`, `desk`, `desktop`, `router`, `converter`, `front-door`, `cli`, `daemon` (a person's own computer), and `common` (what they share). Each has its README and its tests beside the code |
| `programs/<program>/` | `idle-nudge`, `schedule`, `backup`, `airlock` |
| `nix/` | The package (`wstack.nix`) and the images (`images.nix`, with `mkAgentImage`) |
| `examples/values.yaml` | A whole office to copy |
| `docs/` | The docs; `docs/assets/` the brand files |
| `scripts/` | Tools for the repo itself (the values reference) |

It is one Bun workspace; parts import each other through the `@wstack/<part>/*` aliases in
`tsconfig.json`.

## How things are done here

- **Everything is a setting in the chart.** Nothing in this repo is specific to one deployment,
  and Nix only builds images: it never configures behaviour the chart doesn't know about.
- **Settings follow one pattern**: an office-wide value and a per-agent override, key by key;
  an agent's own setting wins, and a key it leaves out falls back to the office's.
- **Every new value** gets a comment in `chart/values.yaml` and an entry (with a description) in
  `chart/values.schema.json`, then `bun scripts/values-doc.ts`.
- **Every feature has tests**, beside the code, and chart behaviour in `chart/test/`.
- **Plain, short English** in comments and docs. Look at the comments around what you change and
  write like them.
- **An agent's id never changes**: it names its pod, its Secrets and its home.
- Small commits that say what and why.

## Changelog and releases

[CHANGELOG.md](CHANGELOG.md) has a `## <version>` section per release, newest first. Agents read
it: after an update, each is shown its new version's section, so write it for them as much as for
the people running an office. A pull request that changes what an office does says so in its
description, for the next section.

A release is a tag `v<version>` on main, once CHANGELOG.md has that version's section.
[.github/workflows/release.yml](.github/workflows/release.yml) then tests, publishes the images and
the chart to GHCR with that version, and makes the GitHub release with the section as its notes.
The chart, the images and the CLI share the one version.

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
