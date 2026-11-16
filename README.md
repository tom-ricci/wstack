# cloud-agent

Source for **Verity**, a Claude-based assistant that lives in a container on
[nexus](https://nexus.thomasricci.dev), Thomas Ricci's personal cloud. The
deployment (container definition, installed programs) lives in the nexus repo;
this repo holds the assistant's own code and designs.

## Contents

| Path | What |
|------|------|
| [`airlock/`](airlock/) | Safe path from untrusted outside events (GitHub mentions, …) to approved work. TypeScript/Bun. [README](airlock/README.md) · [DESIGN](airlock/DESIGN.md) |

## Contributing

Read [AGENTS.md](AGENTS.md) first — this repo will be public, so **no secrets, ever**.
