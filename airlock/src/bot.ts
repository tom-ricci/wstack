// The Airlock Discord bot (v1): posts approval cards for pending proposals and
// handles button clicks / modal submits. All decisions go through
// approval.handleInteraction — this file only moves bytes to and from Discord.
//
// Intents: 0. Interactions arrive regardless of intents. (DIRECT_MESSAGES gets
// added when intake chat is built.)
import { handleInteraction, renderCard, renderDecided } from "./approval";
import type { Config } from "./config";
import { botToken, DiscordError, Rest, runGateway } from "./discord";
import type { ApprovalRow, Store } from "./store";

const CARD_SCAN_MS = 15_000;
const log = (m: string) => console.error(`[bot] ${new Date().toISOString()} ${m}`);

export async function runBot(store: Store, cfg: Config): Promise<never> {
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
    if (pid) await refreshCard(pid);
  }

  setInterval(() => void postCards(), CARD_SCAN_MS);
  return runGateway({
    token,
    intents: 0,
    log: (m) => log(`gateway: ${m}`),
    onDispatch: async (t, d) => {
      if (t === "READY") await postCards();
      if (t === "INTERACTION_CREATE") await onInteraction(d);
    },
  });
}
