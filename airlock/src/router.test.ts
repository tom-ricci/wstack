import { describe, expect, test } from "bun:test";
import type { Config } from "./config";
import { ingest, route } from "./router";
import { Store } from "./store";

const cfg: Config = {
  botUserId: 1,
  repoAllowlist: ["owner/*"],
  reasons: new Set(["mention"]),
  ownerGithubIds: new Set([42]),
  ownerDiscordIds: new Set(["100000000000000001"]),
};

describe("route", () => {
  test("trusted identity, unedited or only self-edited → direct", () => {
    expect(route(cfg, { platform: "github", actor_id: 42, editor_ids: [] })).toBe("direct");
    expect(route(cfg, { platform: "github", actor_id: 42, editor_ids: [42, 42] })).toBe("direct");
    expect(route(cfg, { platform: "discord", actor_id: "100000000000000001", editor_ids: [] })).toBe("direct");
  });
  test("anyone else, any foreign editor, or an unknown platform → quarantine", () => {
    expect(route(cfg, { platform: "github", actor_id: 7, editor_ids: [] })).toBe("quarantine");
    expect(route(cfg, { platform: "github", actor_id: null, editor_ids: [] })).toBe("quarantine");
    expect(route(cfg, { platform: "github", actor_id: 42, editor_ids: [42, 1] })).toBe("quarantine"); // the bot edited it
    expect(route(cfg, { platform: "github", actor_id: 42, editor_ids: [null] })).toBe("quarantine");
    // an owner's GitHub id isn't trusted on another platform
    expect(route(cfg, { platform: "discord", actor_id: 42, editor_ids: [] })).toBe("quarantine");
    expect(route(cfg, { platform: "grok", actor_id: 42, editor_ids: [] })).toBe("quarantine");
  });
});

describe("ingest", () => {
  test("lane decides the status; adapters can't pick it", () => {
    const s = new Store(":memory:");
    const a = ingest(s, cfg, { source: "gh", dedupeKey: "a", identity: { platform: "github", actor_id: 42, editor_ids: [] }, provenance: {}, content: {} })!;
    const b = ingest(s, cfg, { source: "gh", dedupeKey: "b", identity: { platform: "github", actor_id: 7, editor_ids: [] }, provenance: {}, content: {} })!;
    expect(a.lane).toBe("direct");
    expect(b.lane).toBe("quarantine");
    expect(s.inbox().map((e) => e.id)).toEqual([a.id]);
    expect(s.envelopes("new").map((e) => e.id)).toEqual([b.id]);
    expect((s.envelope(a.id)!.provenance as any).lane).toBe("direct");
    expect(ingest(s, cfg, { source: "gh", dedupeKey: "a", identity: { platform: "github", actor_id: 42, editor_ids: [] }, provenance: {}, content: {} })).toBeNull();
  });
});
