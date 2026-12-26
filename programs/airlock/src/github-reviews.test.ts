// Reviews on a PR: the notification points at the PR (often ours), so the adapter
// must look the reviews up itself. GitHub is a fake; nothing reaches it.
import { beforeEach, describe, expect, test } from "bun:test";
import { parseConfig } from "./config";
import type { GitHubApi } from "./gh";
import { pollOnce, renderReview } from "./github-adapter";
import { Store } from "./store";

const BOT = 999;
const OWNER = { __typename: "User", login: "owner", databaseId: 42 };
const STRANGER = { __typename: "User", login: "someone", databaseId: 7 };
const PR_URL = "https://api.github.com/repos/o/r/pulls/5";

let reviews: any[] = [];
let lastReadAt: string | null = "2026-12-01T10:00:00Z";
let pr: Record<string, unknown> = {};
let reason = "author";
const calls: string[] = [];

const fake: GitHubApi = {
  async api(path: string, opts: { method?: string } = {}) {
    calls.push(`${opts.method ?? "GET"} ${path}`);
    if (path === "notifications") {
      const n = {
        id: "t1",
        reason,
        last_read_at: lastReadAt,
        updated_at: "2026-12-01T11:00:00Z",
        repository: { full_name: "o/r" },
        subject: { type: "PullRequest", title: "Some PR", url: PR_URL, latest_comment_url: PR_URL },
      };
      return { status: 200, headers: {}, body: [n] };
    }
    if (path === PR_URL) return { status: 200, headers: {}, body: { node_id: "PR_node" } };
    return { status: 200, headers: {}, body: null };
  },
  async graphql(query: string, vars: Record<string, string | number>) {
    if (query.includes("reviews(")) {
      expect(vars).toEqual({ owner: "o", name: "r", number: 5 });
      return { repository: { pullRequest: { state: "OPEN", isDraft: true, reviews: { nodes: reviews } } } };
    }
    // The PR itself: written by the bot, not merged — the old path skips it as our own.
    return {
      node: {
        __typename: "PullRequest",
        number: 5,
        url: "https://github.com/o/r/pull/5",
        body: "PR body",
        author: { __typename: "Bot", login: "bot", databaseId: BOT },
        merged: false,
        state: "OPEN",
        isDraft: true,
        timelineItems: { nodes: [] },
        ...pr,
      },
    };
  },
} as GitHubApi;

const cfg = parseConfig({
  agent: "ada",
  dataDir: "/tmp/unused",
  intake: "http://intake.test:8767",
  admins: ["1"],
  github: { login: "bot", owners: [42], repos: ["o/*"], reasons: ["author", "mention", "review_requested"] },
});
cfg.botUserId = BOT;

const comment = (path: string, line: number | null, body: string, edits: any[] = []) => ({
  url: `https://github.com/o/r/pull/5#discussion_${path}`,
  body,
  path,
  line,
  originalLine: 3,
  createdAt: "2026-12-01T10:05:00Z",
  ...(edits.length ? { lastEditedAt: "2026-12-01T10:40:00Z", editor: edits[0].editor } : {}),
  userContentEdits: { nodes: edits },
});

const review = (over: any = {}) => ({
  id: "R_1",
  databaseId: 1,
  url: "https://github.com/o/r/pull/5#pullrequestreview-1",
  state: "CHANGES_REQUESTED",
  body: "Overall: close.",
  createdAt: "2026-12-01T09:00:00Z", // the draft began before the last read
  submittedAt: "2026-12-01T10:30:00Z",
  author: OWNER,
  userContentEdits: { nodes: [] },
  comments: { nodes: [comment("a.nix", 12, "Rename this."), comment("b.ts", null, "Why?")] },
  ...over,
});

const silent = () => {};

beforeEach(() => {
  reviews = [];
  lastReadAt = "2026-12-01T10:00:00Z";
  calls.length = 0;
  pr = {};
  reason = "author";
});

describe("renderReview", () => {
  test("body first, then each comment under file:line", () => {
    const out = renderReview(review());
    expect(out.body).toBe(
      "Overall: close.\n\n" +
        "--- a.nix:12 (https://github.com/o/r/pull/5#discussion_a.nix)\nRename this.\n\n" +
        "--- b.ts:3 (https://github.com/o/r/pull/5#discussion_b.ts)\nWhy?",
    );
    expect(out.edited).toBe(false);
    expect(out.editorIds).toEqual([]);
  });

  test("an edit of any inline comment counts", () => {
    const edited = comment("a.nix", 1, "x", [{ editor: { login: "someone", databaseId: 7 } }]);
    const out = renderReview(review({ comments: { nodes: [edited] } }));
    expect(out.edited).toBe(true);
    expect(out.editorIds).toEqual([7]);
  });
});

