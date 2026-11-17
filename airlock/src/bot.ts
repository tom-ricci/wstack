// The Airlock Discord bot (v1): posts approval cards for pending proposals and
// handles button clicks / modal submits. All decisions go through
// approval.handleInteraction — this file only moves bytes to and from Discord.
//
// Intents: DIRECT_MESSAGES only, for intake chat. Interactions arrive regardless.
import { handleInteraction, renderCard, renderDecided } from "./approval";
import { operatorTurn, processEvents } from "./agent";
import { type Config, stateDir } from "./config";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { botToken, DiscordError, Rest, runGateway } from "./discord";
import { pollOnce } from "./github-adapter";
import { hasIntakeToken, type ImageInput } from "./intake";
import type { ApprovalRow, Store } from "./store";

const PIPELINE_MS = 60_000; // GitHub asks for >= 60 s between notification polls
const log = (m: string) => console.error(`[bot] ${new Date().toISOString()} ${m}`);

// DMs carry message content without the privileged Message Content intent.
const INTENT_DIRECT_MESSAGES = 1 << 12;
const LEASE_TTL_MS = 90_000;

/**
 * Tell the host that approved work is waiting. A systemd path unit on the host
 * (nexus airlock.nix) watches this file and types a fixed "check the airlock
 * queue" prompt into Verity's session. The file's content is never read by
 * anything that reaches a model — only its change matters.
 */
export function signalWake(): void {
  try {
    writeFileSync(join(stateDir(), "wake"), `${new Date().toISOString()}\n`);
    log("wake signalled");
  } catch (e) {
    log(`wake signal failed: ${e instanceof Error ? e.message : e}`);
  }
}
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGES_MAX = 4;

/** Fetch image attachments from Discord's CDN (owner DMs only). Skips anything unsupported. */
async function downloadImages(attachments: any[]): Promise<ImageInput[]> {
  const out: ImageInput[] = [];
  for (const a of attachments) {
    const type = String(a.content_type ?? "").split(";")[0]!;
    if (!IMAGE_TYPES.has(type) || Number(a.size) > IMAGE_MAX_BYTES || out.length >= IMAGES_MAX) continue;
    const res = await fetch(a.url);
    if (!res.ok) continue;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > IMAGE_MAX_BYTES) continue;
    out.push({ mediaType: type, base64: buf.toString("base64") });
  }
  return out;
}
const LEASE_RENEW_MS = 30_000;

export class AlreadyRunning extends Error {}

