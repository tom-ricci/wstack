#!/usr/bin/env bun
// Command line: bun src/cli.ts <command>
import { loadConfig } from "./config";
import { pollForever, pollOnce } from "./github-adapter";
import { runBot } from "./bot";
import { processEvents } from "./agent";
import { Store } from "./store";

const USAGE = `usage: airlock <command>

  poll-github [--loop]   poll GitHub notifications into envelopes
  envelopes [--all]      list envelopes (default: only new ones)
  show <id>              print one envelope as JSON
  intake [--model M]     feed new GitHub envelopes to the intake session
  proposals [--all]      list proposals (default: only pending ones)
  proposal <id>          print one proposal's exact payload and hash
  approved               list approved items waiting for the executor
  take <approval-id>     executor: claim one approved item (exactly once) and print it
  done <approval-id> <note>  executor: record that an item is finished (e.g. a PR link)
  bot                    run the Airlock Discord bot (approval cards + buttons)
  wait-approved          block until approved work or trusted events are waiting, print ids
                         (run in the background to wake the executor)
  inbox                  trusted events for Verity (owner activity on GitHub)
  ack <envelope-id>      mark one inbox item as handled (exactly once)

There is intentionally no approve/deny command: decisions are only possible
through a Discord interaction from an owner (see src/approval.ts).`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const store = new Store();

  switch (cmd) {
    case "poll-github": {
      const cfg = loadConfig();
      if (rest.includes("--loop")) await pollForever(store, cfg);
      const r = await pollOnce(store, cfg);
      console.log(`new envelopes: ${r.created} (${r.trusted} trusted)`);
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
    case "intake": {
      const i = rest.indexOf("--model");
      const model = i >= 0 ? rest[i + 1] : undefined;
      const c = await processEvents(store, async (m) => console.log(`[intake → owner] ${m}`), model);
      console.log(`proposed: ${c.proposed}  quiet: ${c.quiet}  failed: ${c.failed}`);
      return c.failed ? 1 : 0;
    }
    case "proposals": {
      for (const p of store.proposals(rest.includes("--all") ? null : "pending")) {
        const d = JSON.parse(p.payload);
        const rb = d.requested_by;
        const owner = rb.author_is_owner ?? rb.is_owner;
        const who = `${rb.author_login ?? `discord:${rb.user_id}`}${owner ? " (OWNER)" : ""}${rb.edited ? " EDITED" : ""}`;
        const where = d.target.source === "discord" ? "intake-chat" : `${d.target.repo}#${d.target.thread.number}`;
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
    case "bot": {
      try {
        await runBot(store, loadConfig());
      } catch (e) {
        console.error(`bot stopped: ${e instanceof Error ? e.message : e}`);
        return 1;
      }
      return 1; // runBot never returns normally
    }
    case "wait-approved": {
      // Returns when anything is waiting for Verity: approved work or trusted events.
      for (;;) {
        const q = store.approvedQueue();
        const t = store.inbox();
        if (q.length || t.length) {
          for (const a of q) console.log(`approved ${a.id}`);
          for (const e of t) console.log(`inbox ${e.id}`);
          return 0;
        }
        await Bun.sleep(5000);
      }
    }
    case "inbox": {
      // Trusted events (owner-authored, unedited by others). Only code-generated
      // metadata and the owner's own text are printed — never other people's text.
      for (const e of store.inbox()) {
        const p = e.provenance as any;
        console.log(`${e.id}  ${e.received_at}  ${p.repo} ${p.thread?.type} #${p.thread?.number}: ${p.action}${p.review_state ? ` (${p.review_state})` : ""} by ${p.author_login}`);
        console.log(`    ${p.url}`);
        const body = String((e.content as any).body ?? "").trim();
        if (body) console.log(body.split("\n").map((l: string) => `    | ${l}`).join("\n"));
      }
      return 0;
    }
    case "ack": {
      if (!rest[0] || !store.ackInbox(rest[0])) {
        console.error("not an unacknowledged inbox item");
        return 1;
      }
      console.log("acked");
      return 0;
    }
    case "done": {
      const [id, ...noteParts] = rest;
      const note = noteParts.join(" ").trim();
      if (!id || !note) {
        console.error("usage: airlock done <approval-id> <what was done, e.g. a link>");
        return 2;
      }
      if (!store.finishApproved(id, note.slice(0, 500))) {
        console.error("not a delivered, unfinished item");
        return 1;
      }
      console.log("recorded");
      return 0;
    }
    case "approved": {
      for (const a of store.approvedQueue()) {
        console.log(`${a.id}  approved ${a.decided_at} by ${a.decided_by_platform}:${a.decided_by_id}${a.prompt_edited ? "  (prompt edited)" : ""}`);
        console.log(`    ${a.prompt_final}`);
      }
      return 0;
    }
    case "take": {
      const a = rest[0] ? store.takeApproved(rest[0]) : null;
      if (!a) {
        console.error("not an approved, undelivered item");
        return 1;
      }
      const proposal = store.proposal(a.proposal_id)!;
      console.log(JSON.stringify({ approval: a, proposal: JSON.parse(proposal.payload) }, null, 2));
      return 0;
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

process.exit(await main(process.argv.slice(2)));