describe("pollOnce: reviews on our own PR", () => {
  test("the owner's review reaches the inbox, the PR body doesn't", async () => {
    reviews = [review()];
    const s = new Store(":memory:");
    expect(await pollOnce(s, cfg, fake, silent)).toEqual({ created: 1, trusted: 1 });
    const [e] = s.inbox();
    const p = e!.provenance as any;
    expect(p.action).toBe("review");
    expect(p.review_state).toBe("CHANGES_REQUESTED");
    expect(p.node_type).toBe("PullRequestReview");
    expect(p.thread_state).toBe("draft");
    expect(p.author_is_owner).toBe(true);
    expect((e!.content as any).body).toContain("Rename this.");
    expect(calls).toContain("PATCH notifications/threads/t1");
  });

  test("a second poll of the same review stores nothing new", async () => {
    reviews = [review()];
    const s = new Store(":memory:");
    await pollOnce(s, cfg, fake, silent);
    expect((await pollOnce(s, cfg, fake, silent)).created).toBe(0);
  });

  test("skips reviews submitted before the last read, and our own", async () => {
    reviews = [
      review({ id: "R_old", submittedAt: "2026-12-01T09:54:00Z" }), // before the 5-minute overlap
      review({ id: "R_bot", author: { __typename: "User", login: "bot", databaseId: BOT } }),
      review({ id: "R_draft", submittedAt: null }),
    ];
    expect((await pollOnce(new Store(":memory:"), cfg, fake, silent)).created).toBe(0);
  });

  test("never read before: only the last hour", async () => {
    lastReadAt = null; // updated_at 11:00 → window starts 10:00
    reviews = [review({ id: "R_new" }), review({ id: "R_ancient", submittedAt: "2026-11-20T10:00:00Z" })];
    expect((await pollOnce(new Store(":memory:"), cfg, fake, silent)).created).toBe(1);
  });

  test("someone else edited an inline comment → quarantine, not the inbox", async () => {
    const tampered = comment("a.nix", 1, "now says something else", [{ editor: { login: "someone", databaseId: 7 } }]);
    reviews = [review({ comments: { nodes: [tampered] } })];
    const s = new Store(":memory:");
    expect(await pollOnce(s, cfg, fake, silent)).toEqual({ created: 1, trusted: 0 });
    expect(s.inbox()).toHaveLength(0);
    expect(s.envelopes("new")).toHaveLength(1);
  });

  test("a stranger's review is quarantined", async () => {
    reviews = [review({ author: STRANGER })];
    const s = new Store(":memory:");
    expect(await pollOnce(s, cfg, fake, silent)).toEqual({ created: 1, trusted: 0 });
  });
});

describe("pollOnce: an owner's PR, with its own text", () => {
  // read at 10:00, brought back at 11:00
  const actions = async (over: Record<string, unknown>) => {
    pr = { author: OWNER, createdAt: "2026-11-30T09:00:00Z", ...over };
    const s = new Store(":memory:");
    await pollOnce(s, cfg, fake, silent);
    return s.inbox().map((e) => (e.provenance as any).action);
  };

  test("a review of an old PR brings the review, not the PR's old text", async () => {
    reviews = [review()];
    expect(await actions({})).toEqual(["review"]);
    expect(calls).toContain("PATCH notifications/threads/t1");
  });

  test("a new PR, one edited since, and one never read bring their text", async () => {
    expect(await actions({ createdAt: "2026-12-01T10:59:00Z" })).toEqual(["body"]);
    expect(await actions({ lastEditedAt: "2026-12-01T10:59:00Z" })).toEqual(["body"]);
    lastReadAt = null;
    expect(await actions({})).toEqual(["body"]);
  });

  test("being asked for a review brings an old PR's text", async () => {
    reason = "review_requested";
    expect(await actions({})).toEqual(["body"]);
  });

  test("a merge of an old PR still comes through", async () => {
    expect(await actions({ merged: true, mergedAt: "2026-12-01T10:59:00Z", mergedBy: OWNER })).toEqual(["merged"]);
  });
});
