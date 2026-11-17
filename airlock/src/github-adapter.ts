// GitHub source adapter.
//
// Polls the bot's notifications and turns each relevant one into an envelope.
// Everything in `provenance` comes from GitHub's API metadata, never from text a
// user wrote; everything user-written goes in `content` and is untrusted.
import { type Config, repoAllowed } from "./config";
import * as gh from "./gh";
import type { Store } from "./store";

const ACTOR = "__typename login ... on User { databaseId } ... on Bot { databaseId }";
const AUTHOR = `author { ${ACTOR} }`;
// userContentEdits lists every editor, not just the latest one.
const EDIT = "createdAt lastEditedAt includesCreatedEdit editor { login } userContentEdits(first: 50) { nodes { editor { login ... on User { databaseId } } } }";
const STATE_EVENT = (t: string) => `... on ${t} { createdAt actor { ${ACTOR} } }`;

// One query covers every kind of node a notification can point at.
export const NODE_QUERY = `
query($id: ID!) {
  node(id: $id) {
    __typename
    ... on IssueComment { databaseId url body ${AUTHOR} ${EDIT} }
    ... on PullRequestReviewComment { databaseId url body ${AUTHOR} ${EDIT} }
    ... on PullRequestReview { databaseId url body ${AUTHOR} ${EDIT} }
    ... on Issue {
      number url body ${AUTHOR} ${EDIT}
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT, REOPENED_EVENT]) { nodes { __typename ${STATE_EVENT("ClosedEvent")} ${STATE_EVENT("ReopenedEvent")} } }
    }
    ... on PullRequest {
      number url body ${AUTHOR} ${EDIT}
      merged mergedAt mergedBy { ${ACTOR} }
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT, REOPENED_EVENT]) { nodes { __typename ${STATE_EVENT("ClosedEvent")} ${STATE_EVENT("ReopenedEvent")} } }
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
  action?: "comment" | "body" | "merged" | "closed" | "reopened";
  /** Owner acted/wrote it and nobody else edited it — goes straight to Verity, not intake. */
  trusted?: boolean;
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

/** Trusted = acted/written by an owner, and every editor (if any) is an owner too.
 *  The bot has write access and could edit an owner's comment, so a bot edit untrusts it. */
export function isTrusted(owners: Set<number>, actorId: number | null, editorIds: (number | null)[]): boolean {
  if (actorId === null || !owners.has(actorId)) return false;
  return editorIds.every((id) => id !== null && owners.has(id));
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

const markRead = (threadId: string) => gh.api(`notifications/threads/${threadId}`, { method: "PATCH" });

export interface PollResult {
  created: number;
  trusted: number;
}

/** One poll. Returns how many envelopes were stored, and how many of them are trusted. */
export async function pollOnce(store: Store, cfg: Config, log = console.error): Promise<PollResult> {
  const result: PollResult = { created: 0, trusted: 0 };
  const headers: Record<string, string> = {};
  const lastModified = store.get("github.last_modified");
  if (lastModified) headers["If-Modified-Since"] = lastModified;

  let resp: gh.GHResponse;
  try {
    resp = await gh.api("notifications", { headers });
  } catch (e) {
    if (e instanceof gh.GHError && e.status === 304) return result;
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
    const editorIds: (number | null)[] = change
      ? []
      : (node.userContentEdits?.nodes ?? []).map((e: any) => e?.editor?.databaseId ?? null);
    const trusted = isTrusted(cfg.ownerGithubIds, actorId, editorIds);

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
      trusted,
    };
    const content: GithubContent = { thread_title: subject.title ?? "", body: change ? "" : (node.body ?? "") };
    // Each state change and each edit of a text gets its own envelope.
    const dedupe = change
      ? `github:${rest.node_id}:${change.action}:${change.at}`
      : `github:${rest.node_id}:${node.lastEditedAt ?? node.createdAt}`;
    const id = store.addEnvelope("gh", dedupe, provenance, content, trusted ? "trusted" : "new");
    if (id) {
      result.created++;
      if (trusted) result.trusted++;
      log(`envelope ${id} ${provenance.action} by ${actor.login} (${reason}${trusted ? ", trusted" : ""})`);
    }
    await markRead(threadId);
  }
  return result;
}

export async function pollForever(store: Store, cfg: Config): Promise<never> {
  for (;;) {
    try {
      await pollOnce(store, cfg);
    } catch (e) {
      console.error(`poll failed: ${e instanceof Error ? e.message : e}`);
    }
    const interval = Number(store.get("github.poll_interval") ?? 60);
    await Bun.sleep(Math.max(interval, 60) * 1000);
  }
}
