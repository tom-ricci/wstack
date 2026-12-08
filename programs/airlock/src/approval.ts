// Approval logic.
//
// A proposal becomes a card through the office bot (`askFor`), and the office bot's answer is the
// ONE way a proposal is approved or denied (`handleAnswer`). It checks that whoever decided is one
// of the admins (the user id comes from Discord, through the office bot, never from any text),
// that the proposal is still pending, and that its payload still hashes to what the card was asked
// for. What the admin submitted in the Review modal is exactly what the agent gets.
//
// Deliberately absent: an `approve` CLI command, or any exported helper that takes a bare user id
// and approves. The database lives on airlock's own volume, which no agent can reach.
import type { Config } from "./config";
import { canonical, sha256 } from "./intake";
import type { Answer, Ask } from "./office";
import { type AskRow, now, type ProposalRow, type Store } from "./store";

export const PROMPT_MAX = 4000; // a Discord modal's text box

/** v1: from GitHub. v3: from the intake chat (an admin's DM to the office bot). */
export interface Payload {
  version: number;
  envelope_id: string;
  kind: string;
  summary: string;
  target:
    | { source: "gh"; repo: string; thread: { type: string; number: number | null }; url: string | null }
    | { source: "chat"; dm_id: string };
  requested_by:
    | { author_id: number | null; author_login: string | null; author_is_owner: boolean; edited: boolean }
    | { platform: "discord"; user_id: string; is_owner: boolean; edited: boolean };
}

/** The key a card is asked with: one card per proposal and payload. */
export const askKey = (p: Pick<ProposalRow, "id" | "hash">) => `airlock:${p.id}:${p.hash.slice(0, 32)}`;

/** Facts written by code from provenance — the trusted part of every card. */
export function facts(p: Payload, agentName: string): string {
  const rb = p.requested_by;
  const owner = ("author_is_owner" in rb ? rb.author_is_owner : rb.is_owner) ? "✅ owner" : "⚠️ not owner";
  const edited = rb.edited ? " — ⚠️ comment was edited" : "";
  const lines = [`**Proposal:** \`${p.kind}\` for ${agentName}`];
  if (p.target.source === "chat") {
    lines.push("**Where:** your chat with airlock");
    lines.push(`**Requested by:** you in chat — ${owner}${edited}`);
  } else {
    const where = `${p.target.repo} ${p.target.thread.type} #${p.target.thread.number}`;
    lines.push(`**Where:** ${p.target.url ? `[${where}](${p.target.url})` : where}`);
    lines.push(`**Requested by:** ${"author_login" in rb ? (rb.author_login ?? "unknown") : "unknown"} — ${owner}${edited}`);
  }
  return lines.join("\n");
}

/** The card for a pending proposal, built from the stored payload only. */
export function askFor(proposal: ProposalRow, cfg: Pick<Config, "agentName">): Ask {
  const p = JSON.parse(proposal.payload) as Payload;
  const url = p.target.source === "gh" ? p.target.url : null;
  return {
    key: askKey(proposal),
    title: "airlock: a proposal",
    facts: `${facts(p, cfg.agentName)}\n\nReview lets you edit the prompt; submitting it approves. Deny drops it.`,
    untrusted: { label: "Intake summary (model-written, untrusted)", text: p.summary },
    review: { label: `Prompt sent to ${cfg.agentName}`.slice(0, 45), text: p.summary.slice(0, PROMPT_MAX), maxLength: PROMPT_MAX },
    ...(url ? { link: { label: "Open on GitHub", url } } : {}),
  };
}

export type Outcome =
  | { outcome: "approved"; approvalId: string; edited: boolean }
  | { outcome: "denied" }
  | { outcome: "already"; status: string }
  | { outcome: "refused"; reason: string };

/**
 * The office bot's answer to a card. All state changes happen in here. A refused answer (not an
 * admin, a payload that no longer matches, an empty prompt) decides nothing and voids the
 * proposal, so it can't be decided later by anything but a new card.
 */
export function handleAnswer(store: Store, cfg: Pick<Config, "ownerDiscordIds">, ask: AskRow, answer: Answer): Outcome {
  const proposal = store.proposal(ask.proposal_id);
  if (!proposal) return { outcome: "refused", reason: "no such proposal" };
  if (proposal.status !== "pending") return { outcome: "already", status: proposal.status };

  const refuse = (reason: string): Outcome => {
    store.db.query("UPDATE proposals SET status = 'void' WHERE id = ? AND status = 'pending'").run(proposal.id);
    return { outcome: "refused", reason };
  };
  if (typeof answer.by !== "string" || !cfg.ownerDiscordIds.has(answer.by)) return refuse("not decided by an admin");
  // Integrity: payload ↔ stored hash ↔ the hash the card was asked for.
  if (sha256(proposal.payload) !== proposal.hash || proposal.hash !== ask.hash) {
    return refuse("the proposal doesn't match what the card showed");
  }

  if (answer.choice === "deny") {
    return tryRecord(store, proposal, "deny", null, answer.by, ask.ask_id) ? { outcome: "denied" } : { outcome: "already", status: "decided" };
  }
  if (answer.choice !== "approve") return refuse("unknown choice");
  const original = (JSON.parse(proposal.payload) as Payload).summary.trim();
  const prompt = (answer.text ?? original).trim();
  if (!prompt) return refuse("the prompt was empty");
  if (prompt.length > PROMPT_MAX) return refuse("the prompt was too long");
  const id = tryRecord(store, proposal, "approve", prompt, answer.by, ask.ask_id);
  return id ? { outcome: "approved", approvalId: id, edited: prompt !== original } : { outcome: "already", status: "decided" };
}

/** record(), but a lost race (proposal no longer pending) returns null instead of throwing. */
function tryRecord(...args: Parameters<typeof record>): string | null {
  try {
    return record(...args);
  } catch (e) {
    if (e instanceof Error && e.message === "proposal is no longer pending") return null;
    throw e;
  }
}

/** Atomically decide a pending proposal and write its approval record. Returns the record's id. */
function record(
  store: Store,
  proposal: ProposalRow,
  decision: "approve" | "deny",
  promptFinal: string | null,
  userId: string,
  askId: string,
): string {
  const payload = JSON.parse(proposal.payload) as Payload;
  const rec = {
    id: `a-${crypto.randomUUID()}`,
    proposal_id: proposal.id,
    decision,
    proposal_hash: proposal.hash,
    summary_original: payload.summary,
    prompt_final: promptFinal,
    prompt_edited: promptFinal !== null && promptFinal !== payload.summary.trim() ? 1 : 0,
    decided_by_platform: "discord",
    decided_by_id: userId,
    ask_id: askId,
    decided_at: now(),
  };
  const recordHash = sha256(canonical(rec));
  store.db.transaction(() => {
    const res = store.db
      .query("UPDATE proposals SET status = ? WHERE id = ? AND status = 'pending'")
      .run(decision === "approve" ? "approved" : "denied", proposal.id);
    if (res.changes !== 1) throw new Error("proposal is no longer pending");
    store.db
      .query(
        `INSERT INTO approvals(id, proposal_id, decision, proposal_hash, summary_original, prompt_final,
           prompt_edited, decided_by_platform, decided_by_id, ask_id, decided_at, record_hash, status)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id, rec.proposal_id, rec.decision, rec.proposal_hash, rec.summary_original, rec.prompt_final,
        rec.prompt_edited, rec.decided_by_platform, rec.decided_by_id, rec.ask_id, rec.decided_at,
        recordHash, decision === "approve" ? "queued" : "closed",
      );
  })();
  return rec.id;
}
