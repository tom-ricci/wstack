// Shared by the tests: a config, and proposals made the way airlock makes them.
import type { Payload } from "./approval";
import { type Config, parseConfig } from "./config";
import type { GHResponse, GitHubApi } from "./gh";
import { canonical, sha256 } from "./intake";
import type { ProposalRow, Store } from "./store";

export const OWNER = "100000000000000001";
export const STRANGER = "200000000000000002";

export function testConfig(): Config {
  const cfg = parseConfig({
    agent: "ada",
    agentName: "Ada",
    dataDir: "/tmp/unused",
    intake: "http://intake.test:8767",
    admins: [OWNER],
    github: { login: "bot", owners: [42], repos: ["owner/*"], reasons: ["mention"] },
  });
  cfg.botUserId = 1;
  return cfg;
}

export function githubProposal(store: Store, summary = "The author asks Ada to fix the typo in README.md"): ProposalRow {
  const envId = store.addEnvelope("gh", crypto.randomUUID(), {}, {})!;
  const payload = canonical({
    version: 1,
    envelope_id: envId,
    kind: "change_code",
    summary,
    target: { source: "gh", repo: "owner/repo", thread: { type: "issue", number: 1 }, url: "https://github.com/owner/repo/issues/1" },
    requested_by: { author_id: 7, author_login: "someone", author_is_owner: false, edited: false },
  } satisfies Payload);
  return store.proposal(store.addProposal(envId, payload, sha256(payload)))!;
}

export function chatProposal(store: Store, summary = "In owner/repo, add a CONTRIBUTING.md."): ProposalRow {
  const dm = crypto.randomUUID();
  const envId = store.addEnvelope("chat", `chat:${dm}`, { author_id: OWNER }, { body: "please do it" }, "chat")!;
  const payload = canonical({
    version: 3,
    envelope_id: envId,
    kind: "change_code",
    summary,
    target: { source: "chat", dm_id: dm },
    requested_by: { platform: "discord", user_id: OWNER, is_owner: true, edited: false },
  } satisfies Payload);
  return store.proposal(store.addProposal(envId, payload, sha256(payload)))!;
}

/** GitHub as airlock sees it: notifications pointing at comments, and what each call was. */
export function fakeGitHub(notifications: any[], nodes: Record<string, any>) {
  const calls: string[] = [];
  const gh: GitHubApi = {
    async api(path, opts = {}): Promise<GHResponse> {
      calls.push(`${opts.method ?? "GET"} ${path}`);
      if (path === "notifications") return { status: 200, headers: { "x-poll-interval": "60" }, body: notifications };
      if (path.startsWith("notifications/threads/")) return { status: 205, headers: {} as Record<string, string>, body: null };
      const node = Object.keys(nodes).find((k) => path.endsWith(k));
      return { status: 200, headers: {}, body: { node_id: node } };
    },
    async graphql(_q, vars) {
      return { node: nodes[vars.id!] ?? null };
    },
    async whoami() {
      return { login: "bot", id: 1 };
    },
  };
  return { gh, calls };
}

export const notification = (id: string, repo: string, comment: string) => ({
  id,
  repository: { full_name: repo },
  reason: "mention",
  subject: { type: "Issue", title: "Typo", url: `https://api.github.com/repos/${repo}/issues/3`, latest_comment_url: `https://api.github.com/repos/${repo}/issues/comments/${comment}` },
});

export const comment = (authorId: number, login: string, body: string) => ({
  __typename: "IssueComment", databaseId: 9, url: "https://github.com/owner/repo/issues/3#c", body,
  author: { __typename: "User", login, databaseId: authorId }, createdAt: "2026-12-06T12:00:00Z",
  userContentEdits: { nodes: [] }, issue: { state: "OPEN" }, pullRequest: null,
});
