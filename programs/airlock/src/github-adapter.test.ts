import { describe, expect, test } from "bun:test";
import { isAutomated } from "./github-adapter";

describe("isAutomated", () => {
  test("bots are automated, people aren't", () => {
    expect(isAutomated({ __typename: "Bot", login: "cloudflare-pages" })).toBe(true);
    expect(isAutomated({ __typename: "User", login: "dependabot[bot]" })).toBe(true);
    expect(isAutomated({ __typename: "User", login: "tom-ricci" })).toBe(false);
    expect(isAutomated(null)).toBe(false);
  });
});

import { stateChange } from "./github-adapter";
import { Store } from "./store";

describe("stateChange", () => {
  const owner = { __typename: "User", login: "owner", databaseId: 42 };
  test("merged PR → merged by mergedBy (not the PR author)", () => {
    const pr = { merged: true, mergedAt: "2026-11-17T03:21:01Z", mergedBy: owner, author: { databaseId: 1 }, timelineItems: { nodes: [] } };
    expect(stateChange(pr, null)).toEqual({ action: "merged", actor: owner, at: "2026-11-17T03:21:01Z" });
  });
  test("closed / reopened from the timeline", () => {
    const iss = (t: string) => ({ timelineItems: { nodes: [{ __typename: t, createdAt: "2026-11-17T03:00:00Z", actor: owner }] } });
    expect(stateChange(iss("ClosedEvent"), null)?.action).toBe("closed");
    expect(stateChange(iss("ReopenedEvent"), null)?.action).toBe("reopened");
  });
  test("a change older than the last read isn't this notification", () => {
    const pr = { merged: true, mergedAt: "2026-11-17T01:00:00Z", mergedBy: owner, timelineItems: { nodes: [] } };
    expect(stateChange(pr, "2026-11-17T02:00:00Z")).toBeNull();
    expect(stateChange({ timelineItems: { nodes: [] } }, null)).toBeNull(); // plain body
  });
});

describe("inbox", () => {
  test("trusted envelopes skip intake and are acked exactly once", () => {
    const s = new Store(":memory:");
    const id = s.addEnvelope("gh", "k1", { trusted: true }, { body: "" }, "trusted")!;
    s.addEnvelope("gh", "k2", { trusted: false }, { body: "" });
    expect(s.envelopes("new")).toHaveLength(1); // only the untrusted one goes to intake
    expect(s.inbox().map((e) => e.id)).toEqual([id]);
    expect(s.ackInbox(id)).toBe(true);
    expect(s.ackInbox(id)).toBe(false);
    expect(s.inbox()).toHaveLength(0);
  });
});
