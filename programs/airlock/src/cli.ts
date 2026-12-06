#!/usr/bin/env bun
// Looking at airlock's database, from inside its pod:
//   kubectl exec deploy/airlock -- bun /opt/wstack/programs/airlock/src/cli.ts proposals --all
import { join } from "node:path";
import { loadConfig } from "./config";
import { Store } from "./store";

const USAGE = `usage: airlock <command>

  envelopes [--all]      list envelopes (default: only new ones)
  show <id>              print one envelope as JSON
  proposals [--all]      list proposals (default: only pending ones)
  proposal <id>          print one proposal's exact payload and hash
  approvals              list decisions, and whether approved work was sent to the agent

There is intentionally no approve/deny command: decisions are only possible through an
admin's answer to a card from the office bot (see src/approval.ts).`;

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  const cfg = loadConfig(process.env.AIRLOCK_CONFIG ?? "/config/airlock.json");
  const store = new Store(join(cfg.dataDir, "airlock.db"));

  switch (cmd) {
    case "envelopes": {
      for (const e of store.envelopes(rest.includes("--all") ? null : "new")) {
        const p = e.provenance as any;
        const flags = `${p.author_is_owner ? "OWNER " : ""}${p.edited ? "EDITED " : ""}`;
        const thread = p.thread ? `${p.thread.type}#${p.thread.number}` : "";
        console.log(`${e.id}  ${e.status.padEnd(8)} ${p.repo ?? "chat"} ${thread}  ${p.author_login ?? p.author_id}  ${flags}`);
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
    case "proposals": {
      for (const p of store.proposals(rest.includes("--all") ? null : "pending")) {
        const d = JSON.parse(p.payload);
        const rb = d.requested_by;
        const owner = rb.author_is_owner ?? rb.is_owner;
        const who = `${rb.author_login ?? `discord:${rb.user_id}`}${owner ? " (OWNER)" : ""}${rb.edited ? " EDITED" : ""}`;
        const where = d.target.source === "chat" ? "chat" : `${d.target.repo}#${d.target.thread.number}`;
        console.log(`${p.id}  ${p.status.padEnd(8)} ${d.kind.padEnd(11)} ${where}  ${who}`);
        console.log(`    ${d.summary}`);
      }
      return 0;
    }
    case "proposal": {
      const p = rest[0] ? store.proposal(rest[0]) : null;
      if (!p) {
        console.error("no such proposal");
        return 1;
      }
      console.log(JSON.stringify({ ...p, payload: JSON.parse(p.payload) }, null, 2));
      return 0;
    }
    case "approvals": {
      for (const a of store.approvals()) {
        const state = a.decision === "deny" ? "denied" : a.status === "sent" ? `sent ${a.sent_at}` : "waiting to be sent";
        console.log(`${a.id}  ${a.decided_at} by ${a.decided_by_platform}:${a.decided_by_id}  ${state}${a.prompt_edited ? "  (prompt edited)" : ""}`);
        if (a.prompt_final) console.log(`    ${a.prompt_final}`);
      }
      return 0;
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

process.exit(main(process.argv.slice(2)));