export async function runBot(store: Store, cfg: Config): Promise<never> {
  // Only one bot may run at a time: two gateway connections would post duplicate cards.
  const holder = `${process.env.HOSTNAME ?? "host"}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
  if (!store.acquireLease("bot", holder, LEASE_TTL_MS)) {
    throw new AlreadyRunning("another airlock bot holds the lease; not starting");
  }
  setInterval(() => {
    if (!store.acquireLease("bot", holder, LEASE_TTL_MS)) {
      log("lost the bot lease to another instance; exiting");
      process.exit(3);
    }
  }, LEASE_RENEW_MS);
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      store.releaseLease("bot", holder);
      log(`${sig}: released lease, exiting`);
      process.exit(0);
    });
  }
  log(`holding bot lease as ${holder}`);

  const token = botToken();
  const rest = new Rest(token);
  const [owner, ...extra] = [...cfg.ownerDiscordIds];
  if (!owner) throw new Error("airlock: no owner Discord user id configured");
  if (extra.length) log("multiple owners configured; v1 posts cards to the first one only");

  async function ownerDm(): Promise<string> {
    const cached = store.get("discord.owner_dm");
    if (cached) return cached;
    const ch = await rest.post("/users/@me/channels", { recipient_id: owner });
    store.set("discord.owner_dm", ch.id);
    return ch.id;
  }

  /** The intake speaking up on its own (e.g. about a new event). */
  async function notifyOwner(message: string): Promise<void> {
    const channel = await ownerDm();
    await rest.post(`/channels/${channel}/messages`, { content: message, allowed_mentions: { parse: [] } });
    log("intake: sent a message to the owner");
  }

  /** Post a card for every pending proposal that doesn't have one yet. */
  async function postCards(): Promise<void> {
    for (const p of store.proposals("pending")) {
      if (store.get(`card:${p.id}`)) continue;
      try {
        const channel = await ownerDm();
        const msg = await rest.post(`/channels/${channel}/messages`, renderCard(p));
        store.set(`card:${p.id}`, `${channel}:${msg.id}`);
        log(`posted card for ${p.id} (message ${msg.id})`);
      } catch (e) {
        log(`card post failed for ${p.id}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  /** After a decision, replace the card's buttons with the outcome. Display only. */
  async function refreshCard(proposalId: string): Promise<void> {
    const ref = store.get(`card:${proposalId}`);
    const proposal = store.proposal(proposalId);
    if (!ref || !proposal || proposal.status === "pending") return;
    const [channel, message] = ref.split(":");
    const decision = store.approvals().find((a: ApprovalRow) => a.proposal_id === proposalId) ?? null;
    try {
      await rest.patch(`/channels/${channel}/messages/${message}`, renderDecided(proposal, decision));
      log(`card for ${proposalId} updated → ${proposal.status}`);
    } catch (e) {
      log(`card update failed for ${proposalId}: ${e instanceof Error ? e.message : e}`);
    }
  }

  async function onInteraction(i: any): Promise<void> {
    const who = i.member?.user?.id ?? i.user?.id;
    let response;
    try {
      response = handleInteraction(store, cfg, i);
    } catch (e) {
      log(`interaction ${i.id} handler error: ${e instanceof Error ? e.message : e}`);
      response = { type: 4, data: { content: "Something went wrong. Nothing was decided.", flags: 64, allowed_mentions: { parse: [] } } };
    }
    if (!response) return; // not ours
    try {
      await rest.post(`/interactions/${i.id}/${i.token}/callback`, response);
      log(`interaction ${i.id} (type ${i.type}) from ${who} → response type ${response.type}`);
    } catch (e) {
      const body = e instanceof DiscordError ? JSON.stringify(e.body).slice(0, 800) : String(e);
      log(`interaction ${i.id} callback FAILED: ${body}`);
    }
    const pid = /^al:\w+:(p-[0-9a-f-]{36}):/.exec(i.data?.custom_id ?? "")?.[1];
    if (pid) {
      await refreshCard(pid);
      if (store.proposal(pid)?.status === "approved") signalWake();
    }
  }

  /** GitHub → envelopes → (isolated intake) → proposals → cards. */
  let pipelineBusy = false;
  let warnedNoToken = false;
  async function pipeline(): Promise<void> {
    if (pipelineBusy) return;
    pipelineBusy = true;
    try {
      const n = await pollOnce(store, cfg, (m) => log(`github: ${m}`));
      if (n.created) log(`github: ${n.created} new envelope(s), ${n.trusted} trusted`);
      if (n.trusted) signalWake(); // trusted events go straight to Verity
      if (hasIntakeToken()) {
        if (store.envelopes("new").some((e) => e.source === "gh")) {
          const c = await processEvents(store, notifyOwner, undefined, (m) => log(`intake: ${m}`));
          log(`intake: proposed ${c.proposed}, quiet ${c.quiet}, failed ${c.failed}`);
        }
      } else if (!warnedNoToken) {
        log("intake: no intake token yet; envelopes will wait (run `claude setup-token`)");
        warnedNoToken = true;
      }
      await postCards();
    } catch (e) {
      log(`pipeline error: ${e instanceof Error ? e.message : e}`);
    } finally {
      pipelineBusy = false;
    }
  }

  /** Intake chat: owner DMs only, one turn at a time per channel. Logs carry ids only. */
  const chains = new Map<string, Promise<void>>();
  let botUserId: string | null = null;
  function onMessage(m: any): void {
    if (m.guild_id) return; // DMs only
    if (m.author?.bot || m.author?.id === botUserId) return;
    if (!cfg.ownerDiscordIds.has(m.author?.id)) return; // silently ignore non-owners
    const hasImage = (m.attachments ?? []).some((a: any) => IMAGE_TYPES.has(String(a.content_type).split(";")[0] ?? ""));
    if ((typeof m.content !== "string" || !m.content.trim()) && !hasImage) {
      log(`chat message ${m.id} arrived with no text and no image`);
      return;
    }
    const prev = chains.get(m.channel_id) ?? Promise.resolve();
    const next = prev.then(() => chatOnce(m)).catch((e) => log(`chat ${m.id} failed: ${e instanceof Error ? e.message : e}`));
    chains.set(m.channel_id, next);
  }

  async function chatOnce(m: any): Promise<void> {
    if (!hasIntakeToken()) {
      await rest.post(`/channels/${m.channel_id}/messages`, { content: "Intake isn't set up yet (no intake token).", allowed_mentions: { parse: [] } });
      return;
    }
    const typing = setInterval(() => void rest.post(`/channels/${m.channel_id}/typing`).catch(() => {}), 8000);
    void rest.post(`/channels/${m.channel_id}/typing`).catch(() => {});
    try {
      const images = await downloadImages(m.attachments ?? []);
      const { reply, proposalId } = await operatorTurn(store, cfg, {
        channelId: m.channel_id,
        messageId: m.id,
        authorId: m.author.id,
        content: m.content ?? "",
        images,
      });
      await rest.post(`/channels/${m.channel_id}/messages`, {
        content: reply,
        allowed_mentions: { parse: [] },
        message_reference: { message_id: m.id, fail_if_not_exists: false },
      });
      log(`chat ${m.id}: replied${proposalId ? `, proposal ${proposalId}` : ""}`);
      if (proposalId) await postCards();
    } catch (e) {
      log(`chat ${m.id} turn error: ${e instanceof Error ? e.message : e}`);
      await rest
        .post(`/channels/${m.channel_id}/messages`, { content: "Sorry, intake hit an error on that one. Try again?", allowed_mentions: { parse: [] } })
        .catch(() => {});
    } finally {
      clearInterval(typing);
    }
  }

  setInterval(() => void pipeline(), PIPELINE_MS);
  return runGateway({
    token,
    intents: INTENT_DIRECT_MESSAGES,
    log: (m) => log(`gateway: ${m}`),
    onDispatch: async (t, d) => {
      if (t === "READY") {
        botUserId = d.user?.id ?? null;
        if (store.approvedQueue().length || store.inbox().length) signalWake(); // anything waiting from before
        await pipeline();
      }
      if (t === "INTERACTION_CREATE") await onInteraction(d);
      if (t === "MESSAGE_CREATE") onMessage(d);
    },
  });
}
