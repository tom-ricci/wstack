// Approval logic.
//
// There is exactly ONE way to approve or deny a proposal: `handleInteraction`,
// fed a Discord interaction (button click or modal submit). It checks that the
// clicking user is a configured owner (the user ID comes from Discord, not from
// any text), that the proposal is still pending, and that its payload hash
// matches both the stored hash and the hash embedded in the button.
//
// Deliberately absent: an `approve` CLI command, or any exported helper that
// takes a bare user ID. In a single-user container that is a convention, not an
// enforcement boundary — see DESIGN.md → "Hardening".
import type { Config } from "./config";
import { canonical, sha256 } from "./intake";
import { now, type ProposalRow, type Store } from "./store";

// --- Discord limits (docs.discord.com, components reference) ----------------
const CUSTOM_ID_MAX = 100;
const MODAL_TITLE_MAX = 45;
const LABEL_MAX = 45;
const TEXT_INPUT_MAX = 4000;

// Component type numbers
const C = { ActionRow: 1, Button: 2, TextInput: 4, TextDisplay: 10, Separator: 14, Container: 17, Label: 18 } as const;
const ButtonStyle = { Primary: 1, Danger: 4, Link: 5 } as const;
const IS_COMPONENTS_V2 = 1 << 15;
// Interaction types / response types
const I = { MessageComponent: 3, ModalSubmit: 5 } as const;
const R = { ChannelMessage: 4, Modal: 9 } as const;
const EPHEMERAL = 1 << 6;

const HASH_PREFIX = 32; // hex chars of the payload hash carried in custom_ids

type Action = "review" | "deny" | "submit";

export function customId(action: Action, p: Pick<ProposalRow, "id" | "hash">): string {
  const id = `al:${action}:${p.id}:${p.hash.slice(0, HASH_PREFIX)}`;
  if (id.length > CUSTOM_ID_MAX) throw new Error(`custom_id too long (${id.length})`);
  return id;
}

function parseCustomId(s: unknown): { action: Action; proposalId: string; hashPrefix: string } | null {
  if (typeof s !== "string") return null;
  const m = /^al:(review|deny|submit):(p-[0-9a-f-]{36}):([0-9a-f]{32})$/.exec(s);
  return m ? { action: m[1] as Action, proposalId: m[2]!, hashPrefix: m[3]! } : null;
}

// --- rendering (model-written text is always fenced as untrusted) ------------

/** Show model-derived text verbatim inside a code block, so markdown, mentions
 *  and look-alike "✅ owner" badges inside it render as inert text. */
function fence(text: string): string {
  return "```\n" + text.replaceAll("```", "ˋˋˋ") + "\n```";
}

/** v1: GitHub-sourced. v2: intake chat (Discord). */
interface Payload {
  version: number;
  envelope_id: string;
  kind: string;
  summary: string;
  target:
    | { source: "gh"; repo: string; thread: { type: string; number: number | null }; url: string | null }
    | { source: "discord"; channel_id: string; message_id: string; url: string };
  requested_by:
    | { author_id: number | null; author_login: string | null; author_is_owner: boolean; edited: boolean }
    | { platform: "discord"; user_id: string; is_owner: boolean; edited: boolean };
  context_envelopes?: string[];
}

/** Facts written by code from provenance — the trusted part of every view. */
function facts(p: Payload): string {
  const rb = p.requested_by;
  const owner = ("author_is_owner" in rb ? rb.author_is_owner : rb.is_owner) ? "✅ owner" : "⚠️ not owner";
  const edited = rb.edited ? " — ⚠️ comment was edited" : "";
  const lines = [`**Proposal:** \`${p.kind}\``];
  if (p.target.source === "discord") {
    lines.push(`**Where:** [intake chat](${p.target.url})`);
    lines.push(`**Requested by:** you in intake chat — ${owner}${edited}`);
  } else {
    const where = `${p.target.repo} ${p.target.thread.type} #${p.target.thread.number}`;
    lines.push(`**Where:** ${p.target.url ? `[${where}](${p.target.url})` : where}`);
    lines.push(`**Requested by:** ${"author_login" in rb ? (rb.author_login ?? "unknown") : "unknown"} — ${owner}${edited}`);
  }
  if (p.context_envelopes?.length) lines.push(`**⚠️ Context included ${p.context_envelopes.length} outside message(s)**`);
  return lines.join("\n");
}

/** The DM card posted for a new proposal (Components V2 message body). */
export function renderCard(proposal: ProposalRow) {
  const p = JSON.parse(proposal.payload) as Payload;
  return {
    flags: IS_COMPONENTS_V2,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: C.Container,
        components: [
          { type: C.TextDisplay, content: facts(p) },
          { type: C.Separator },
          { type: C.TextDisplay, content: `Intake summary (model-written, untrusted):\n${fence(p.summary)}` },
          {
            type: C.ActionRow,
            components: [
              { type: C.Button, style: ButtonStyle.Primary, label: "Review", emoji: { name: "🔍" }, custom_id: customId("review", proposal) },
              { type: C.Button, style: ButtonStyle.Danger, label: "Deny", emoji: { name: "❌" }, custom_id: customId("deny", proposal) },
              ...(p.target.url && p.target.source !== "discord"
                ? [{ type: C.Button, style: ButtonStyle.Link, label: "Open on GitHub", url: p.target.url }]
                : []),
            ],
          },
        ],
      },
    ],
  };
}

