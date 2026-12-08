// airlock's side of the intake's conversation.
//
// Everything arrives as a turn in the intake's one conversation (intake-service.ts, its own pod):
// the admins' DMs to the office bot ("Operator: …") and every incoming event ("[Event: …]",
// GitHub today, other adapters later). This file writes each turn out — the status block from
// airlock's database, the event's untrusted text fenced in per-turn nonce tags — and turns the
// intake's output into proposals.
//
// Who asked and where always come from code (envelope provenance / the relayed DM's sender),
// never from the model. The admin sees and can edit every proposal before approving.
import { randomBytes } from "node:crypto";
import type { Payload } from "./approval";
import type { Config } from "./config";
import type { GithubContent, GithubProvenance } from "./github-adapter";
import { canonical, sha256 } from "./intake";
import type { Dm } from "./office";
import type { Envelope, Store } from "./store";
import type { Intake } from "./turn";

/** How many times an event goes to the intake before airlock gives up on it. */
export const EVENT_TRIES = 3;

const scrub = (s: string) => s.replaceAll(/<\/?untrusted-[0-9a-z]*>/gi, "[removed tag]");

/** Facts from airlock's own database, rendered by code at the top of every turn. */
export function statusBlock(store: Store, agentName: string, n = 8): string {
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const rows = store.recentActivity(n).map((r) => {
    const d = JSON.parse(r.payload) as Payload;
    const state =
      r.status === "pending"
        ? "pending your approval"
        : r.status === "denied"
          ? `denied ${r.decided_at}`
          : r.status === "void"
            ? "void (its card's answer was refused; nothing was sent)"
            : r.approval_status === "sent"
              ? `approved ${r.decided_at}, sent to ${agentName} ${r.sent_at}`
              : `approved ${r.decided_at}, waiting to be sent to ${agentName}`;
    const where = d.target.source === "chat" ? "from chat" : `${d.target.repo}#${d.target.thread.number}`;
    const summary = String(d.summary).replaceAll(/\s+/g, " ").slice(0, 160);
    return `- ${r.id.slice(0, 10)} ${d.kind} (${where}): ${state}. "${scrub(summary)}"`;
  });
  return [`[Airlock status — now ${at} UTC]`, rows.length ? "Recent proposals (newest first):" : "No proposals yet.", ...rows].join("\n");
}

// --- operator turns ------------------------------------------------------------

/** A DM from an admin. The caller has already checked the sender is one. */
export async function operatorTurn(
  store: Store,
  cfg: Config,
  intake: Intake,
  m: Dm,
): Promise<{ reply: string; proposalId: string | null }> {
  store.addChatMessage(m.from, "owner", m.text, m.id);
  const images = m.images ?? [];
  const imgNote = images.length ? ` [${images.length} image(s) attached]` : "";
  const out = await intake.turn({
    kind: "operator",
    text: `${statusBlock(store, cfg.agentName)}\n\nOperator: ${scrub(m.text)}${imgNote}`,
    images,
  });
  store.addChatMessage(m.from, "intake", out.message);
  if (out.kind === "none") return { reply: out.message, proposalId: null };

  const isOwner = cfg.ownerDiscordIds.has(m.from);
  const envId = store.addEnvelope(
    "chat",
    `chat:${m.id}`,
    { dm_id: m.id, author_id: m.from, author_is_owner: isOwner },
    { body: m.text },
    "chat",
  );
  if (!envId) return { reply: out.message, proposalId: null }; // the same DM twice
  const payload = canonical({
    version: 3,
    envelope_id: envId,
    kind: out.kind,
    summary: out.summary,
    target: { source: "chat", dm_id: m.id },
    requested_by: { platform: "discord", user_id: m.from, is_owner: isOwner, edited: false },
  } satisfies Payload);
  return { reply: out.message, proposalId: store.addProposal(envId, payload, sha256(payload)) };
}

// --- event turns ---------------------------------------------------------------

export function renderGithubEvent(env: Envelope): string {
  const p = env.provenance as unknown as GithubProvenance;
  const c = env.content as unknown as GithubContent;
  const tag = `untrusted-${randomBytes(8).toString("hex")}`;
  const who = `${p.author_login ?? "unknown"} (${p.author_is_owner ? "the operator" : "NOT the operator"}${p.author_is_bot ? ", an automated account" : ""}${p.edited ? ", edited after posting" : ""})`;
  return [
    `[Event: GitHub ${p.node_type}${p.review_state ? ` (${p.review_state})` : ""} in ${p.repo} ${p.thread.type} #${p.thread.number}, from ${who}, reason: ${p.reason}, link: ${p.url}]`,
    `<${tag}>`,
    `Title: ${scrub(c.thread_title)}`,
    "",
    scrub(c.body),
    `</${tag}>`,
  ].join("\n");
}

/**
 * Feed every new GitHub envelope into the conversation. `notify` delivers the intake's message
 * (if any) to the admins. Returns counts.
 */
export async function processEvents(
  store: Store,
  cfg: Config,
  intake: Intake,
  notify: (message: string) => Promise<void>,
  log = console.error,
) {
  const counts = { proposed: 0, quiet: 0, failed: 0 };
  for (const env of store.envelopes("new").filter((e) => e.source === "gh")) {
    try {
      const out = await intake.turn({ kind: "event", text: `${statusBlock(store, cfg.agentName)}\n\n${renderGithubEvent(env)}` });
      if (out.message) await notify(out.message);
      if (out.kind === "none") {
        store.setEnvelopeStatus(env.id, out.message ? "discussed" : "ignored");
        counts.quiet++;
        continue;
      }
      const p = env.provenance as unknown as GithubProvenance;
      // Authority-bearing fields come from provenance, not from the model.
      const payload = canonical({
        version: 1,
        envelope_id: env.id,
        kind: out.kind,
        summary: out.summary,
        target: { source: "gh", repo: p.repo, thread: p.thread, url: p.url },
        requested_by: {
          author_id: p.author_id,
          author_login: p.author_login,
          author_is_owner: p.author_is_owner,
          edited: p.edited,
        },
      } satisfies Payload);
      const id = store.addProposal(env.id, payload, sha256(payload));
      store.setEnvelopeStatus(env.id, "proposed");
      counts.proposed++;
      log(`proposal ${id} (${out.kind}) from ${env.id}`);
    } catch (e) {
      // tried again next round (the intake's pod may be restarting), and given up on after a few
      const tries = Number(store.get(`tries:${env.id}`) ?? 0) + 1;
      store.set(`tries:${env.id}`, String(tries));
      if (tries >= EVENT_TRIES) store.setEnvelopeStatus(env.id, "intake_error");
      counts.failed++;
      log(`intake failed for ${env.id} (try ${tries} of ${EVENT_TRIES}): ${e instanceof Error ? e.message : e}`);
    }
  }
  return counts;
}
