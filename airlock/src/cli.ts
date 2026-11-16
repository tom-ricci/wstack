#!/usr/bin/env bun
// Command line: bun src/cli.ts <command>
import { loadConfig } from "./config";
import { pollForever, pollOnce } from "./github-adapter";
import { Store } from "./store";

const USAGE = `usage: airlock <command>

  poll-github [--loop]   poll GitHub notifications into envelopes
  envelopes [--all]      list envelopes (default: only new ones)
  show <id>              print one envelope as JSON`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const store = new Store();

  switch (cmd) {
    case "poll-github": {
      const cfg = loadConfig();
      if (rest.includes("--loop")) await pollForever(store, cfg);
      console.log(`new envelopes: ${await pollOnce(store, cfg)}`);
      return 0;
    }
    case "envelopes": {
      for (const e of store.envelopes(rest.includes("--all") ? null : "new")) {
        const p = e.provenance as any;
        const flags = `${p.author_is_owner ? "OWNER " : ""}${p.edited ? "EDITED " : ""}`;
        const thread = p.thread ? `${p.thread.type}#${p.thread.number}` : "";
        console.log(`${e.id}  ${e.status.padEnd(8)} ${p.repo} ${thread}  ${p.author_login}#${p.author_id}  ${flags}`);
      }
      return 0;
    }
    case "show": {
      const e = rest[0] ? store.envelope(rest[0]) : null;
      if (!e) {
        console.error("no such envelope");
        return 1;
      }
      console.log(JSON.stringify(e, null, 2));
      return 0;
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

process.exit(await main(process.argv.slice(2)));
