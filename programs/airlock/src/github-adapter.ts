// GitHub source adapter.
//
// Polls the bot's notifications and turns each relevant one into an envelope.
// Everything in `provenance` comes from GitHub's API metadata, never from text a
// user wrote; everything user-written goes in `content` and is untrusted.
import { type Config, repoAllowed } from "./config";
import { GHError, type GHResponse, type GitHubApi } from "./gh";
import { ingest } from "./router";
import type { Store } from "./store";

const ACTOR = "__typename login ... on User { databaseId } ... on Bot { databaseId }";
const AUTHOR = `author { ${ACTOR} }`;
// userContentEdits lists every editor, not just the latest one.
const EDIT = "createdAt lastEditedAt includesCreatedEdit editor { login } userContentEdits(first: 50) { nodes { editor { login ... on User { databaseId } } } }";
// what became of the thread itself: open, draft, closed or merged
const ISSUE_STATE = "issue { state }";
const PR_STATE = "pullRequest { state isDraft }";
const STATE_EVENT = (t: string) => `... on ${t} { createdAt actor { ${ACTOR} } }`;

// One query covers every kind of node a notification can point at.
export const NODE_QUERY = `
query($id: ID!) {
  node(id: $id) {
    __typename
    ... on IssueComment { databaseId url body ${AUTHOR} ${EDIT} ${ISSUE_STATE} ${PR_STATE} }
    ... on PullRequestReviewComment { databaseId url body ${AUTHOR} ${EDIT} ${PR_STATE} }
    ... on PullRequestReview { databaseId url body ${AUTHOR} ${EDIT} ${PR_STATE} }
    ... on Issue {
      state number url body ${AUTHOR} ${EDIT}
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT, REOPENED_EVENT]) { nodes { __typename ${STATE_EVENT("ClosedEvent")} ${STATE_EVENT("ReopenedEvent")} } }
    }
    ... on PullRequest {
      state isDraft number url body ${AUTHOR} ${EDIT}
      merged mergedAt mergedBy { ${ACTOR} }
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT, REOPENED_EVENT]) { nodes { __typename ${STATE_EVENT("ClosedEvent")} ${STATE_EVENT("ReopenedEvent")} } }
    }
  }
}`;