/** The card after a decision: same facts, outcome line, no buttons. Display only. */
export function renderDecided(proposal: ProposalRow, decision: { decision: string; decided_at: string; prompt_edited: number } | null) {
  const p = JSON.parse(proposal.payload) as Payload;
  const outcome = !decision
    ? `**${proposal.status}**`
    : decision.decision === "approve"
      ? `✅ **Approved** at ${decision.decided_at}${decision.prompt_edited ? " (prompt edited)" : ""}`
      : `❌ **Denied** at ${decision.decided_at}`;
  return {
    flags: IS_COMPONENTS_V2,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: C.Container,
        components: [
          { type: C.TextDisplay, content: facts(p) },
          { type: C.Separator },
          { type: C.TextDisplay, content: `Intake summary (model-written, untrusted):\n${fence(p.summary)}` },
          { type: C.TextDisplay, content: outcome },
        ],
      },
    ],
  };
}

/** The review modal: facts + editable prompt. Submit = approve. */
export function renderReviewModal(proposal: ProposalRow) {
  const p = JSON.parse(proposal.payload) as Payload;
  const title = "Review proposal";
  const label = "Prompt sent to Verity";
  if (title.length > MODAL_TITLE_MAX || label.length > LABEL_MAX) throw new Error("modal text too long");
  return {
    custom_id: customId("submit", proposal),
    title,
    components: [
      { type: C.TextDisplay, content: `${facts(p)}\n\nSubmit approves. Cancel decides nothing.` },
      {
        type: C.Label,
        label,
        description: "Edit if needed — what you submit is what Verity gets.",
        component: {
          type: C.TextInput,
          custom_id: "prompt",
          style: 2, // paragraph
          value: p.summary.slice(0, TEXT_INPUT_MAX),
          max_length: TEXT_INPUT_MAX,
          required: true,
        },
      },
    ],
  };
}

// --- the single decision entry point ----------------------------------------

export type InteractionResponse =
  | { type: typeof R.Modal; data: ReturnType<typeof renderReviewModal> }
  | { type: typeof R.ChannelMessage; data: { content: string; flags: number; allowed_mentions: { parse: [] } } };

const reply = (content: string): InteractionResponse => ({
  type: R.ChannelMessage,
  data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } },
});

/** Extract the text input value from a modal submit (Label or legacy ActionRow layout). */
function modalValue(components: any[], fieldId: string): string | null {
  for (const c of components ?? []) {
    const inner = c?.type === C.Label ? [c.component] : (c?.components ?? []);
    for (const x of inner) if (x?.custom_id === fieldId && typeof x.value === "string") return x.value;
  }
  return null;
}

/**
 * Handle a Discord interaction. Returns the response to send back to Discord, or
 * null if the interaction isn't airlock's. All state changes happen in here.
 */
export function handleInteraction(store: Store, cfg: Config, interaction: any): InteractionResponse | null {
  const parsed = parseCustomId(interaction?.data?.custom_id);
  if (!parsed) return null;

  const userId: unknown = interaction.member?.user?.id ?? interaction.user?.id;
  if (typeof userId !== "string" || !cfg.ownerDiscordIds.has(userId)) {
    return reply("You're not allowed to decide on airlock proposals.");
  }

  const proposal = store.proposal(parsed.proposalId);
  if (!proposal) return reply("That proposal doesn't exist.");
  if (proposal.status !== "pending") return reply(`Already decided: ${proposal.status}.`);
  // Integrity: payload ↔ stored hash ↔ hash carried by the button.
  if (sha256(proposal.payload) !== proposal.hash || !proposal.hash.startsWith(parsed.hashPrefix)) {
    return reply("This proposal doesn't match what was shown. Not decided.");
  }

  const expectType = parsed.action === "submit" ? I.ModalSubmit : I.MessageComponent;
  if (interaction.type !== expectType) return reply("Unexpected interaction type. Not decided.");

  switch (parsed.action) {
    case "review":
      return { type: R.Modal, data: renderReviewModal(proposal) };
    case "deny":
      if (!tryRecord(store, proposal, "deny", null, userId, String(interaction.id))) return reply("Already decided.");
      return reply("❌ Denied.");
    case "submit": {
      const raw = modalValue(interaction.data.components, "prompt");
      const prompt = raw?.trim() ?? "";
      if (!prompt) return reply("The prompt was empty. Not approved.");
      if (prompt.length > TEXT_INPUT_MAX) return reply("The prompt is too long. Not approved.");
      if (!tryRecord(store, proposal, "approve", prompt, userId, String(interaction.id))) return reply("Already decided.");
      return reply("✅ Approved. Verity will announce when it starts.");
    }
  }
}

/** record(), but a lost race (proposal no longer pending) returns false instead of throwing. */
function tryRecord(...args: Parameters<typeof record>): boolean {
  try {
    record(...args);
    return true;
  } catch (e) {
    if (e instanceof Error && e.message === "proposal is no longer pending") return false;
    throw e;
  }
}

/** Atomically decide a pending proposal and write its approval record. */
function record(
  store: Store,
  proposal: ProposalRow,
  decision: "approve" | "deny",
  promptFinal: string | null,
  userId: string,
  interactionId: string,
): void {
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
    interaction_id: interactionId,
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
           prompt_edited, decided_by_platform, decided_by_id, interaction_id, decided_at, record_hash, status)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id, rec.proposal_id, rec.decision, rec.proposal_hash, rec.summary_original, rec.prompt_final,
        rec.prompt_edited, rec.decided_by_platform, rec.decided_by_id, rec.interaction_id, rec.decided_at,
        recordHash, decision === "approve" ? "queued" : "closed",
      );
  })();
}
