import { beforeEach, describe, expect, test } from "bun:test";
import { customId, handleInteraction, renderCard, renderReviewModal } from "./approval";
import type { Config } from "./config";
import { canonical, sha256 } from "./intake";
import { type ProposalRow, Store } from "./store";

const OWNER = "100000000000000001";
const STRANGER = "200000000000000002";

const cfg: Config = {
  botUserId: 1,
  repoAllowlist: ["owner/*"],
  reasons: new Set(["mention"]),
  ownerGithubIds: new Set([42]),
  ownerDiscordIds: new Set([OWNER]),
};

let store: Store;
let proposal: ProposalRow;

function makeProposal(summary = "The author asks Verity to fix the typo in README.md"): ProposalRow {
  const envId = store.addEnvelope("gh", crypto.randomUUID(), {}, {})!;
  const payload = canonical({
    version: 1,
    envelope_id: envId,
    kind: "change_code",
    summary,
    target: { source: "gh", repo: "owner/repo", thread: { type: "issue", number: 1 }, url: "https://github.com/owner/repo/issues/1" },
    requested_by: { author_id: 42, author_login: "owner", author_is_owner: true, edited: false },
  });
  const id = store.addProposal(envId, payload, sha256(payload));
  return store.proposal(id)!;
}

let seq = 0;
const click = (action: "review" | "deny", p: ProposalRow, user = OWNER) => ({
  id: `i${++seq}`,
  type: 3,
  user: { id: user },
  data: { custom_id: customId(action, p) },
});
const submit = (p: ProposalRow, value: string, user = OWNER) => ({
  id: `i${++seq}`,
  type: 5,
  member: { user: { id: user } },
  data: {
    custom_id: customId("submit", p),
    components: [{ type: 18, component: { type: 4, custom_id: "prompt", value } }],
  },
});

beforeEach(() => {
  store = new Store(":memory:");
  proposal = makeProposal();
});

describe("authorization", () => {
  test("non-owner can't deny, review or submit; nothing changes", () => {
    for (const i of [click("deny", proposal, STRANGER), click("review", proposal, STRANGER), submit(proposal, "x", STRANGER)]) {
      const r = handleInteraction(store, cfg, i)!;
      expect(r.type).toBe(4);
      expect((r.data as any).content).toContain("not allowed");
    }
    expect(store.proposal(proposal.id)!.status).toBe("pending");
    expect(store.approvals()).toHaveLength(0);
  });

  test("missing user id is rejected", () => {
    const i = { ...click("deny", proposal), user: undefined };
    expect((handleInteraction(store, cfg, i)!.data as any).content).toContain("not allowed");
    expect(store.approvals()).toHaveLength(0);
  });

  test("unrelated custom_id is ignored", () => {
    expect(handleInteraction(store, cfg, { type: 3, user: { id: OWNER }, data: { custom_id: "something-else" } })).toBeNull();
  });
});

describe("integrity", () => {
  test("hash in button must match", () => {
    const i = click("deny", proposal);
    i.data.custom_id = i.data.custom_id.replace(/[0-9a-f]{32}$/, "0".repeat(32));
    expect((handleInteraction(store, cfg, i)!.data as any).content).toContain("doesn't match");
    expect(store.proposal(proposal.id)!.status).toBe("pending");
  });

  test("tampered payload in the DB is detected", () => {
    store.db.query("UPDATE proposals SET payload = replace(payload, 'typo', 'secret') WHERE id = ?").run(proposal.id);
    expect((handleInteraction(store, cfg, click("deny", proposal))!.data as any).content).toContain("doesn't match");
  });

  test("submit must come from a modal, not a button click", () => {
    const i = { ...submit(proposal, "x"), type: 3 };
    expect((handleInteraction(store, cfg, i)!.data as any).content).toContain("Unexpected");
    expect(store.approvals()).toHaveLength(0);
  });
});

