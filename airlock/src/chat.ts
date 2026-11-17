// Intake chat (v1): the owner talks to the intake in the Airlock bot's DM.
//
// Each turn is ONE isolated, toolless model run (runIsolated) that returns
// {message, kind, summary}. If kind != "none", code turns it into a normal
// proposal; the card and approval flow are unchanged.
//
// v1 rule (DESIGN.md → "Intake chat"): the chat context contains ONLY the owner's
// messages and the intake's own replies — never envelope content from other
// people. Otherwise a stranger's text could shape a proposal whose card says
// "requested by owner".
import type { Config } from "./config";
import { canonical, KINDS, type Kind, runIsolated, sha256 } from "./intake";
import type { Store } from "./store";

const MESSAGE_MAX = 1900; // Discord message limit is 2000
const SUMMARY_MAX = 1500; // keeps the card under Components V2's text limit
const HISTORY_TURNS = 20;

const CHAT_SCHEMA = {
  type: "object",
  properties: {
    message: { type: "string", maxLength: MESSAGE_MAX },
    kind: { type: "string", enum: KINDS },
    summary: { type: "string", maxLength: SUMMARY_MAX },
  },
  required: ["message", "kind", "summary"],
  additionalProperties: false,
};

const SYSTEM_PROMPT = `You are the intake desk of Airlock, chatting in a Discord DM with the operator.
Verity is the operator's AI assistant: a Claude Code agent with GitHub access to the
operator's repositories. You have no tools and cannot do anything yourself. Your job is to
chat with the operator and help turn what they want into a clear task for Verity.

Each turn, return:
- message: your reply to the operator. Concise, Discord markdown, at most ${MESSAGE_MAX} characters.
- kind: if the operator wants something sent to Verity now, the type of task:
  reply | review_pr | change_code | open_issue | other. Otherwise "none".
- summary: if kind is not "none", the complete task for Verity, written as a
  self-contained instruction. Verity will see ONLY this text, not this chat, so include
  repository names, file paths, links and any details or acceptance criteria from the
  conversation. At most ${SUMMARY_MAX} characters. If kind is "none", an empty string.

Only propose when the operator asks for something to be done or clearly confirms it. If a
request is ambiguous, ask a short clarifying question instead (kind "none"). When you do
propose, say in your message that an approval card is coming. Nothing happens until the
operator approves that card.`;

export interface ChatDecision {
  message: string;
  kind: Kind;
  summary: string;
}

export function validateChat(x: unknown): ChatDecision {
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw new Error("chat output is not an object");
  const keys = Object.keys(x).sort().join(",");
  if (keys !== "kind,message,summary") throw new Error(`unexpected keys: ${keys}`);
  const { message, kind, summary } = x as Record<string, unknown>;
  if (typeof message !== "string" || !message.trim()) throw new Error("empty message");
  if (message.length > MESSAGE_MAX) throw new Error("message too long");
  if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) throw new Error(`bad kind: ${kind}`);
  if (typeof summary !== "string" || summary.length > SUMMARY_MAX) throw new Error("bad summary");
  if (kind !== "none" && !summary.trim()) throw new Error("proposal without a summary");
  return { message: message.trim(), kind: kind as Kind, summary: summary.trim() };
}

function renderPrompt(history: { role: string; content: string }[]): string {
  const lines = history.map((m) => `${m.role === "owner" ? "Operator" : "Intake"}: ${m.content}`);
  return `${SYSTEM_PROMPT}\n\nConversation so far (most recent last):\n\n${lines.join("\n\n")}\n\nRespond to the operator's latest message.`;
}

export interface ChatInput {
  channelId: string;
  messageId: string;
  authorId: string;
  content: string;
}

/** One chat turn. The caller has already checked that the author is an owner. */
export async function chatTurn(
  store: Store,
  cfg: Config,
  input: ChatInput,
  model?: string,
): Promise<{ reply: string; proposalId: string | null }> {
  store.addChatMessage(input.channelId, "owner", input.content, input.messageId);
  const decision = validateChat(await runIsolated(renderPrompt(store.recentChat(input.channelId, HISTORY_TURNS)), CHAT_SCHEMA, model));
  store.addChatMessage(input.channelId, "intake", decision.message);
  if (decision.kind === "none") return { reply: decision.message, proposalId: null };

  // The chat message is recorded as an envelope so every proposal points at its input.
  const url = `https://discord.com/channels/@me/${input.channelId}/${input.messageId}`;
  const isOwner = cfg.ownerDiscordIds.has(input.authorId);
  const envId = store.addEnvelope(
    "discord",
    `discord:${input.channelId}:${input.messageId}`,
    { channel_id: input.channelId, message_id: input.messageId, author_id: input.authorId, author_is_owner: isOwner, url },
    { body: input.content },
    "chat",
  );
  if (!envId) return { reply: decision.message, proposalId: null }; // duplicate delivery

  // Authority-bearing fields come from code, not the model.
  const payload = canonical({
    version: 2,
    envelope_id: envId,
    kind: decision.kind,
    summary: decision.summary,
    target: { source: "discord", channel_id: input.channelId, message_id: input.messageId, url },
    requested_by: { platform: "discord", user_id: input.authorId, is_owner: isOwner, edited: false },
    // Which envelopes were in the model's context this turn. Always empty in v1.
    context_envelopes: [],
  });
  const proposalId = store.addProposal(envId, payload, sha256(payload));
  return { reply: decision.message, proposalId };
}
