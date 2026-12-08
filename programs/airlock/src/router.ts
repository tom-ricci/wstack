// The front door's one routing rule.
//
// airlock is the single way things from outside reach its agent. Adapters only report
// what happened and who did it (an identity verified by the platform). This router —
// the only place trust is decided — picks the lane:
//
//   direct      → straight to the agent, no card   (a trusted identity, unedited by others)
//   quarantine  → intake → admin's card → agent
//
// Adapters never pick a lane or write an envelope's status; they call `ingest`.
import type { Config } from "./config";
import type { Store } from "./store";

export type Lane = "direct" | "quarantine";

/** Identity facts an adapter must report, verified by the platform (never from text). */
export interface Identity {
  platform: "github" | "discord" | string;
  /** The account that acted (wrote it, merged it, sent it). */
  actor_id: string | number | null;
  /** Every account that edited the content after it was written (empty if none). */
  editor_ids: (string | number | null)[];
}

function trustedIds(cfg: Config, platform: string): Set<string> {
  if (platform === "github") return new Set([...cfg.ownerGithubIds].map(String));
  if (platform === "discord") return new Set(cfg.ownerDiscordIds);
  return new Set(); // unknown platforms are never trusted
}

/** Direct only if a trusted identity acted and every editor (if any) is trusted too. */
export function route(cfg: Config, id: Identity): Lane {
  const ok = trustedIds(cfg, id.platform);
  const isOk = (x: string | number | null) => x !== null && ok.has(String(x));
  return isOk(id.actor_id) && id.editor_ids.every(isOk) ? "direct" : "quarantine";
}

/** The only way adapters store an envelope. Returns its id and lane, or null if already stored. */
export function ingest(
  store: Store,
  cfg: Config,
  e: { source: string; dedupeKey: string; identity: Identity; provenance: object; content: object },
): { id: string; lane: Lane } | null {
  const lane = route(cfg, e.identity);
  const id = store.addEnvelope(
    e.source,
    e.dedupeKey,
    { ...e.provenance, identity: e.identity, lane },
    e.content,
    lane === "direct" ? "trusted" : "new",
  );
  return id ? { id, lane } : null;
}