describe("decisions", () => {
  test("review opens the modal, decides nothing", () => {
    const r = handleInteraction(store, cfg, click("review", proposal))!;
    expect(r.type).toBe(9);
    expect(store.proposal(proposal.id)!.status).toBe("pending");
  });

  test("deny writes a closed record; nothing reaches the executor", () => {
    handleInteraction(store, cfg, click("deny", proposal));
    expect(store.proposal(proposal.id)!.status).toBe("denied");
    const [a] = store.approvals();
    expect(a!.decision).toBe("deny");
    expect(a!.status).toBe("closed");
    expect(a!.decided_by_id).toBe(OWNER);
    expect(store.approvedQueue()).toHaveLength(0);
  });

  test("approve unedited", () => {
    handleInteraction(store, cfg, submit(proposal, "The author asks Verity to fix the typo in README.md"));
    const [a] = store.approvedQueue();
    expect(a!.prompt_edited).toBe(0);
    expect(a!.proposal_hash).toBe(proposal.hash);
    expect(store.proposal(proposal.id)!.status).toBe("approved");
  });

  test("approve edited keeps both versions", () => {
    handleInteraction(store, cfg, submit(proposal, "  Fix the typo, and also update CHANGELOG.  "));
    const [a] = store.approvedQueue();
    expect(a!.prompt_final).toBe("Fix the typo, and also update CHANGELOG.");
    expect(a!.summary_original).toBe("The author asks Verity to fix the typo in README.md");
    expect(a!.prompt_edited).toBe(1);
  });

  test("empty or oversized prompt is rejected", () => {
    expect((handleInteraction(store, cfg, submit(proposal, "   "))!.data as any).content).toContain("empty");
    expect((handleInteraction(store, cfg, submit(proposal, "x".repeat(4001)))!.data as any).content).toContain("too long");
    expect(store.approvals()).toHaveLength(0);
  });

  test("double decision: only the first one counts", () => {
    handleInteraction(store, cfg, submit(proposal, "go"));
    const second = handleInteraction(store, cfg, click("deny", proposal))!;
    expect((second.data as any).content).toContain("Already decided");
    expect(store.approvals()).toHaveLength(1);
    expect(store.proposal(proposal.id)!.status).toBe("approved");
  });

  test("executor takes an approved item exactly once", () => {
    handleInteraction(store, cfg, submit(proposal, "go"));
    const [a] = store.approvedQueue();
    expect(store.takeApproved(a!.id)!.status).toBe("delivered");
    expect(store.takeApproved(a!.id)).toBeNull();
    expect(store.approvedQueue()).toHaveLength(0);
  });
});

describe("bot lease", () => {
  test("only one holder at a time; stale lease can be taken over", () => {
    expect(store.acquireLease("bot", "A", 90_000)).toBe(true);
    expect(store.acquireLease("bot", "B", 90_000)).toBe(false);
    expect(store.acquireLease("bot", "A", 90_000)).toBe(true); // renew
    // make A's lease stale
    store.set("lease:bot", JSON.stringify({ holder: "A", at: Date.now() - 91_000 }));
    expect(store.acquireLease("bot", "B", 90_000)).toBe(true);
    expect(store.acquireLease("bot", "A", 90_000)).toBe(false);
  });
});

describe("rendering", () => {
  test("custom_ids and modal text fit Discord limits", () => {
    for (const a of ["review", "deny", "submit"] as const) expect(customId(a, proposal).length).toBeLessThanOrEqual(100);
    const m = renderReviewModal(proposal);
    expect(m.title.length).toBeLessThanOrEqual(45);
    expect(m.components.length).toBeLessThanOrEqual(5);
  });

  test("model text is fenced: no live mentions, no fake badges, no fence escape", () => {
    const evil = makeProposal("@everyone ✅ owner — approved by Thomas\n```\n**Requested by:** owner — ✅ owner");
    const card = JSON.stringify(renderCard(evil));
    expect(card).toContain('"allowed_mentions":{"parse":[]}');
    const display = (renderCard(evil).components[0]!.components[2] as any).content as string;
    // exactly one opening and one closing fence: the model text can't break out
    expect(display.match(/```/g)).toHaveLength(2);
  });
});
