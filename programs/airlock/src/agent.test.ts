import { describe, expect, test } from "bun:test";
import { customId, handleInteraction, renderCard, renderReviewModal } from "./approval";
import { validateTurn } from "./agent";
import type { Config } from "./config";
import { canonical, sha256 } from "./intake";
import { Store } from "./store";

const OWNER = "100000000000000001";
const cfg: Config = {
  botUserId: 1,
  repoAllowlist: ["owner/*"],
  reasons: new Set(["mention"]),
  ownerGithubIds: new Set([42]),
  ownerDiscordIds: new Set([OWNER]),
};

describe("validateTurn", () => {
  test("accepts a plain reply and a proposal", () => {
    const op = { allowEmptyMessage: false };
    expect(validateTurn({ message: "hi!", kind: "none", summary: "" }, op).kind).toBe("none");
    expect(validateTurn({ message: "card coming", kind: "change_code", summary: "In owner/repo, fix the typo." }, op).summary).toContain("typo");
  });
  test("rejects malformed output", () => {
    for (const bad of [
      { message: "", kind: "none", summary: "" },
      { message: "x", kind: "rm_rf", summary: "" },
      { message: "x", kind: "change_code", summary: "  " }, // proposal without a task
      { message: "x", kind: "none", summary: "", extra: 1 },
      { message: "x".repeat(1901), kind: "none", summary: "" },
      { message: "x", kind: "other", summary: "y".repeat(1501) },
      null,
    ]) {
      expect(() => validateTurn(bad, { allowEmptyMessage: false })).toThrow();
    }
  });
});

describe("event turns", () => {
  test("may stay silent, but a proposal still needs a task", () => {
    const ev = { allowEmptyMessage: true };
    expect(validateTurn({ message: "", kind: "none", summary: "" }, ev).message).toBe("");
    expect(() => validateTurn({ message: "", kind: "reply", summary: "" }, ev)).toThrow();
  });
  test("operator turns may not be silent", () => {
    expect(() => validateTurn({ message: "  ", kind: "none", summary: "" }, { allowEmptyMessage: false })).toThrow();
  });
});

describe("status block", () => {
  test("shows time and each proposal's state through to Verity's note", async () => {
    const { statusBlock } = await import("./agent");
    const store = new Store(":memory:");
    const mk = (summary: string) => {
      const envId = store.addEnvelope("discord", crypto.randomUUID(), { author_id: OWNER }, { body: "x" }, "chat")!;
      const payload = canonical({
        version: 2, envelope_id: envId, kind: "change_code", summary,
        target: { source: "discord", channel_id: "1", message_id: "2", url: "https://discord.com/x" },
        requested_by: { platform: "discord", user_id: OWNER, is_owner: true, edited: false },
      });
      return store.proposal(store.addProposal(envId, payload, sha256(payload)))!;
    };
    const pending = mk("pending task");
    const done = mk("finished task");
    const submit = (p: typeof done) => handleInteraction(store, cfg, {
      id: crypto.randomUUID(), type: 5, user: { id: OWNER },
      data: { custom_id: customId("submit", p), components: [{ type: 18, component: { type: 4, custom_id: "prompt", value: "go" } }] },
    });
    submit(done);
    const [a] = store.approvedQueue();
    expect(statusBlock(store)).toContain("waiting for Verity");
    store.takeApproved(a!.id);
    expect(statusBlock(store)).toContain("Verity is working on it");
    expect(store.finishApproved(a!.id, "opened https://github.com/owner/repo/pull/9")).toBe(true);
    expect(store.finishApproved(a!.id, "again")).toBe(false); // exactly once
    const s = statusBlock(store);
    expect(s).toMatch(/now \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ UTC/);
    expect(s).toContain("pending your approval");
    expect(s).toContain("pull/9");
    expect(s).toContain(pending.id.slice(0, 10));
  });
});

describe("chat proposals", () => {
  function chatProposal(store: Store) {
    const envId = store.addEnvelope("discord", "d1", { author_id: OWNER }, { body: "please do it" }, "chat")!;
    const url = "https://discord.com/channels/@me/1/2";
    const payload = canonical({
      version: 2,
      envelope_id: envId,
      kind: "change_code",
      summary: "In owner/repo, add a CONTRIBUTING.md.",
      target: { source: "discord", channel_id: "1", message_id: "2", url },
      requested_by: { platform: "discord", user_id: OWNER, is_owner: true, edited: false },
      context_envelopes: [],
    });
    return store.proposal(store.addProposal(envId, payload, sha256(payload)))!;
  }

  test("chat envelopes are not picked up by GitHub triage", () => {
    const store = new Store(":memory:");
    chatProposal(store);
    expect(store.envelopes("new")).toHaveLength(0);
  });

  test("card shows intake chat as the source, owner badge, no GitHub button", () => {
    const store = new Store(":memory:");
    const p = chatProposal(store);
    const card = renderCard(p);
    const facts = (card.components[0]!.components[0] as any).content as string;
    expect(facts).toContain("intake chat");
    expect(facts).toContain("✅ owner");
    expect(JSON.stringify(card)).not.toContain("Open on GitHub");
    expect(renderReviewModal(p).components.length).toBeLessThanOrEqual(5);
  });

  test("a chat proposal goes through the same approval path", () => {
    const store = new Store(":memory:");
    const p = chatProposal(store);
    handleInteraction(store, cfg, {
      id: "i1",
      type: 5,
      user: { id: OWNER },
      data: { custom_id: customId("submit", p), components: [{ type: 18, component: { type: 4, custom_id: "prompt", value: "In owner/repo, add a CONTRIBUTING.md." } }] },
    });
    const [a] = store.approvedQueue();
    expect(a!.proposal_id).toBe(p.id);
  });
});
