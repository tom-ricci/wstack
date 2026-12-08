# Rules for anyone (human or agent) working in this repo

## This repo will be public. Never commit secrets.

It is public, or about to be. Treat every commit as public **forever**
(history is public too — deleting a file later does not un-leak it).

Never commit:
- tokens of any kind (GitHub `gho_`/`ghp_`/`github_pat_`, Discord bot tokens, API keys)
- private keys (SSH, GPG, TLS), `.env` files, `hosts.yml`, Discord `access.json`
- personal data that isn't already public: personal email addresses, Discord user IDs,
  names of private repositories, internal hostnames/IPs

Instead: code reads secrets and personal IDs from config files or environment
variables that live **outside** the repo (e.g. under `~/.config/`). Commit an
`*.example` file showing the shape, with placeholder values.

Before every commit, review the staged diff (`git diff --cached`) for anything on
the list above.

If a secret is ever committed: rotate it immediately, then clean history.

## Layout

- One bun workspace. The office's parts are in `parts/<part>/`, its programs in
  `programs/<program>/`, each with its own README and tests beside the code. Parts import each
  other through the `@wstack/<part>/*` aliases in tsconfig.json.
- The Helm chart is `chart/`; everything the office does is a setting there. Nothing in this repo
  is specific to one deployment.