// A PR's submitted reviews, each with its inline comments. A review notification
// points at the PR itself (whose author is often us), never at the review, so
// reviews are looked up by the PR. Up to 20 reviews x 50 comments a poll.
export const REVIEWS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state isDraft
      reviews(last: 20) {
        nodes {
          id databaseId url state body submittedAt ${AUTHOR} ${EDIT}
          comments(first: 50) { nodes { url body path line originalLine ${EDIT} } }
        }
      }
    }
  }
}`;

export interface GithubProvenance {
  repo: string;
  thread: { type: string; number: number | null };
  node_type: string;
  comment_id: number | null;
  url: string | null;
  author_id: number | null;
  author_login: string | null;
  author_is_owner: boolean;
  author_is_bot?: boolean;
  edited: boolean;
  /** What happened: a comment/body, or a state change by `author_*` (the actor). */
  action?: "comment" | "body" | "merged" | "closed" | "reopened" | "review";
  /** For a review: APPROVED, CHANGES_REQUESTED or COMMENTED. */
  review_state?: string;
  /** The issue or PR as it stands: open, draft, closed or merged. */
  thread_state?: string;

  reason: string;
  created_at: string | null;
}

export interface GithubContent {
  thread_title: string;
  body: string;
}

const THREAD_TYPES: Record<string, string> = { Issue: "issue", PullRequest: "pull" };

function threadNumber(subjectUrl: string | null | undefined): number | null {
  // .../repos/{owner}/{repo}/issues/{n}  or  .../pulls/{n}
  const tail = subjectUrl?.replace(/\/+$/, "").split("/").pop();
  return tail && /^\d+$/.test(tail) ? Number(tail) : null;
}

/** Conservative: any sign of an edit counts. Users with write access can edit
 *  other people's comments, so an edited comment can't be trusted as its author's. */
export function isEdited(node: any): boolean {
  return Boolean(node?.lastEditedAt || node?.includesCreatedEdit || node?.editor);
}

/** GitHub App / bot accounts: typename Bot, or the "[bot]" login suffix. */
export function isAutomated(author: { __typename?: string; login?: string } | null | undefined): boolean {
  return author?.__typename === "Bot" || Boolean(author?.login?.endsWith("[bot]"));
}

/** For an Issue/PR node: the state change this notification is about, if any. */
export function stateChange(
  node: any,
  lastReadAt: string | null,
): { action: "merged" | "closed" | "reopened"; actor: any; at: string } | null {
  const since = lastReadAt ? Date.parse(lastReadAt) : 0;
  if (node?.merged && node.mergedAt && Date.parse(node.mergedAt) >= since) {
    return { action: "merged", actor: node.mergedBy ?? {}, at: node.mergedAt };
  }
  const ev = node?.timelineItems?.nodes?.[0];
  if (ev?.createdAt && Date.parse(ev.createdAt) >= since && !node?.merged) {
    return { action: ev.__typename === "ReopenedEvent" ? "reopened" : "closed", actor: ev.actor ?? {}, at: ev.createdAt };
  }
  return null;
}

/** One review as one text: its body, then each inline comment under its file:line,
 *  so the whole review is read together. Editors and the edited flag cover every
 *  part whose text is included. */
export function renderReview(review: any): { body: string; editorIds: (number | null)[]; edited: boolean } {
  const parts = [review, ...(review.comments?.nodes ?? [])];
  const editorIds = parts.flatMap((x: any) =>
    (x.userContentEdits?.nodes ?? []).map((e: any) => e?.editor?.databaseId ?? null),
  );
  const sections = [String(review.body ?? "").trim()].filter(Boolean);
  for (const c of review.comments?.nodes ?? []) {
    const line = c.line ?? c.originalLine;
    sections.push(`--- ${c.path}${line ? `:${line}` : ""} (${c.url})\n${String(c.body ?? "").trim()}`);
  }
  return { body: sections.join("\n\n"), editorIds, edited: editorIds.length > 0 || parts.some(isEdited) };
}

/** Open, draft, closed or merged, from an issue's or PR's own fields. */
export function threadState(t: { state?: string; isDraft?: boolean } | null | undefined): string | undefined {
  if (!t?.state) return undefined;
  return t.state === "OPEN" && t.isDraft ? "draft" : t.state.toLowerCase();
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Envelopes for a PR's reviews submitted since this thread was last read. */
async function ingestReviews(store: Store, cfg: Config, gh: GitHubApi, n: any, result: PollResult, log: typeof console.error) {
  const repo: string = n.repository.full_name;
  const [owner, name] = repo.split("/");
  const number = threadNumber(n.subject?.url);
  if (!owner || !name || number === null) return;
  // Overlap the last read by a few minutes (a review can land between our lookup and
  // marking the thread read; dedupe drops repeats). Never read before: only the last
  // hour, not the PR's whole history.
  const since = n.last_read_at ? Date.parse(n.last_read_at) - 5 * MINUTE : Date.parse(n.updated_at) - HOUR;

  // number goes as a JSON number: the query's $number is a GraphQL Int
  const data = await gh.graphql(REVIEWS_QUERY, { owner, name, number });
  for (const r of data?.repository?.pullRequest?.reviews?.nodes ?? []) {
    // submittedAt, not createdAt: a review is created when its draft starts.
    if (!r.submittedAt || Date.parse(r.submittedAt) < since) continue;
    const actor = r.author ?? {};
    const actorId: number | null = actor.databaseId ?? null;
    if (actorId === cfg.botUserId) continue;
    const { body, editorIds, edited } = renderReview(r);
    const provenance: GithubProvenance = {
      repo,
      thread: { type: "pull", number },
      node_type: "PullRequestReview",
      comment_id: r.databaseId ?? null,
      url: r.url ?? null,
      author_id: actorId,
      author_login: actor.login ?? null,
      author_is_owner: actorId !== null && cfg.ownerGithubIds.has(actorId),
      author_is_bot: isAutomated(actor),
      edited,
      reason: n.reason,
      created_at: r.submittedAt,
      action: "review",
      review_state: r.state,
      thread_state: threadState(data.repository.pullRequest),
    };
    const stored = ingest(store, cfg, {
      source: "gh",
      dedupeKey: `github:${r.id}:review:${r.submittedAt}`,
      identity: { platform: "github", actor_id: actorId, editor_ids: editorIds },
      provenance,
      content: { thread_title: n.subject?.title ?? "", body } satisfies GithubContent,
    });
    if (stored) {
      result.created++;
      if (stored.lane === "direct") result.trusted++;
      log(`envelope ${stored.id} review ${r.state} by ${actor.login} (${n.reason}, ${stored.lane})`);
    }
  }
}


export interface PollResult {
  created: number;
  trusted: number;
}

/** One poll. Returns how many envelopes were stored, and how many of them are trusted. */
export async function pollOnce(store: Store, cfg: Config, gh: GitHubApi, log = console.error): Promise<PollResult> {
  const result: PollResult = { created: 0, trusted: 0 };
  const markRead = (threadId: string) => gh.api(`notifications/threads/${threadId}`, { method: "PATCH" });
  const headers: Record<string, string> = {};
  const lastModified = store.get("github.last_modified");
  if (lastModified) headers["If-Modified-Since"] = lastModified;

  let resp: GHResponse;
  try {
    resp = await gh.api("notifications", { headers });
  } catch (e) {
    if (e instanceof GHError && e.status === 304) return result;
    throw e;
  }
  if (resp.status === 304) return result;
  if (resp.headers["last-modified"]) store.set("github.last_modified", resp.headers["last-modified"]);
  if (resp.headers["x-poll-interval"]) store.set("github.poll_interval", resp.headers["x-poll-interval"]);

  for (const n of (resp.body ?? []) as any[]) {
    const threadId: string = n.id;
    const repo: string = n.repository.full_name;
    const reason: string = n.reason;
    const subject = n.subject ?? {};

    if (!repoAllowed(cfg, repo)) {
      log(`skip ${repo}: repo not allowlisted`);
      await markRead(threadId);
      continue;
    }
    if (!cfg.reasons.has(reason)) {
      log(`skip ${repo} thread ${threadId}: reason ${reason}`);
      await markRead(threadId);
      continue;
    }
    // a PR's reviews are looked up on every PR notification, before the own-activity skip below:
    // a review notification points at the PR, which is often our own
    if (subject.type === "PullRequest") await ingestReviews(store, cfg, gh, n, result, log);

    const target: string | undefined = subject.latest_comment_url || subject.url;
    if (!target) {
      await markRead(threadId);
      continue;
    }

    const rest = (await gh.api(target)).body;
    const node = (await gh.graphql(NODE_QUERY, { id: rest.node_id })).node;
    if (!node) {
      await markRead(threadId);
      continue;
    }

    // Who acted: for a state change, the person who merged/closed/reopened — not the
    // PR's author (which is often us). Otherwise the comment's/body's author.
    const isThread = node.__typename === "Issue" || node.__typename === "PullRequest";
    const change = isThread ? stateChange(node, n.last_read_at ?? null) : null;
    const actor = (change ? change.actor : node.author) ?? {};
    const actorId: number | null = actor.databaseId ?? null;
    if (actorId === cfg.botUserId) {
      await markRead(threadId); // our own activity
      continue;
    }
    // Something else brought this thread back (a review, a push): its opening text was there, as it
    // is now, when the thread was last read, so it isn't news. A few minutes' overlap, as for reviews.
    // Not when the bot was assigned or asked for a review: that can come long after the text.
    const asked = reason === "assign" || reason === "review_requested";
    if (isThread && !change && !asked && n.last_read_at) {
      const written = Date.parse(node.lastEditedAt ?? node.createdAt);
      if (written < Date.parse(n.last_read_at) - 5 * MINUTE) {
        await markRead(threadId);
        continue;
      }
    }
    const editorIds: (number | null)[] = change
      ? []
      : (node.userContentEdits?.nodes ?? []).map((e: any) => e?.editor?.databaseId ?? null);

    const provenance: GithubProvenance = {
      repo,
      thread: { type: THREAD_TYPES[subject.type] ?? String(subject.type ?? "").toLowerCase(), number: threadNumber(subject.url) },
      node_type: node.__typename,
      comment_id: node.databaseId ?? null,
      url: node.url ?? null,
      author_id: actorId,
      author_login: actor.login ?? null,
      author_is_owner: actorId !== null && cfg.ownerGithubIds.has(actorId),
      // Bots (CI, deploy previews…) are kept — they often carry useful info — but labeled.
      author_is_bot: isAutomated(actor),
      edited: change ? false : isEdited(node),
      reason,
      created_at: change ? change.at : (node.createdAt ?? null),
      action: change ? change.action : isThread ? "body" : "comment",
      thread_state: threadState(isThread ? node : (node.pullRequest ?? node.issue)),
    };
    const content: GithubContent = { thread_title: subject.title ?? "", body: change ? "" : (node.body ?? "") };
    // Each state change and each edit of a text gets its own envelope.
    const dedupe = change
      ? `github:${rest.node_id}:${change.action}:${change.at}`
      : `github:${rest.node_id}:${node.lastEditedAt ?? node.createdAt}`;
    // The router (not this adapter) decides the lane.
    const stored = ingest(store, cfg, {
      source: "gh",
      dedupeKey: dedupe,
      identity: { platform: "github", actor_id: actorId, editor_ids: editorIds },
      provenance,
      content,
    });
    if (stored) {
      result.created++;
      if (stored.lane === "direct") result.trusted++;
      log(`envelope ${stored.id} ${provenance.action} by ${actor.login} (${reason}, ${stored.lane})`);
    }
    await markRead(threadId);
  }
  return result;
}
